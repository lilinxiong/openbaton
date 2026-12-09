import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { spawn, type ChildProcess } from "node:child_process";
import { afterEach, describe, it } from "bun:test";
import type { CliModelCatalog } from "../src/adapters/contract.js";
import { run, VERSION } from "../src/cli.js";
import { runConfig } from "../src/commands/config.js";
import { initProject } from "../src/commands/init.js";
import {
  DEFAULT_UI_BACKGROUND_HANDSHAKE_MS,
  DEFAULT_UI_STARTUP_GRACE_MS,
  parseUiArgs,
  runUi,
  startUiServer,
  type UiServer,
} from "../src/commands/ui.js";
import { loadUiPrefs, saveUiPrefs } from "../src/commands/ui-prefs.js";
import { UI_BROWSER_NOT_FOUND } from "../src/lib/app-window.js";
import { loadConfig, saveConfig } from "../src/lib/config.js";
import { MACOS_APP_BUILD_TIMEOUT_MS } from "../src/lib/macos-app.js";
import { configPath } from "../src/lib/paths.js";
import { renderUiPage } from "../src/ui/page.js";
import { fixtureAdapterEnv } from "./home.js";

const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  while (openServers.length) {
    const server = openServers.pop()!;
    await server.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolated(withFixtures = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-cwd-"));
  tempDirs.push(home, cwd);
  const baseEnv: NodeJS.ProcessEnv = withFixtures
    ? fixtureAdapterEnv({ HOME: home })
    : { ...process.env, HOME: home };
  delete baseEnv.BATON_ADAPTER_PATHS;
  if (withFixtures) {
    const fixtureEnv = fixtureAdapterEnv({ HOME: home });
    baseEnv.BATON_ADAPTER_PATHS = fixtureEnv.BATON_ADAPTER_PATHS;
  }
  delete baseEnv.BATON_HOST;
  delete baseEnv.ALPHA_HOST;
  delete baseEnv.BETA_HOST;
  delete baseEnv.BATON_UI_BROWSER;
  for (const key of PROXY_ENV_KEYS) {
    delete baseEnv[key];
  }
  return { home, cwd, env: baseEnv };
}

function makeCatalog(cli: string, version = "1.0.0"): CliModelCatalog {
  return {
    cli,
    adapter_id: cli,
    version,
    models: [
      {
        id: `${cli}-fast`,
        model: `${cli}-fast`,
        display_name: `${cli} Fast`,
        description: "Fast model",
        hidden: false,
        reasoning_efforts: [],
        default_reasoning_effort: null,
        input_modalities: [],
        additional_speed_tiers: [],
        service_tiers: [],
        default_service_tier: null,
        is_default: true,
      },
      {
        id: `${cli}-pro`,
        model: `${cli}-pro`,
        display_name: `${cli} Pro`,
        description: "Pro model",
        hidden: false,
        reasoning_efforts: [],
        default_reasoning_effort: null,
        input_modalities: [],
        additional_speed_tiers: [],
        service_tiers: [],
        default_service_tier: null,
        is_default: false,
      },
    ],
  };
}

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method || "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

interface SseEvent {
  event: string;
  data: unknown;
}

class SseReader {
  private readonly events: SseEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private buffer = "";
  private closed = false;
  private req: http.ClientRequest | null = null;

  constructor(url: string) {
    this.req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        this.closed = true;
        this.notify();
        return;
      }
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        this.buffer += chunk;
        this.flushFrames();
      });
      res.on("end", () => {
        this.closed = true;
        this.notify();
      });
    });
    this.req.on("error", () => {
      this.closed = true;
      this.notify();
    });
  }

  private notify(): void {
    while (this.waiters.length) {
      this.waiters.shift()!();
    }
  }

  private flushFrames(): void {
    while (true) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx === -1) break;
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice("event:".length).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
      }
      if (dataLines.length) {
        const rawData = dataLines.join("\n");
        let parsed: unknown = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // keep raw string
        }
        this.events.push({ event, data: parsed });
        this.notify();
      }
    }
  }

  async waitFor(
    predicate: (ev: SseEvent) => boolean,
    timeoutMs = 3000,
  ): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = this.events.find(predicate);
      if (found) return found;
      if (this.closed) {
        throw new Error(`SSE stream closed before matching event; seen=${JSON.stringify(this.events)}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event; seen=${JSON.stringify(this.events)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.closed = true;
    this.req?.destroy();
    this.notify();
  }
}

describe("baton ui CLI args", () => {
  it("parses valid --browser and --port options and rejects invalid input", () => {
    assert.deepEqual(parseUiArgs([]), {});
    assert.deepEqual(parseUiArgs(["--browser", "/usr/bin/chrome", "--port", "4321"]), {
      browser: "/usr/bin/chrome",
      port: 4321,
    });
    assert.deepEqual(parseUiArgs(["--port", "0"]), { port: 0 });
    assert.deepEqual(parseUiArgs(["--port", "65535"]), { port: 65535 });
    assert.deepEqual(parseUiArgs(["--server-only", "--port", "0"]), {
      serverOnly: true,
      port: 0,
    });
    assert.deepEqual(parseUiArgs(["--server-only", "--port", "0", "--auto-shutdown"]), {
      serverOnly: true,
      port: 0,
      autoShutdown: true,
    });

    assert.throws(
      () => parseUiArgs(["--server-only", "--browser", "/usr/bin/chrome"]),
      /--server-only cannot be combined with --browser/,
    );
    assert.throws(
      () => parseUiArgs(["--auto-shutdown"]),
      /--auto-shutdown requires --server-only/,
    );
    assert.throws(() => parseUiArgs(["extra"]), /unknown argument: extra/);
    assert.throws(() => parseUiArgs(["--unknown"]), /unknown option: --unknown/);
    assert.throws(() => parseUiArgs(["--browser"]), /--browser requires a value/);
    assert.throws(() => parseUiArgs(["--browser", "   "]), /--browser must not be empty/);
    assert.throws(() => parseUiArgs(["--port", "-1"]), /0 to 65535/);
    assert.throws(() => parseUiArgs(["--port", "65536"]), /0 to 65535/);
    assert.throws(() => parseUiArgs(["--port", "12.5"]), /0 to 65535/);
    assert.throws(() => parseUiArgs(["--port", "abc"]), /0 to 65535/);
  });
});

describe("baton ui HTTP/SSE server", () => {
  it("enforces Host, Origin, and X-Baton-Token / SSE token security", async () => {
    const { cwd, env } = isolated();
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0 });
    openServers.push(ui);

    assert.match(ui.token, /^[0-9a-f]{64}$/);
    assert.equal(ui.origin, `http://127.0.0.1:${ui.port}`);

    // Reject unauthenticated GET / (missing or invalid ?token=) without leaking bootstrap token
    for (const badPath of ["/", "/?token=wrong", `/?token=${"0".repeat(64)}`]) {
      const unauthHome = await fetch(`${ui.origin}${badPath}`);
      assert.equal(unauthHome.status, 401);
      const bodyText = await unauthHome.text();
      assert.ok(!bodyText.includes(ui.token));
    }

    // Authenticated GET /?token=... serves HTML containing bootstrap token
    const homeRes = await fetch(`${ui.origin}/?token=${encodeURIComponent(ui.token)}`);
    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get("content-type") || "", /text\/html/);
    const html = await homeRes.text();
    assert.ok(html.includes(ui.token));

    // Reject missing or wrong Host header (using raw http.request)
    const badHost = await rawHttpRequest({
      port: ui.port,
      path: "/api/state",
      headers: {
        Host: `localhost:${ui.port}`,
        "X-Baton-Token": ui.token,
      },
    });
    assert.equal(badHost.status, 403);

    // Reject mismatched Origin header even with valid token
    const badOrigin = await fetch(`${ui.origin}/api/state`, {
      headers: {
        Origin: "https://evil.example",
        "X-Baton-Token": ui.token,
      },
    });
    assert.equal(badOrigin.status, 403);

    // Exact Origin passes
    const goodOrigin = await fetch(`${ui.origin}/api/state`, {
      headers: {
        Origin: ui.origin,
        "X-Baton-Token": ui.token,
      },
    });
    assert.equal(goodOrigin.status, 200);

    // Reject missing or wrong X-Baton-Token on /api/*
    assert.equal((await fetch(`${ui.origin}/api/state`)).status, 401);
    assert.equal(
      (await fetch(`${ui.origin}/api/state?token=${ui.token}`)).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${ui.origin}/api/state`, {
          headers: { "X-Baton-Token": "0".repeat(64) },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${ui.origin}/api/config`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ config: { schema_version: 4, cli: {} } }),
        })
      ).status,
      401,
    );

    // Reject missing or invalid ?token= on GET /api/events
    assert.equal((await fetch(`${ui.origin}/api/events`)).status, 401);
    assert.equal((await fetch(`${ui.origin}/api/events?token=wrong`)).status, 401);
  });

  it("handles uninitialized GET /api/state -> POST /api/init -> initialized state", async () => {
    const { cwd, env } = isolated(false);
    const ui = await startUiServer({ cwd, env, version: VERSION, heartbeatIntervalMs: 0 });
    openServers.push(ui);

    const beforeRes = await fetch(`${ui.origin}/api/state`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(beforeRes.status, 200);
    const before = (await beforeRes.json()) as Record<string, unknown>;
    assert.equal(before.initialized, false);
    assert.equal(before.version, VERSION);
    assert.equal(before.config, null);
    assert.equal(fs.existsSync(configPath(cwd, { env })), false);

    const initRes = await fetch(`${ui.origin}/api/init`, {
      method: "POST",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(initRes.status, 200);
    const initialized = (await initRes.json()) as {
      initialized: boolean;
      config: Record<string, unknown> | null;
      adapters: Array<{ id: string; display_name: string; supports_subagent_test: boolean }>;
    };
    assert.equal(initialized.initialized, true);
    assert.ok(initialized.config);
    assert.ok(Array.isArray(initialized.adapters) && initialized.adapters.length > 0);
    assert.equal(fs.existsSync(configPath(cwd, { env })), true);

    const afterRes = await fetch(`${ui.origin}/api/state`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const after = (await afterRes.json()) as typeof initialized;
    assert.equal(after.initialized, true);
    assert.deepEqual(after.adapters, initialized.adapters);
  });

  it("persists global and per-CLI proxy settings via PUT /api/config", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0 });
    openServers.push(ui);

    const putRes = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: 4,
          proxy: {
            enabled: true,
            http_proxy: "http://127.0.0.1:7890",
            https_proxy: "http://127.0.0.1:7890",
            no_proxy: "localhost,127.0.0.1",
          },
          cli: {
            alpha: {
              enabled: true,
              max_concurrent_subagents: 5,
              execution_models: ["alpha-fast"],
              implementation_models: ["alpha-pro"],
              proxy: {
                mode: "custom",
                all_proxy: "socks5h://127.0.0.1:1080",
              },
            },
            beta: {
              enabled: false,
              proxy: {
                mode: "direct",
              },
            },
          },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const saved = (await putRes.json()) as {
      ok: boolean;
      config: ReturnType<typeof loadConfig>;
      configPath: string;
    };
    assert.equal(saved.ok, true);
    assert.equal(saved.configPath, configPath(cwd, { env }));
    assert.deepEqual(loadConfig(cwd, { env }), saved.config);
    assert.equal(saved.config.proxy?.enabled, true);
    assert.equal(saved.config.cli.alpha?.proxy?.mode, "custom");
    assert.equal(saved.config.cli.alpha?.proxy?.all_proxy, "socks5h://127.0.0.1:1080");
    assert.equal(saved.config.cli.beta?.proxy?.mode, "direct");

    // Reject invalid proxy URL on PUT /api/config without overwriting saved config
    const badPut = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: 4,
          proxy: {
            enabled: true,
            http_proxy: "ftp://user:secretpass@bad-proxy:21",
          },
          cli: {},
        },
      }),
    });
    assert.equal(badPut.status, 400);
    const badBody = (await badPut.json()) as { error: string };
    assert.doesNotMatch(badBody.error, /secretpass/);
    assert.match(badBody.error, /\*\*\*:\*\*\*@/);

    // Reject invalid / prototype CLI keys on PUT /api/config without corrupting config.toml on disk
    const beforeInvalidCliRaw = fs.readFileSync(configPath(cwd, { env }), "utf8");
    for (const badCliKey of ["bad]\n[injected", "__proto__", "constructor", "bad key"]) {
      const badCliPut = await fetch(`${ui.origin}/api/config`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Baton-Token": ui.token,
        },
        body: `{"config":{"schema_version":4,"cli":${JSON.stringify(badCliKey) === '"__proto__"' ? '{"__proto__":{"enabled":true}}' : JSON.stringify({ [badCliKey]: { enabled: true } })}}}`,
      });
      assert.equal(badCliPut.status, 400);
      assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8"), beforeInvalidCliRaw);
    }

    // Reject enabling global proxy without at least one proxy URL (no_proxy alone is insufficient)
    for (const emptyGlobalProxy of [
      { enabled: true },
      { enabled: true, http_proxy: "   ", https_proxy: "", all_proxy: "", no_proxy: "localhost,127.0.0.1" },
    ]) {
      const missingUrlPut = await fetch(`${ui.origin}/api/config`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Baton-Token": ui.token,
        },
        body: JSON.stringify({
          config: {
            schema_version: 4,
            proxy: emptyGlobalProxy,
            cli: {},
          },
        }),
      });
      assert.equal(missingUrlPut.status, 400);
      const missingUrlBody = (await missingUrlPut.json()) as { error: string };
      assert.match(missingUrlBody.error, /http_proxy.*https_proxy.*all_proxy/i);
      assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8"), beforeInvalidCliRaw);
    }

    // Allow disabled global proxy even when all proxy URLs are empty
    const disabledGlobalPut = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: 4,
          proxy: { enabled: false, no_proxy: "localhost" },
          cli: {},
        },
      }),
    });
    assert.equal(disabledGlobalPut.status, 200);
    const disabledSaved = (await disabledGlobalPut.json()) as {
      ok: boolean;
      config: ReturnType<typeof loadConfig>;
    };
    assert.equal(disabledSaved.ok, true);
    assert.equal(disabledSaved.config.proxy?.enabled, false);
  });

  it("round-trips review_models via PUT /api/config", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0 });
    openServers.push(ui);

    const putRes = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: 4,
          cli: {
            alpha: {
              enabled: true,
              review_models: ["alpha-pro", "alpha-fast"],
            },
          },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const saved = (await putRes.json()) as {
      ok: boolean;
      config: ReturnType<typeof loadConfig> & {
        cli: Record<string, { review_models?: string[] } | undefined>;
      };
    };
    assert.equal(saved.ok, true);
    const diskConfig = loadConfig(cwd, { env }) as ReturnType<typeof loadConfig> & {
      cli: Record<string, { review_models?: string[] } | undefined>;
    };
    assert.deepEqual(saved.config.cli.alpha?.review_models, ["alpha-pro", "alpha-fast"]);
    assert.deepEqual(diskConfig.cli.alpha?.review_models, ["alpha-pro", "alpha-fast"]);
  });

  it("persists discovered model catalogs to ui-model-cache.json and returns them in GET /api/state", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });
    let shouldFail = false;
    const ui1 = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      adapterProvider: (cli) => ({
        discoverModels: async () => {
          if (shouldFail) throw new Error("temporary network timeout");
          return makeCatalog(cli, "3.1.0");
        },
      }),
    });
    openServers.push(ui1);

    const initialState = (await (
      await fetch(`${ui1.origin}/api/state`, {
        headers: { "X-Baton-Token": ui1.token },
      })
    ).json()) as { modelCatalogCache: Record<string, unknown> };
    assert.deepEqual(initialState.modelCatalogCache, {});

    const discoverRes = await fetch(`${ui1.origin}/api/models/alpha`, {
      method: "POST",
      headers: { "X-Baton-Token": ui1.token },
    });
    assert.equal(discoverRes.status, 200);
    const discoverBody = (await discoverRes.json()) as {
      cli: string;
      version: string | null;
      models: Array<{ id: string }>;
      fetchedAt: string;
    };
    assert.equal(discoverBody.cli, "alpha");
    assert.equal(discoverBody.version, "3.1.0");
    assert.ok(discoverBody.fetchedAt);

    // Failed refresh must NOT clobber cached catalog
    shouldFail = true;
    const failedRes = await fetch(`${ui1.origin}/api/models/alpha`, {
      method: "POST",
      headers: { "X-Baton-Token": ui1.token },
    });
    assert.equal(failedRes.status, 502);

    // A brand-new UI server instance loads persisted cache immediately on GET /api/state
    const ui2 = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
    });
    openServers.push(ui2);
    const nextState = (await (
      await fetch(`${ui2.origin}/api/state`, {
        headers: { "X-Baton-Token": ui2.token },
      })
    ).json()) as {
      modelCatalogCache: Record<
        string,
        { version: string | null; models: Array<{ id: string }>; fetchedAt: string }
      >;
    };
    assert.equal(nextState.modelCatalogCache.alpha?.version, "3.1.0");
    assert.equal(nextState.modelCatalogCache.alpha?.fetchedAt, discoverBody.fetchedAt);
    assert.equal(nextState.modelCatalogCache.alpha?.models.length, discoverBody.models.length);
  });

  it("discovers models with unsaved proxy draft and redacts proxy credentials on error", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });
    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: { enabled: true, http_proxy: "http://saved-proxy:3128" },
        cli: { alpha: { enabled: true } },
      },
      { env },
    );

    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    let shouldFailWithCreds = false;
    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          if (shouldFailWithCreds) {
            throw new Error(
              `connect failed via ${opts?.env?.HTTPS_PROXY || "none"}`,
            );
          }
          return makeCatalog(cli, "2.5.0");
        },
      }),
    });
    openServers.push(ui);

    // 1. Unsaved global + per-CLI custom draft overrides saved config without modifying disk
    const res1 = await fetch(`${ui.origin}/api/models/alpha`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        proxy: { enabled: true, http_proxy: "http://draft-global:8080" },
        cliProxy: { mode: "custom", https_proxy: "https://draft-cli:8443" },
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = (await res1.json()) as { cli: string; version: string; models: unknown[] };
    assert.equal(body1.cli, "alpha");
    assert.equal(body1.version, "2.5.0");
    assert.equal(body1.models.length, 2);
    assert.equal(seenEnvs[0]?.HTTPS_PROXY, "https://draft-cli:8443");
    assert.equal(seenEnvs[0]?.HTTP_PROXY, undefined);
    // Saved config remains unchanged
    assert.equal(loadConfig(cwd, { env }).proxy?.http_proxy, "http://saved-proxy:3128");

    // 2. Direct draft suppresses saved global proxy
    const res2 = await fetch(`${ui.origin}/api/models/alpha`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        cliProxy: { mode: "direct" },
      }),
    });
    assert.equal(res2.status, 200);
    assert.equal(seenEnvs[1]?.HTTP_PROXY, undefined);
    assert.equal(seenEnvs[1]?.HTTPS_PROXY, undefined);

    // 3. Omitting draft falls back to saved config
    const res3 = await fetch(`${ui.origin}/api/models/alpha`, {
      method: "POST",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(res3.status, 200);
    assert.equal(seenEnvs[2]?.HTTP_PROXY, "http://saved-proxy:3128");

    // 4. Error response redacts proxy credentials
    shouldFailWithCreds = true;
    const errRes = await fetch(`${ui.origin}/api/models/alpha`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        proxy: { enabled: true, https_proxy: "http://alice:topsecret@127.0.0.1:9999" },
        cliProxy: { mode: "inherit" },
      }),
    });
    assert.equal(errRes.status, 502);
    const errBody = (await errRes.json()) as { error: string };
    assert.doesNotMatch(errBody.error, /alice/);
    assert.doesNotMatch(errBody.error, /topsecret/);
    assert.match(errBody.error, /http:\/\/\*\*\*:\*\*\*@127\.0\.0\.1:9999/);
  });

  it("streams SSE subagent_test lifecycle events for completion, failure, and cancellation", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env });

    let mode: "complete" | "hang" | "fail" = "complete";
    let observedProbeEnv: NodeJS.ProcessEnv | undefined;

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      adapterProvider: (cli) => ({
        discoverModels: async () => makeCatalog(cli),
        testSubagents: async (opts) => {
          observedProbeEnv = opts?.env;
          if (mode === "complete") {
            await new Promise((r) => setTimeout(r, 25));
            return { capacity: 6, ceiling_reached: false };
          }
          if (mode === "fail") {
            throw new Error(`probe error via ${opts?.env?.ALL_PROXY}`);
          }
          return await new Promise((_, reject) => {
            if (opts?.signal?.aborted) {
              reject(new Error("SUBAGENT_TEST_CANCELLED"));
              return;
            }
            opts?.signal?.addEventListener("abort", () => {
              reject(new Error("SUBAGENT_TEST_CANCELLED"));
            });
          });
        },
      }),
    });
    openServers.push(ui);

    const sse = new SseReader(`${ui.origin}/api/events?token=${encodeURIComponent(ui.token)}`);
    try {
      await sse.waitFor((ev) => ev.event === "lifecycle");

      // 1. Completion with proxy draft
      const startRes = await fetch(`${ui.origin}/api/test-subagents/alpha`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Baton-Token": ui.token,
        },
        body: JSON.stringify({
          proxy: { enabled: true, http_proxy: "http://127.0.0.1:7890" },
          cliProxy: { mode: "inherit" },
        }),
      });
      assert.equal(startRes.status, 202);
      const runningEv = await sse.waitFor(
        (ev) => ev.event === "subagent_test" && (ev.data as { status?: string }).status === "running",
      );
      assert.deepEqual(runningEv.data, { cli: "alpha", status: "running" });

      const completedEv = await sse.waitFor(
        (ev) => ev.event === "subagent_test" && (ev.data as { status?: string }).status === "completed",
      );
      assert.deepEqual(completedEv.data, {
        cli: "alpha",
        status: "completed",
        capacity: 6,
        ceiling_reached: false,
      });
      assert.equal(observedProbeEnv?.HTTP_PROXY, "http://127.0.0.1:7890");

      // 2. Cancellation via DELETE /api/test-subagents/:cli
      mode = "hang";
      const hangRes = await fetch(`${ui.origin}/api/test-subagents/alpha`, {
        method: "POST",
        headers: { "X-Baton-Token": ui.token },
      });
      assert.equal(hangRes.status, 202);

      // Duplicate concurrent probe returns 409
      const dupRes = await fetch(`${ui.origin}/api/test-subagents/alpha`, {
        method: "POST",
        headers: { "X-Baton-Token": ui.token },
      });
      assert.equal(dupRes.status, 409);

      const delRes = await fetch(`${ui.origin}/api/test-subagents/alpha`, {
        method: "DELETE",
        headers: { "X-Baton-Token": ui.token },
      });
      assert.equal(delRes.status, 200);
      const cancelledEv = await sse.waitFor(
        (ev) => ev.event === "subagent_test" && (ev.data as { status?: string }).status === "cancelled",
      );
      assert.deepEqual(cancelledEv.data, { cli: "alpha", status: "cancelled" });

      // 3. Concurrent POST /api/test-subagents/:cli with bodies cannot launch duplicate/orphaned probes
      mode = "hang";
      let probeCalls = 0;
      const raceUi = await startUiServer({
        cwd,
        env,
        heartbeatIntervalMs: 0,
        adapterProvider: (cli) => ({
          discoverModels: async () => makeCatalog(cli),
          testSubagents: async (opts) => {
            probeCalls += 1;
            return await new Promise((_, reject) => {
              if (opts?.signal?.aborted) {
                reject(new Error("SUBAGENT_TEST_CANCELLED"));
                return;
              }
              opts?.signal?.addEventListener("abort", () => {
                reject(new Error("SUBAGENT_TEST_CANCELLED"));
              });
            });
          },
        }),
      });
      openServers.push(raceUi);

      const [r1, r2] = await Promise.all([
        fetch(`${raceUi.origin}/api/test-subagents/alpha`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Baton-Token": raceUi.token },
          body: JSON.stringify({ cliProxy: { mode: "direct" } }),
        }),
        fetch(`${raceUi.origin}/api/test-subagents/alpha`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Baton-Token": raceUi.token },
          body: JSON.stringify({ cliProxy: { mode: "direct" } }),
        }),
      ]);
      const statuses = [r1.status, r2.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [202, 409]);
      assert.equal(probeCalls, 1);

      const cancelRace = await fetch(`${raceUi.origin}/api/test-subagents/alpha`, {
        method: "DELETE",
        headers: { "X-Baton-Token": raceUi.token },
      });
      assert.equal(cancelRace.status, 200);

      // 4. Failure redacts credentials
      mode = "fail";
      const failRes = await fetch(`${ui.origin}/api/test-subagents/alpha`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Baton-Token": ui.token,
        },
        body: JSON.stringify({
          cliProxy: {
            mode: "custom",
            all_proxy: "socks5h://bob:pw123@127.0.0.1:1080",
          },
        }),
      });
      assert.equal(failRes.status, 202);
      const failedEv = await sse.waitFor(
        (ev) => ev.event === "subagent_test" && (ev.data as { status?: string }).status === "failed",
      );
      const failedPayload = failedEv.data as { cli: string; status: string; error: string };
      assert.equal(failedPayload.cli, "alpha");
      assert.doesNotMatch(failedPayload.error, /pw123/);
      assert.match(failedPayload.error, /socks5h:\/\/\*\*\*:\*\*\*@127\.0\.0\.1:1080/);
    } finally {
      sse.close();
    }
  });

  it("auto-closes after idleGraceMs when the last SSE client disconnects", async () => {
    const { cwd, env } = isolated();
    const ui = await startUiServer({
      cwd,
      env,
      idleGraceMs: 80,
      heartbeatIntervalMs: 30,
    });
    openServers.push(ui);

    const sse = new SseReader(`${ui.origin}/api/events?token=${encodeURIComponent(ui.token)}`);
    await sse.waitFor((ev) => ev.event === "lifecycle");
    await sse.waitFor((ev) => ev.event === "heartbeat");
    assert.equal(ui.clientCount(), 1);

    sse.close();
    await Promise.race([
      ui.waitForClose(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("UI server did not auto-close after SSE disconnect")), 2000),
      ),
    ]);

    await assert.rejects(fetch(`${ui.origin}/api/state`, { headers: { "X-Baton-Token": ui.token } }));
  });
});

