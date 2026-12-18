import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { normalizeUiTabAlias } from "../src/commands/ui-daemon.js";
import { startUiServer } from "../src/commands/ui.js";
import {
  CONFIG_SCHEMA_VERSION,
  loadConfig,
  normalizeAllowedGitHost,
  normalizeConfig,
  saveConfig,
} from "../src/lib/config.js";
import { configPath } from "../src/lib/paths.js";
import {
  assertCodeRabbitHostAllowed,
  detectCodeRabbitInstallSource,
  getCodeRabbitStatus,
  resolveCodeRabbitBinary,
  runCodeRabbitPluginAction,
  type PluginSubprocessRequest,
} from "../src/lib/plugins/coderabbit.js";
import {
  makeExecutable,
  parseSsePayloads,
  registerCodeRabbitCleanup,
} from "./helpers/batch-b-coderabbit.js";

const { openServers, isolatedEnv, createTempGitRepo } = registerCodeRabbitCleanup();

describe("CodeRabbit Plugin & MR Integration (Routes & Host Policy)", () => {
  it("normalizes allowed hosts, round-trips [plugins.coderabbit] TOML, omits when unset, and preserves plugins in PUT /api/config", async () => {
    assert.equal(normalizeUiTabAlias("plugins"), "__plugins__");
    assert.equal(normalizeAllowedGitHost("  GitHub.COM "), "github.com");
    assert.equal(normalizeAllowedGitHost("GitLab.Example.com:8443"), "gitlab.example.com:8443");

    for (const invalid of [
      "",
      "   ",
      "*.github.com",
      "https://github.com",
      "http://gitlab.com:8080",
      "github.com/org/repo",
      "github.com?a=1",
      "user@github.com",
      "git lab.com",
      "github.com:",
      "github.com:99999",
      "bad..host.com",
      "-bad.com",
    ]) {
      assert.throws(() => normalizeAllowedGitHost(invalid), /Invalid|empty|malformed|port/i);
    }

    const { cwd, env } = isolatedEnv();

    // Unset plugins omits [plugins] from config.toml byte-identically
    saveConfig(cwd, { schema_version: CONFIG_SCHEMA_VERSION, cli: { codex: { enabled: true } } }, { env });
    const rawWithoutPlugins = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.equal(rawWithoutPlugins.includes("plugins"), false);
    assert.equal(normalizeConfig({ cli: {} }).plugins, undefined);

    // Round-trip [plugins.coderabbit]
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: { codex: { enabled: true } },
        plugins: {
          coderabbit: {
            enabled: true,
            disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
            allowed_hosts: ["GitHub.com", "github.com", "git.corp.local:8443"],
          },
        },
      },
      { env },
    );
    const loaded = loadConfig(cwd, { env });
    assert.equal(loaded.schema_version, 4);
    assert.deepEqual(loaded.plugins?.coderabbit, {
      enabled: true,
      disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
      allowed_hosts: ["github.com", "git.corp.local:8443"],
    });

    // PUT /api/config without plugins preserves existing [plugins]
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    const putRes = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        config: {
          schema_version: CONFIG_SCHEMA_VERSION,
          cli: { codex: { enabled: true, review_models: ["gpt-5"] } },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const putBody = (await putRes.json()) as { ok: boolean; config: { plugins?: { coderabbit?: unknown } } };
    assert.equal(putBody.ok, true);
    assert.deepEqual(putBody.config.plugins?.coderabbit, {
      enabled: true,
      disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
      allowed_hosts: ["github.com", "git.corp.local:8443"],
    });
  });

  it("enforces strict server validation on PUT /api/plugins/coderabbit/config", async () => {
    const { home, cwd, env } = isolatedEnv();
    const binPath = makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      pluginSubprocessRunner: async (req) => {
        if (req.args[0] === "--version") return { exitCode: 0, stdout: "coderabbit 1.2.3\n", stderr: "" };
        if (req.args[0] === "auth") {
          return { exitCode: 1, stdout: JSON.stringify({ authenticated: false }), stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    openServers.push(ui);

    // 1. Reject enabled: true before disclaimer acceptance
    const noDiscEnable = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(noDiscEnable.status, 400);

    // 2. Reject addHost before disclaimer acceptance
    const noDiscHost = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "github.com",
        },
      }),
    });
    assert.equal(noDiscHost.status, 400);

    // 3. Reject addHost without confirmRiskAccepted === true
    const noRisk = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        addHost: {
          host: "github.com",
          confirmRiskAccepted: false,
          confirmHostMatch: "github.com",
        },
      }),
    });
    assert.equal(noRisk.status, 400);

    // 4. Reject wildcard host or double-confirm mismatch
    const wildcardRes = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        addHost: {
          host: "*.github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "*.github.com",
        },
      }),
    });
    assert.equal(wildcardRes.status, 400);

    const mismatchRes = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        addHost: {
          host: "github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "gitlab.com",
        },
      }),
    });
    assert.equal(mismatchRes.status, 400);

    // 5. Reject enabled: true when binary is not installed
    fs.rmSync(binPath, { force: true });
    env.BATON_CODERABBIT_PATH = path.join(home, "__missing_coderabbit__");
    const noBinRes = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ acceptDisclaimer: true, enabled: true }),
    });
    assert.equal(noBinRes.status, 400);

    // Re-create binary and accept disclaimer + valid double-confirm addHost + enable
    delete env.BATON_CODERABBIT_PATH;
    makeExecutable(binPath);
    const validRes = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        enabled: true,
        addHost: {
          host: "GitHub.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "github.com",
        },
      }),
    });
    assert.equal(validRes.status, 200);
    const validBody = (await validRes.json()) as {
      ok: boolean;
      plugin: {
        installed: boolean;
        installSource: string;
        version: string;
        config: { enabled: boolean; disclaimer_accepted_at?: string; allowed_hosts: string[] };
      };
    };
    assert.equal(validBody.ok, true);
    assert.equal(validBody.plugin.installed, true);
    assert.equal(validBody.plugin.installSource, "official-script");
    assert.equal(validBody.plugin.version, "1.2.3");
    assert.equal(validBody.plugin.config.enabled, true);
    assert.ok(validBody.plugin.config.disclaimer_accepted_at);
    assert.deepEqual(validBody.plugin.config.allowed_hosts, ["github.com"]);

    // 6. Instant removeHost works without double confirmation
    const removeRes = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ removeHost: "github.com" }),
    });
    assert.equal(removeRes.status, 200);
    const removeBody = (await removeRes.json()) as {
      plugin: { config: { allowed_hosts: string[] } };
    };
    assert.deepEqual(removeBody.plugin.config.allowed_hosts, []);
  });

  it("handles GET /api/plugins and POST /api/plugins/coderabbit/action SSE streaming, single-flight 409 lock, secret redaction, and uninstall", async () => {
    const { home, cwd, env } = isolatedEnv();
    const binPath = path.join(home, ".local", "bin", "coderabbit");

    let releaseAction!: () => void;
    let actionStarted!: () => void;
    const actionGate = new Promise<void>((resolve) => {
      releaseAction = resolve;
    });
    const startedGate = new Promise<void>((resolve) => {
      actionStarted = resolve;
    });

    const recordedCalls: PluginSubprocessRequest[] = [];
    const secretApiKey = "cr-secret-api-key-987654";

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      pluginSubprocessRunner: async (req) => {
        recordedCalls.push(req);
        if (req.args[0] === "--version") {
          return { exitCode: 0, stdout: "0.9.1\n", stderr: "" };
        }
        if (req.args[0] === "auth" && req.args[1] === "status") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              authenticated: true,
              user: "dev@example.com",
              currentOrg: "acme",
              region: "us",
              provider: "github",
            }),
            stderr: "",
          };
        }
        if (req.args[0] === "-c" && req.args[1]?.includes("install.sh")) {
          actionStarted();
          req.onStdoutChunk?.("Downloading CodeRabbit...\n");
          await actionGate;
          makeExecutable(binPath);
          delete env.BATON_CODERABBIT_PATH;
          req.onStdoutChunk?.("Installed successfully with proxy http://user:pass@127.0.0.1:7897\n");
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (req.args[0] === "auth" && req.args[1] === "login" && req.args.includes("--api-key")) {
          req.onStdoutChunk?.(`Using key ${secretApiKey} for region eu\n`);
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    openServers.push(ui);

    // Connect SSE listener
    const sseAbort = new AbortController();
    const sseRes = await fetch(`${ui.origin}/api/events?token=${encodeURIComponent(ui.token)}`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuffer = "";

    const collectUntil = async (predicate: (events: Array<{ event: string; data: Record<string, unknown> }>) => boolean) => {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const events = parseSsePayloads(sseBuffer);
        if (predicate(events)) return events;
        const chunk = await Promise.race([
          sseReader.read(),
          new Promise<{ done: true; value: undefined }>((resolve) =>
            setTimeout(() => resolve({ done: true, value: undefined }), 200),
          ),
        ]);
        if (chunk.value) {
          sseBuffer += decoder.decode(chunk.value, { stream: true });
        }
      }
      return parseSsePayloads(sseBuffer);
    };

    // Wait for initial connected lifecycle event
    await collectUntil((evs) => evs.some((e) => e.event === "lifecycle"));

    // Initial GET /api/plugins (not installed)
    const get0 = await fetch(`${ui.origin}/api/plugins`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(get0.status, 200);
    const get0Body = (await get0.json()) as {
      ok: boolean;
      plugins: { coderabbit: { installed: boolean; installSource: string } };
    };
    assert.equal(get0Body.ok, true);
    assert.equal(get0Body.plugins.coderabbit.installed, false);
    assert.equal(get0Body.plugins.coderabbit.installSource, "none");

    // Start install job -> 202
    const installRes = await fetch(`${ui.origin}/api/plugins/coderabbit/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ action: "install" }),
    });
    assert.equal(installRes.status, 202);
    const installBody = (await installRes.json()) as {
      ok: boolean;
      started: boolean;
      job: { id: string; action: string; status: string };
    };
    assert.equal(installBody.ok, true);
    assert.equal(installBody.started, true);
    assert.equal(installBody.job.action, "install");

    await startedGate;

    // Concurrent action while install is running -> 409 single-flight lock
    const busyRes = await fetch(`${ui.origin}/api/plugins/coderabbit/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ action: "doctor" }),
    });
    assert.equal(busyRes.status, 409);

    // Finish install job and check SSE plugin_job events
    releaseAction();
    const eventsAfterInstall = await collectUntil((evs) =>
      evs.some(
        (e) =>
          e.event === "plugin_job" &&
          e.data.type === "done" &&
          (e.data.job as { action?: string }).action === "install",
      ),
    );
    const installDone = eventsAfterInstall.find(
      (e) =>
        e.event === "plugin_job" &&
        e.data.type === "done" &&
        (e.data.job as { action?: string }).action === "install",
    );
    assert.ok(installDone);
    const installLogs = (installDone.data.job as { logs: string[] }).logs.join("\n");
    assert.ok(!installLogs.includes("user:pass@"));
    assert.ok(installLogs.includes("***:***@127.0.0.1:7897"));
    assert.equal((installDone.data.plugin as { installed: boolean }).installed, true);
    assert.equal((installDone.data.plugin as { auth: { user: string } }).auth.user, "dev@example.com");

    // Auth with API key -> verify secret redaction
    const authRes = await fetch(`${ui.origin}/api/plugins/coderabbit/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ action: "auth_api_key", apiKey: secretApiKey, region: "eu" }),
    });
    assert.equal(authRes.status, 202);
    const eventsAfterAuth = await collectUntil((evs) =>
      evs.some(
        (e) =>
          e.event === "plugin_job" &&
          e.data.type === "done" &&
          (e.data.job as { action?: string }).action === "auth_api_key",
      ),
    );
    const authDone = eventsAfterAuth.find(
      (e) =>
        e.event === "plugin_job" &&
        e.data.type === "done" &&
        (e.data.job as { action?: string }).action === "auth_api_key",
    );
    assert.ok(authDone);
    const authLogs = (authDone.data.job as { logs: string[] }).logs.join("\n");
    assert.equal(authLogs.includes(secretApiKey), false);
    assert.ok(authLogs.includes("***"));

    // Enable plugin & test uninstall with purgeData=true
    await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        enabled: true,
        addHost: { host: "github.com", confirmRiskAccepted: true, confirmHostMatch: "github.com" },
      }),
    });

    const crDataDir = path.join(home, ".coderabbit");
    const crCfgDir = path.join(home, ".config", "coderabbit");
    fs.mkdirSync(crDataDir, { recursive: true });
    fs.mkdirSync(crCfgDir, { recursive: true });

    const uninstallRes = await fetch(`${ui.origin}/api/plugins/coderabbit/action`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ action: "uninstall", purgeData: true }),
    });
    assert.equal(uninstallRes.status, 202);
    const eventsAfterUninstall = await collectUntil((evs) =>
      evs.some(
        (e) =>
          e.event === "plugin_job" &&
          e.data.type === "done" &&
          (e.data.job as { action?: string }).action === "uninstall",
      ),
    );
    assert.ok(eventsAfterUninstall.length > 0);
    assert.equal(fs.existsSync(binPath), false);
    assert.equal(fs.existsSync(crDataDir), false);
    assert.equal(fs.existsSync(crCfgDir), false);
    assert.equal(loadConfig(cwd, { env }).plugins?.coderabbit?.enabled, false);

    sseAbort.abort();
  });

  it("handles CodeRabbit binary resolution, install sources, and non-throwing status probes", async () => {
    const { home, env } = isolatedEnv();
    assert.equal(resolveCodeRabbitBinary(env), null);
    assert.equal(detectCodeRabbitInstallSource(null, env), "none");

    const localBin = makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;
    assert.equal(resolveCodeRabbitBinary(env), localBin);
    assert.equal(detectCodeRabbitInstallSource(localBin, env), "official-script");
    assert.equal(detectCodeRabbitInstallSource("/opt/homebrew/bin/coderabbit", env), "homebrew");
    assert.equal(detectCodeRabbitInstallSource("/custom/tools/coderabbit", env), "path");

    const status = await getCodeRabbitStatus({
      env,
      subprocessRunner: async (req) => {
        if (req.args[0] === "--version") return { exitCode: 1, stdout: "", stderr: "fail" };
        return { exitCode: 2, stdout: "not logged in", stderr: "auth error" };
      },
    });
    assert.equal(status.installed, true);
    assert.equal(status.version, null);
    assert.equal(status.auth.authenticated, false);
    assert.ok(status.auth.error?.includes("auth error"));

    // Verify homebrew update uses brew upgrade --cask coderabbit
    let brewCall: PluginSubprocessRequest | null = null;
    await runCodeRabbitPluginAction({
      action: "update",
      env: { ...env, BATON_CODERABBIT_PATH: makeExecutable(path.join(home, "Cellar", "coderabbit", "1.0", "bin", "coderabbit")) },
      subprocessRunner: async (req) => {
        brewCall = req;
        return { exitCode: 0, stdout: "upgraded\n", stderr: "" };
      },
    });
    assert.equal(brewCall?.command, "brew");
    assert.deepEqual(brewCall?.args, ["upgrade", "--cask", "coderabbit"]);
  });

  it("enforces assertCodeRabbitHostAllowed default-deny on empty list, unlisted host, and mismatched origin remote", () => {
    const { repoDir } = createTempGitRepo("https://internal.corp.local/team/secret.git");

    // Disabled
    assert.throws(
      () =>
        assertCodeRabbitHostAllowed({
          config: { schema_version: 4, cli: {} },
          canonicalUrl: "https://github.com/org/repo/pull/1",
        }),
      /disabled/i,
    );

    // Missing disclaimer
    assert.throws(
      () =>
        assertCodeRabbitHostAllowed({
          config: {
            schema_version: 4,
            cli: {},
            plugins: { coderabbit: { enabled: true, allowed_hosts: ["github.com"] } },
          },
          canonicalUrl: "https://github.com/org/repo/pull/1",
        }),
      /disclaimer/i,
    );

    // Empty allowed_hosts (default-deny)
    assert.throws(
      () =>
        assertCodeRabbitHostAllowed({
          config: {
            schema_version: 4,
            cli: {},
            plugins: {
              coderabbit: {
                enabled: true,
                disclaimer_accepted_at: "2026-12-18T00:00:00Z",
                allowed_hosts: [],
              },
            },
          },
          canonicalUrl: "https://github.com/org/repo/pull/1",
        }),
      /empty|default-deny/i,
    );

    // Unlisted canonicalUrl host
    assert.throws(
      () =>
        assertCodeRabbitHostAllowed({
          config: {
            schema_version: 4,
            cli: {},
            plugins: {
              coderabbit: {
                enabled: true,
                disclaimer_accepted_at: "2026-12-18T00:00:00Z",
                allowed_hosts: ["github.com"],
              },
            },
          },
          canonicalUrl: "https://gitlab.internal.com/org/repo/-/merge_requests/1",
        }),
      /not in CodeRabbit allowed_hosts/i,
    );

    // Canonical URL is allowed, but local repoDir origin remote is mismatched internal host!
    assert.throws(
      () =>
        assertCodeRabbitHostAllowed({
          config: {
            schema_version: 4,
            cli: {},
            plugins: {
              coderabbit: {
                enabled: true,
                disclaimer_accepted_at: "2026-12-18T00:00:00Z",
                allowed_hosts: ["github.com"],
              },
            },
          },
          canonicalUrl: "https://github.com/org/repo/pull/1",
          repoDir,
        }),
      /origin remote host "internal\.corp\.local" is not in CodeRabbit allowed_hosts/i,
    );
  });
});
