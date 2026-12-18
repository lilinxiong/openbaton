import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { VERSION } from "../src/cli.js";
import { initProject } from "../src/commands/init.js";
import { startUiServer } from "../src/commands/ui.js";
import { loadConfig, saveConfig } from "../src/lib/config.js";
import { configPath } from "../src/lib/paths.js";
import {
  isolated,
  makeCatalog,
  openServers,
  rawHttpRequest,
  registerUiTestCleanup,
  SseReader,
} from "./helpers/batch-a-ui.js";

registerUiTestCleanup();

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