describe("CLI dispatch and proxy integration", () => {
  it("dispatches `baton config --ui` and `baton ui` without normal-browser fallback", async () => {
    const { cwd, env } = isolated();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    // 1. Fails cleanly with UI_BROWSER_NOT_FOUND when no Chromium browser exists
    const missingCode = await run(["config", "--ui", "--browser", "/nonexistent/chromium"], {
      cwd,
      env,
      stdout: { write: (s) => stdoutChunks.push(s) },
      stderr: { write: (s) => stderrChunks.push(s) },
    });
    assert.equal(missingCode, 1);
    assert.match(stderrChunks.join(""), new RegExp(UI_BROWSER_NOT_FOUND));

    // 2. Dispatches `baton config --ui` -> launches --app window and shuts down on SSE disconnect
    const launchedUrls: string[] = [];
    const stdout2: string[] = [];
    const exitCode = await run(["config", "--ui", "--port", "0"], {
      cwd,
      env,
      stdout: { write: (s) => stdout2.push(s) },
      stderr: { write: () => {} },
      idleGraceMs: 60,
      startupGraceMs: 500,
      launchAppWindow: (url) => {
        launchedUrls.push(url);
        const child = new EventEmitter() as ChildProcess;
        const parsed = new URL(url);
        const sseUrl = `${parsed.origin}/api/events?token=${encodeURIComponent(parsed.searchParams.get("token") || "")}`;
        const sse = new SseReader(sseUrl);
        void sse.waitFor((ev) => ev.event === "lifecycle").then(() => {
          setTimeout(() => sse.close(), 30);
        });
        return {
          browser: "/mock/chromium",
          source: "option",
          args: [`--app=${url}`],
          userDataDir: path.join(cwd, "profile"),
          child,
        };
      },
    });
    assert.equal(exitCode, 0);
    assert.equal(launchedUrls.length, 1);
    assert.match(launchedUrls[0], /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/);
    assert.match(stdout2.join(""), /OpenBaton UI listening at http:\/\/127\.0\.0\.1:\d+\//);

    // 3. `runUi` closes after startupGraceMs if child exits 0 before any SSE client connects
    const noSseCode = await runUi(["--port", "0"], {
      cwd,
      env,
      stdout: { write: () => {} },
      startupGraceMs: 60,
      launchAppWindow: (url) => {
        const child = new EventEmitter() as ChildProcess;
        setTimeout(() => child.emit("exit", 0, null), 10);
        return {
          browser: "/mock/chromium",
          source: "option",
          args: [`--app=${url}`],
          userDataDir: path.join(cwd, "profile"),
          child,
        };
      },
    });
    assert.equal(noSseCode, 0);

    // 3b. `runUi` closes after startupGraceMs even if browser process stays alive without connecting SSE
    const hungBrowserCode = await Promise.race([
      runUi(["--port", "0"], {
        cwd,
        env,
        stdout: { write: () => {} },
        startupGraceMs: 60,
        launchAppWindow: (url) => {
          const child = new EventEmitter() as ChildProcess;
          return {
            browser: "/mock/chromium",
            source: "option",
            args: [`--app=${url}`],
            userDataDir: path.join(cwd, "profile"),
            child,
          };
        },
      }),
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error("runUi hung when browser never connected SSE")), 2000),
      ),
    ]);
    assert.equal(hungBrowserCode, 0);

    // 3c. `runUi` returns non-zero when browser exits non-zero before SSE connects
    const crashedBrowserCode = await runUi(["--port", "0"], {
      cwd,
      env,
      stdout: { write: () => {} },
      startupGraceMs: 500,
      launchAppWindow: (url) => {
        const child = new EventEmitter() as ChildProcess;
        setTimeout(() => child.emit("exit", 2, null), 10);
        return {
          browser: "/mock/chromium",
          source: "option",
          args: [`--app=${url}`],
          userDataDir: path.join(cwd, "profile"),
          child,
        };
      },
    });
    assert.equal(crashedBrowserCode, 2);

    // 4. Regular `baton config` without --ui remains intact
    await initProject(cwd, { env, cli: "alpha" });
    const cfgOut: string[] = [];
    const cfgCode = await runConfig(
      ["--cli", "alpha", "--execution-model", "alpha-fast", "--enable", "--json"],
      {
        cwd,
        env,
        stdout: { write: (s) => cfgOut.push(s) },
        adapterProvider: (cli) => ({ discoverModels: async () => makeCatalog(cli) }),
      },
    );
    assert.equal(cfgCode, 0);
    assert.deepEqual(loadConfig(cwd, { env }).cli.alpha?.execution_models, ["alpha-fast"]);
  });

  it("injects effective proxy env into `baton models` when initialized and ignores BATON_NOT_INITIALIZED", async () => {
    const { cwd, env } = isolated();
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];

    // 1. Uninitialized home: does not fail with BATON_NOT_INITIALIZED
    const out1: string[] = [];
    const code1 = await run(["models", "--host", "alpha", "--json"], {
      cwd,
      env,
      stdout: { write: (s) => out1.push(s) },
      stderr: { write: () => {} },
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          return makeCatalog(cli);
        },
      }),
    });
    assert.equal(code1, 0);
    assert.equal(seenEnvs[0]?.HTTP_PROXY, undefined);

    // 2. Initialized with global proxy & per-CLI direct override
    await initProject(cwd, { env });
    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: {
          enabled: true,
          http_proxy: "http://127.0.0.1:7890",
          https_proxy: "https://127.0.0.1:7891",
          no_proxy: "localhost",
        },
        cli: {
          alpha: { enabled: true },
          beta: { enabled: true, proxy: { mode: "direct" } },
        },
      },
      { env },
    );

    const code2 = await run(["models", "--host", "alpha", "--json"], {
      cwd,
      env,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          return makeCatalog(cli);
        },
      }),
    });
    assert.equal(code2, 0);
    assert.equal(seenEnvs[1]?.HTTP_PROXY, "http://127.0.0.1:7890");
    assert.equal(seenEnvs[1]?.HTTPS_PROXY, "https://127.0.0.1:7891");
    assert.equal(seenEnvs[1]?.NO_PROXY, "localhost");

    const code3 = await run(["models", "--host", "beta", "--json"], {
      cwd,
      env,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          return makeCatalog(cli);
        },
      }),
    });
    assert.equal(code3, 0);
    assert.equal(seenEnvs[2]?.HTTP_PROXY, undefined);
    assert.equal(seenEnvs[2]?.HTTPS_PROXY, undefined);
  });

  it("serves repository logo at /favicon.png and supports --foreground & background IPC handshake", async () => {
    const { cwd, env } = isolated();
    assert.deepEqual(parseUiArgs(["--foreground", "--port", "0"]), { foreground: true, port: 0 });

    // 1. Verify /favicon.png serves PNG bytes and /api/ui-prefs persists lang across random ports
    const srv = await startUiServer({ cwd, env, autoShutdown: false, heartbeatIntervalMs: 0 });
    try {
      const iconRes = await fetch(`${srv.origin}/favicon.png`);
      assert.equal(iconRes.status, 200);
      assert.equal(iconRes.headers.get("content-type"), "image/png");
      const bytes = new Uint8Array(await iconRes.arrayBuffer());
      assert.equal(bytes[0], 0x89);
      assert.equal(bytes[1], 0x50); // P
      assert.equal(bytes[2], 0x4e); // N
      assert.equal(bytes[3], 0x47); // G

      const prefPut = await fetch(`${srv.origin}/api/ui-prefs`, {
        method: "PUT",
        headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
        body: JSON.stringify({ lang: "en" }),
      });
      assert.equal(prefPut.status, 200);
      assert.deepEqual(await prefPut.json(), { ok: true, uiPrefs: { lang: "en" } });

      const badPref = await fetch(`${srv.origin}/api/ui-prefs`, {
        method: "PUT",
        headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
        body: JSON.stringify({ lang: "fr" }),
      });
      assert.equal(badPref.status, 400);
    } finally {
      await srv.close();
    }

    const srv2 = await startUiServer({ cwd, env, autoShutdown: false, heartbeatIntervalMs: 0 });
    try {
      const stateRes = await fetch(`${srv2.origin}/api/state`, {
        headers: { "X-Baton-Token": srv2.token },
      });
      const stateBody = (await stateRes.json()) as { uiPrefs?: { lang?: string } };
      assert.deepEqual(stateBody.uiPrefs, { lang: "en" });

      const htmlRes = await fetch(srv2.url);
      const html = await htmlRes.text();
      assert.ok(html.includes('"lang":"en"'));
    } finally {
      await srv2.close();
    }

    // 2. Verify default background mode spawns detached --foreground child and handles IPC ready
    const fakeBrowser = path.join(cwd, "fake-chromium");
    fs.writeFileSync(fakeBrowser, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const spawnCalls: Array<{ args: readonly string[]; detached?: boolean }> = [];
    let disconnected = false;
    let unreffed = false;
    const stdoutChunks: string[] = [];

    const code = await runUi(["--browser", fakeBrowser], {
      cwd,
      env,
      stdout: { write: (s) => stdoutChunks.push(s) },
      spawnBackgroundImpl: ((_cmd: string, args: readonly string[], opts: { detached?: boolean }) => {
        spawnCalls.push({ args, detached: opts?.detached });
        const fakeChild = new EventEmitter() as EventEmitter & {
          disconnect: () => void;
          unref: () => void;
          kill: () => void;
        };
        fakeChild.disconnect = () => {
          disconnected = true;
        };
        fakeChild.unref = () => {
          unreffed = true;
        };
        fakeChild.kill = () => {};
        queueMicrotask(() => {
          fakeChild.emit("message", {
            type: "baton_ui_ready",
            origin: "http://127.0.0.1:45678",
            browser: fakeBrowser,
          });
        });
        return fakeChild as never;
      }) as never,
    });

    assert.equal(code, 0);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].detached, true);
    assert.ok(spawnCalls[0].args.includes("--foreground"));
    assert.ok(disconnected);
    assert.ok(unreffed);
    assert.match(stdoutChunks.join(""), /background/);
  });
});

describe("baton ui background IPC handshake", () => {
  const uiModulePath = path.resolve(import.meta.dir, "..", "src", "commands", "ui.ts");

  function spawnDaemonChildHarness(options: {
    cwd: string;
    startupGraceMs?: number;
    idleGraceMs?: number;
    heartbeatIntervalMs?: number;
    onSpawn?: (child: ChildProcess, messages: unknown[]) => void;
  }) {
    let spawnedChild: ChildProcess | null = null;
    const ipcMessages: unknown[] = [];

    const spawnBackgroundImpl = ((_cmd: string, args: readonly string[], spawnOpts: Parameters<typeof spawn>[2]) => {
      const uiIdx = args.indexOf("ui");
      const uiArgs = uiIdx >= 0 ? args.slice(uiIdx + 1) : ["--foreground"];
      const runnerFile = path.join(options.cwd, `daemon-runner-${Date.now()}-${Math.random().toString(16).slice(2)}.ts`);
      const runnerScript = [
        `import { runUi } from ${JSON.stringify(uiModulePath)};`,
        `const args = process.argv.slice(2);`,
        `const code = await runUi(args, {`,
        `  cwd: process.cwd(),`,
        `  env: process.env,`,
        `  startupGraceMs: ${options.startupGraceMs ?? 1500},`,
        `  idleGraceMs: ${options.idleGraceMs ?? 80},`,
        `  heartbeatIntervalMs: ${options.heartbeatIntervalMs ?? 0},`,
        `});`,
        `process.exitCode = code;`,
      ].join("\n");
      fs.writeFileSync(runnerFile, runnerScript, "utf8");
      const child = spawn(process.execPath, [runnerFile, ...uiArgs], spawnOpts);
      spawnedChild = child;
      child.on("message", (msg) => {
        ipcMessages.push(msg);
      });
      options.onSpawn?.(child, ipcMessages);
      return child;
    }) as unknown as typeof spawn;

    return {
      spawnBackgroundImpl,
      getChild: () => spawnedChild,
      ipcMessages,
    };
  }

  function waitForChildExit(child: ChildProcess, timeoutMs = 4000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for daemon child process to exit"));
      }, timeoutMs);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  it("aligns DEFAULT_UI_BACKGROUND_HANDSHAKE_MS above macOS Swift compile timeout + startup grace + buffer", () => {
    assert.equal(MACOS_APP_BUILD_TIMEOUT_MS, 60_000);
    assert.equal(DEFAULT_UI_STARTUP_GRACE_MS, 15_000);
    assert.ok(
      DEFAULT_UI_BACKGROUND_HANDSHAKE_MS > MACOS_APP_BUILD_TIMEOUT_MS + DEFAULT_UI_STARTUP_GRACE_MS,
      `Expected handshake (${DEFAULT_UI_BACKGROUND_HANDSHAKE_MS}) > compile (${MACOS_APP_BUILD_TIMEOUT_MS}) + grace (${DEFAULT_UI_STARTUP_GRACE_MS})`,
    );
    assert.ok(DEFAULT_UI_BACKGROUND_HANDSHAKE_MS >= 90_000);
  });

  it("fails background startup with clear error when launcher exits with code 23 before SSE connects", async () => {
    const { cwd, env } = isolated();
    const failBrowser = path.join(cwd, "fail-launcher-23.sh");
    fs.writeFileSync(failBrowser, "#!/bin/sh\nexit 23\n", { mode: 0o755 });

    const harness = spawnDaemonChildHarness({ cwd, startupGraceMs: 2000 });
    const stdoutChunks: string[] = [];

    let caught: (Error & { code?: string }) | undefined;
    try {
      await runUi(["--browser", failBrowser, "--port", "0"], {
        cwd,
        env,
        stdout: { write: (s) => stdoutChunks.push(s) },
        spawnBackgroundImpl: harness.spawnBackgroundImpl,
      });
    } catch (error) {
      caught = error as Error & { code?: string };
    }

    assert.ok(caught, "Expected runUi background mode to reject when launcher exits with code 23");
    assert.equal(caught.code, "UI_LAUNCHER_EXIT");
    assert.match(caught.message, /code=23/);
    assert.equal(stdoutChunks.join(""), "");
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_ready"),
      false,
    );
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_error"),
      true,
    );

    const child = harness.getChild();
    assert.ok(child);
    const exit = await waitForChildExit(child);
    assert.equal(exit.code, 23);
  });

  it("fails background startup cleanly when startup grace expires before any SSE client connects", async () => {
    const { cwd, env } = isolated();
    const pidFile = path.join(cwd, "hung-browser.pid");
    const hungBrowser = path.join(cwd, "hung-launcher.sh");
    fs.writeFileSync(
      hungBrowser,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nsleep 5\n`,
      { mode: 0o755 },
    );

    const harness = spawnDaemonChildHarness({ cwd, startupGraceMs: 120 });
    const stdoutChunks: string[] = [];

    let caught: (Error & { code?: string }) | undefined;
    try {
      await runUi(["--browser", hungBrowser, "--port", "0"], {
        cwd,
        env,
        stdout: { write: (s) => stdoutChunks.push(s) },
        spawnBackgroundImpl: harness.spawnBackgroundImpl,
      });
    } catch (error) {
      caught = error as Error & { code?: string };
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }

    assert.ok(caught, "Expected runUi background mode to reject on startup grace expiration");
    assert.equal(caught.code, "UI_STARTUP_TIMEOUT");
    assert.match(caught.message, /UI_STARTUP_TIMEOUT/);
    assert.equal(stdoutChunks.join(""), "");
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_ready"),
      false,
    );

    const child = harness.getChild();
    assert.ok(child);
    const exit = await waitForChildExit(child);
    assert.equal(exit.code, 1);
  });

  it("defers baton_ui_ready until first SSE connection and keeps daemon alive until idle shutdown", async () => {
    const { cwd, env } = isolated();
    const stateFile = path.join(cwd, "browser-sse-state.json");
    const stopFile = path.join(cwd, "stop-browser");
    const sseBrowser = path.join(cwd, "sse-launcher.sh");

    const browserJs = [
      `import fs from "node:fs";`,
      `const appArg = process.argv.find((a) => a.startsWith("--app="));`,
      `const rawUrl = appArg ? appArg.slice("--app=".length) : "";`,
      `const parsed = new URL(rawUrl);`,
      `const token = parsed.searchParams.get("token") || "";`,
      `const startedAt = Date.now();`,
      `fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ phase: "launched", startedAt, origin: parsed.origin, token }));`,
      `await new Promise((r) => setTimeout(r, 120));`,
      `const controller = new AbortController();`,
      `const poll = setInterval(() => {`,
      `  if (fs.existsSync(${JSON.stringify(stopFile)})) {`,
      `    clearInterval(poll);`,
      `    controller.abort();`,
      `  }`,
      `}, 20);`,
      `try {`,
      `  const res = await fetch(\`\${parsed.origin}/api/events?token=\${encodeURIComponent(token)}\`, { signal: controller.signal });`,
      `  const reader = res.body.getReader();`,
      `  const first = await reader.read();`,
      `  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({`,
      `    phase: "sse_connected",`,
      `    startedAt,`,
      `    sseConnectedAt: Date.now(),`,
      `    origin: parsed.origin,`,
      `    token,`,
      `    firstChunkBytes: first.value ? first.value.byteLength : 0,`,
      `  }));`,
      `  while (true) {`,
      `    const next = await reader.read();`,
      `    if (next.done) break;`,
      `  }`,
      `} catch {`,
      `  // aborted via stopFile`,
      `} finally {`,
      `  clearInterval(poll);`,
      `}`,
    ].join("\n");
    const browserScript = path.join(cwd, "sse-launcher.mjs");
    fs.writeFileSync(browserScript, browserJs, "utf8");
    fs.writeFileSync(
      sseBrowser,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(browserScript)} "$@"\n`,
      { mode: 0o755 },
    );

    let readyAt = 0;
    const harness = spawnDaemonChildHarness({
      cwd,
      startupGraceMs: 2500,
      idleGraceMs: 80,
      onSpawn: (child) => {
        child.on("message", (msg) => {
          if ((msg as { type?: string }).type === "baton_ui_ready") {
            readyAt = Date.now();
          }
        });
      },
    });
    const stdoutChunks: string[] = [];

    const code = await runUi(["--browser", sseBrowser, "--port", "0"], {
      cwd,
      env,
      stdout: { write: (s) => stdoutChunks.push(s) },
      spawnBackgroundImpl: harness.spawnBackgroundImpl,
    });

    assert.equal(code, 0);
    assert.match(stdoutChunks.join(""), /OpenBaton UI listening at http:\/\/127\.0\.0\.1:\d+\/ \(browser: .*, background\)/);

    const deadline = Date.now() + 2000;
    let browserState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      phase: string;
      startedAt: number;
      sseConnectedAt?: number;
      origin: string;
      token: string;
    };
    while (browserState.phase !== "sse_connected" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
      browserState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as typeof browserState;
    }
    assert.equal(browserState.phase, "sse_connected");
    assert.ok(browserState.sseConnectedAt && browserState.sseConnectedAt >= browserState.startedAt + 100);
    assert.ok(readyAt > 0, "Expected baton_ui_ready IPC message");
    assert.ok(
      readyAt >= browserState.startedAt + 100,
      `Expected baton_ui_ready (${readyAt}) to wait for delayed SSE connect (startedAt=${browserState.startedAt})`,
    );

    // Daemon must remain alive after parent returns 0 while SSE client is still connected
    const stateRes = await fetch(`${browserState.origin}/api/state`, {
      headers: { "X-Baton-Token": browserState.token },
    });
    assert.equal(stateRes.status, 200);

    // Signal fake browser to close SSE -> daemon should shut down after idleGraceMs
    fs.writeFileSync(stopFile, "stop\n", "utf8");
    const child = harness.getChild();
    assert.ok(child);
    const exit = await waitForChildExit(child);
    assert.equal(exit.code, 0);
    await assert.rejects(
      fetch(`${browserState.origin}/api/state`, {
        headers: { "X-Baton-Token": browserState.token },
      }),
    );
  });

  it("fails background startup when launcher emits spawn error before SSE connects", async () => {
    const { cwd, env } = isolated();
    const nonExecBrowser = path.join(cwd, "non-exec-browser");
    fs.writeFileSync(nonExecBrowser, "#!/bin/sh\nexit 0\n", { mode: 0o644 });

    const harness = spawnDaemonChildHarness({ cwd, startupGraceMs: 2000 });
    let caught: (Error & { code?: string }) | undefined;
    try {
      await runUi(["--browser", nonExecBrowser, "--port", "0"], {
        cwd,
        env,
        stdout: { write: () => {} },
        spawnBackgroundImpl: harness.spawnBackgroundImpl,
      });
    } catch (error) {
      caught = error as Error & { code?: string };
    }

    assert.ok(caught, "Expected runUi background mode to reject on launcher spawn error");
    assert.ok(caught.code);
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_ready"),
      false,
    );
    const child = harness.getChild();
    assert.ok(child);
    await waitForChildExit(child);
  });
});


describe("renderUiPage and Vite static assets", () => {
  it("injects escaped bootstrap config, lang, theme, title, and same-origin Vite assets", () => {
    const html = renderUiPage({
      token: "tok</script><img onerror=1>",
      version: "2.3.0",
      initialLang: "en",
      initialTheme: "dark",
      initialInsightsRefreshSec: 30,
      initialInsightsPageSize: 20,
      initialActiveTab: "__insights__",
    });

    assert.match(html, /<html lang="en" data-theme="dark"/);
    assert.match(html, /<title>OpenBaton<\/title>/);
    assert.match(html, /src="\/assets\/[^"]+\.js"/);
    assert.match(html, /href="\/assets\/[^"]+\.css"/);
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.ok(!html.includes("tok</script>"), "bootstrap JSON must escape </script>");
    assert.ok(html.includes("window.__BATON_BOOTSTRAP__ ="));
    assert.ok(html.includes(`"insightsRefreshSec":30`));
    assert.ok(html.includes(`"insightsPageSize":20`));
    assert.ok(html.includes(`"activeTab":"__insights__"`));
  });

  it("serves built Vite /assets/* with proper Content-Type and blocks path traversal", async () => {
    const { cwd, env } = isolated();
    const server = await startUiServer({ cwd, env, port: 0, autoShutdown: false, heartbeatIntervalMs: 0 });
    try {
      const html = renderUiPage({ token: server.token, version: "2.3.0", initialLang: "zh-CN" });
      const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
      const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(html);
      assert.ok(jsMatch?.[1], "expected built JS asset path");
      assert.ok(cssMatch?.[1], "expected built CSS asset path");

      const jsRes = await fetch(`${server.origin}${jsMatch[1]}`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") || "", /javascript/);
      assert.equal(jsRes.headers.get("x-content-type-options"), "nosniff");
      assert.ok((await jsRes.text()).length > 1000);

      const cssRes = await fetch(`${server.origin}${cssMatch[1]}`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") || "", /text\/css/);
      assert.ok((await cssRes.text()).length > 100);

      const traversalRes = await fetch(`${server.origin}/assets/..%2F..%2Fpackage.json`);
      assert.equal(traversalRes.status, 404);

      const missingRes = await fetch(`${server.origin}/assets/does-not-exist.js`);
      assert.equal(missingRes.status, 404);

      const postRes = await fetch(`${server.origin}${jsMatch[1]}`, { method: "POST" });
      assert.equal(postRes.status, 405);

      const unauthAbout = await fetch(`${server.origin}/api/about`);
      assert.equal(unauthAbout.status, 401);

      const aboutRes = await fetch(`${server.origin}/api/about`, {
        headers: { "X-Baton-Token": server.token },
      });
      assert.equal(aboutRes.status, 200);
      const aboutData = (await aboutRes.json()) as {
        name: string;
        packageName: string;
        license: string;
        configDir: string;
        serverOrigin: string;
        adapters: Array<{ id: string }>;
      };
      assert.equal(aboutData.name, "OpenBaton");
      assert.equal(aboutData.packageName, "@zhouliuya/openbaton");
      assert.equal(aboutData.license, "MIT");
      assert.ok(aboutData.configDir.length > 0);
      assert.equal(aboutData.serverOrigin, server.origin);
      assert.ok(Array.isArray(aboutData.adapters));
    } finally {
      await server.close();
    }
  });
});

describe("baton ui --server-only hosted mode", () => {
  it("emits single-line baton_ui_ready JSON, keeps running after SSE disconnect, and exits cleanly on stdin EOF", async () => {
    const { cwd, env } = isolated();
    const stdoutLines: string[] = [];
    const stdin = new PassThrough();

    let resolveReady!: (payload: {
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }) => void;
    const readyPromise = new Promise<{
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }>((resolve) => {
      resolveReady = resolve;
    });

    const runPromise = runUi(["--server-only", "--port", "0"], {
      cwd,
      env,
      stdin,
      idleGraceMs: 40,
      heartbeatIntervalMs: 0,
      stdout: {
        write: (chunk) => {
          stdoutLines.push(chunk);
          const trimmed = chunk.trim();
          if (trimmed.startsWith("{")) {
            resolveReady(JSON.parse(trimmed));
          }
        },
      },
    });

    const ready = await readyPromise;
    assert.equal(ready.type, "baton_ui_ready");
    assert.equal(ready.origin, `http://127.0.0.1:${ready.port}`);
    assert.equal(ready.url, `${ready.origin}/?token=${encodeURIComponent(ready.token)}`);
    assert.equal(ready.token.length, 64);
    assert.equal(ready.pid, process.pid);
    assert.equal(stdoutLines.length, 1);

    // Connect and disconnect an SSE client; server must NOT auto-shutdown
    const sseController = new AbortController();
    const sseRes = await fetch(`${ready.origin}/api/events`, {
      headers: { "X-Baton-Token": ready.token },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    await reader.read();
    sseController.abort();
    await reader.cancel().catch(() => {});

    // Wait longer than idleGraceMs (40ms) and verify server still answers requests
    await new Promise((resolve) => setTimeout(resolve, 120));
    const stateRes = await fetch(`${ready.origin}/api/state`, {
      headers: { "X-Baton-Token": ready.token },
    });
    assert.equal(stateRes.status, 200);

    // Closing stdin triggers graceful shutdown
    stdin.end();
    const exitCode = await runPromise;
    assert.equal(exitCode, 0);
  });

  it("handles real subprocess startup, SIGTERM, and stdin EOF cleanly", async () => {
    const { cwd, env } = isolated();
    const cliEntry = path.resolve(import.meta.dir, "..", "bin", "baton.ts");

    const spawnServerOnly = () => {
      const child = spawn(process.execPath, [cliEntry, "ui", "--server-only", "--port", "0"], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const readyPromise = new Promise<{
        type: string;
        origin: string;
        url: string;
        port: number;
        token: string;
        pid: number;
      }>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Timed out waiting for baton_ui_ready")), 8000);
        child.stdout!.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            clearTimeout(timer);
            resolve(JSON.parse(line));
          }
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`Server exited early (code=${code}, signal=${signal})`));
        });
      });
      return { child, readyPromise };
    };

    const waitExit = (child: ChildProcess) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Timed out waiting for server-only child exit"));
        }, 5000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });

    // 1. Subprocess exits cleanly on stdin EOF
    const first = spawnServerOnly();
    const ready1 = await first.readyPromise;
    assert.equal(ready1.type, "baton_ui_ready");
    assert.equal(ready1.pid, first.child.pid);
    const page1 = await fetch(ready1.url);
    assert.equal(page1.status, 200);
    first.child.stdin!.end();
    const exit1 = await waitExit(first.child);
    assert.equal(exit1.code, 0);

    // 2. Subprocess exits cleanly on SIGTERM
    const second = spawnServerOnly();
    const ready2 = await second.readyPromise;
    assert.equal(ready2.type, "baton_ui_ready");
    second.child.kill("SIGTERM");
    const exit2 = await waitExit(second.child);
    assert.equal(exit2.code, 0);
  });

  it("supports --server-only --auto-shutdown: emits ready JSON, skips stdin EOF exit, and shuts down after SSE disconnect", async () => {
    const { cwd, env } = isolated();
    const stdoutLines: string[] = [];
    const stdin = new PassThrough();

    let resolveReady!: (payload: {
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }) => void;
    const readyPromise = new Promise<{
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }>((resolve) => {
      resolveReady = resolve;
    });

    const runPromise = runUi(["--server-only", "--port", "0", "--auto-shutdown"], {
      cwd,
      env,
      stdin,
      idleGraceMs: 40,
      startupGraceMs: 2000,
      heartbeatIntervalMs: 0,
      stdout: {
        write: (chunk) => {
          stdoutLines.push(chunk);
          const trimmed = chunk.trim();
          if (trimmed.startsWith("{")) {
            resolveReady(JSON.parse(trimmed));
          }
        },
      },
    });

    const ready = await readyPromise;
    assert.equal(ready.type, "baton_ui_ready");
    assert.equal(stdoutLines.length, 1);

    // Closing stdin must NOT close a --server-only --auto-shutdown server
    stdin.end();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const stateRes = await fetch(`${ready.origin}/api/state`, {
      headers: { "X-Baton-Token": ready.token },
    });
    assert.equal(stateRes.status, 200);

    // Connect then disconnect SSE; server must auto-shutdown after idleGraceMs
    const sseController = new AbortController();
    const sseRes = await fetch(`${ready.origin}/api/events`, {
      headers: { "X-Baton-Token": ready.token },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    await reader.read();
    sseController.abort();
    await reader.cancel().catch(() => {});

    const exitCode = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for --auto-shutdown server exit")), 2000),
      ),
    ]);
    assert.equal(exitCode, 0);
  });

  it("closes --server-only --auto-shutdown after startupGraceMs if no SSE client connects", async () => {
    const { cwd, env } = isolated();
    const runPromise = runUi(["--server-only", "--port", "0", "--auto-shutdown"], {
      cwd,
      env,
      idleGraceMs: 40,
      startupGraceMs: 60,
      heartbeatIntervalMs: 0,
      stdout: { write: () => {} },
    });

    const exitCode = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for startupGraceMs shutdown")), 2000),
      ),
    ]);
    assert.equal(exitCode, 0);
  });
});

describe("webInspector ui-prefs persistence and validation", () => {
  it("reads/writes boolean webInspector, ignores invalid disk values, and rejects non-boolean writes with 400", async () => {
    const { home, cwd, env } = isolated();
    assert.deepEqual(loadUiPrefs(env), {});

    const savedTrue = saveUiPrefs(env, { webInspector: true });
    assert.equal(savedTrue.webInspector, true);
    assert.equal(loadUiPrefs(env).webInspector, true);

    const savedFalse = saveUiPrefs(env, { webInspector: false });
    assert.equal(savedFalse.webInspector, false);
    assert.equal(loadUiPrefs(env).webInspector, false);

    assert.throws(() => saveUiPrefs(env, { webInspector: "true" as unknown as boolean }), /Invalid webInspector/);

    // Invalid value on disk is ignored on read
    fs.writeFileSync(
      path.join(home, ".baton", "ui-prefs.json"),
      JSON.stringify({ lang: "en", webInspector: "yes" }),
      "utf8",
    );
    assert.deepEqual(loadUiPrefs(env), { lang: "en" });

    // HTTP PUT /api/ui-prefs validation & bootstrap injection
    const srv = await startUiServer({ cwd, env, port: 0, autoShutdown: false, heartbeatIntervalMs: 0 });
    openServers.push(srv);

    const htmlDefault = await (await fetch(srv.url)).text();
    assert.ok(htmlDefault.includes('"webInspector":false'));

    for (const invalidVal of ["true", 1, null, {}]) {
      const badRes = await fetch(`${srv.origin}/api/ui-prefs`, {
        method: "PUT",
        headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
        body: JSON.stringify({ webInspector: invalidVal }),
      });
      assert.equal(badRes.status, 400);
    }

    const putTrue = await fetch(`${srv.origin}/api/ui-prefs`, {
      method: "PUT",
      headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
      body: JSON.stringify({ webInspector: true }),
    });
    assert.equal(putTrue.status, 200);
    assert.deepEqual(await putTrue.json(), { ok: true, uiPrefs: { lang: "en", webInspector: true } });

    const stateRes = await fetch(`${srv.origin}/api/state`, {
      headers: { "X-Baton-Token": srv.token },
    });
    const stateBody = (await stateRes.json()) as { uiPrefs?: { webInspector?: boolean } };
    assert.equal(stateBody.uiPrefs?.webInspector, true);

    const htmlEnabled = await (await fetch(srv.url)).text();
    assert.ok(htmlEnabled.includes('"webInspector":true'));
  });
});
