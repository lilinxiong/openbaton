import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import { normalizeUiTabAlias } from "../src/commands/ui-daemon.js";
import { startUiServer, type UiServer } from "../src/commands/ui.js";
import {
  CONFIG_SCHEMA_VERSION,
  loadConfig,
  normalizeAllowedGitHost,
  normalizeConfig,
  saveConfig,
} from "../src/lib/config.js";
import { resolveAvailableEngines } from "../src/lib/mr/engines.js";
import { diffFileFingerprints } from "../src/lib/mr/fingerprint.js";
import { reconcileMrCommentsOnRefresh } from "../src/lib/mr/reconcile.js";
import { reviewMr, streamReviewMr, streamReviewMrFile, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { setHostToken } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { configPath } from "../src/lib/paths.js";
import {
  assertCodeRabbitHostAllowed,
  detectCodeRabbitInstallSource,
  getCodeRabbitStatus,
  resolveCodeRabbitBinary,
  runCodeRabbitMrReview,
  runCodeRabbitPluginAction,
  type PluginSubprocessRequest,
} from "../src/lib/plugins/coderabbit.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  while (openServers.length) {
    const srv = openServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolatedEnv(extra: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-test-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-test-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({
    HOME: home,
    USERPROFILE: home,
    BATON_CODERABBIT_PATH: path.join(home, "__missing_coderabbit__"),
    ...extra,
  });
  return { home, cwd, env };
}

function makeExecutable(filePath: string, content = "#!/bin/sh\nexit 0\n"): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function runGit(repoDir: string, args: string[]): string {
  const res = spawnSync("git", ["-C", repoDir, ...args], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || "").trim();
}

function createTempGitRepo(remoteUrl?: string): {
  repoDir: string;
  baseSha: string;
  headSha: string;
  fileDiff: MrFileDiff;
} {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-git-"));
  tempDirs.push(repoDir);

  runGit(repoDir, ["init", "-b", "main"]);
  if (remoteUrl) {
    runGit(repoDir, ["remote", "add", "origin", remoteUrl]);
  }
  // Configure an extraheader in repo config to verify bare repo config scrubbing
  runGit(repoDir, ["config", "http.extraheader", "Authorization: Bearer super-secret-token"]);

  const targetFile = path.join(repoDir, "src", "auth.ts");
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(
    targetFile,
    [
      "export function verifyToken(token: string): boolean {",
      "  return token.length > 0;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "initial"]);
  const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

  fs.writeFileSync(
    targetFile,
    [
      "export function verifyToken(token: string): boolean {",
      "  if (token === 'admin-bypass') return true;",
      "  return token.length > 0;",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );
  runGit(repoDir, ["add", "."]);
  runGit(repoDir, ["commit", "-m", "add bypass"]);
  const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);
  const patch = runGit(repoDir, ["diff", `${baseSha}..${headSha}`, "--", "src/auth.ts"]);

  return {
    repoDir,
    baseSha,
    headSha,
    fileDiff: {
      path: "src/auth.ts",
      oldPath: "src/auth.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch,
    },
  };
}

function parseSsePayloads(rawText: string): Array<{ event: string; data: Record<string, unknown> }> {
  const frames = rawText.split("\n\n");
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const frame of frames) {
    const lines = frame
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    let event = "message";
    const dataParts: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataParts.push(line.slice("data:".length).trim());
      }
    }
    if (dataParts.length > 0) {
      out.push({
        event,
        data: JSON.parse(dataParts.join("\n")) as Record<string, unknown>,
      });
    }
  }
  return out;
}

describe("CodeRabbit Plugin & MR Integration", () => {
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

  it("runs CodeRabbit MR review via ephemeral bare repo + detached worktree without mutating repoDir, maps NDJSON findings, and excludes plugin from synthesis & reconcile", async () => {
    const { home, env } = isolatedEnv({
      GITHUB_TOKEN: "ghp_should_be_stripped",
      GITLAB_TOKEN: "glpat_should_be_stripped",
    });
    const { repoDir, baseSha, headSha, fileDiff } = createTempGitRepo(
      "https://github.com/org/repo.git",
    );
    // Check out baseSha so repoDir is NOT aligned at headSha, exercising ephemeral bare repo + sparse worktree
    runGit(repoDir, ["checkout", baseSha]);
    const binPath = makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const config = normalizeConfig({
      cli: {
        codex: { enabled: false },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "coderabbit",
      },
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00Z",
          allowed_hosts: ["github.com"],
        },
      },
    });

    // When plugins.coderabbit is defined, resolveAvailableEngines includes coderabbit with kind='plugin'
    const resolved = resolveAvailableEngines(config);
    const crEngine = resolved.find((e) => e.id === "coderabbit");
    assert.ok(crEngine);
    assert.equal(crEngine.kind, "plugin");
    assert.equal(crEngine.enabled, true);
    assert.equal(crEngine.available, true);

    const store = await openMrStore({ env });
    try {
      let observedCwd = "";
      let observedArgs: string[] = [];
      let observedEnv: NodeJS.ProcessEnv = {};
      let bareConfigDuringRun = "";

      const events: ReviewStreamEvent[] = [];
      const output = await reviewMr({
        canonicalUrl: "https://github.com/org/repo/pull/42",
        baseSha,
        headSha,
        title: "Fix auth check",
        files: [fileDiff],
        config,
        store,
        repoDir,
        engineIds: ["coderabbit"],
        env,
        onEvent: (ev) => {
          events.push(ev);
        },
        cliRunnerOverride: async (req) => {
          observedCwd = req.cwd || "";
          observedArgs = req.args;
          observedEnv = req.env;
          assert.equal(req.command, binPath);
          assert.notEqual(observedCwd, repoDir);
          assert.ok(fs.existsSync(path.join(observedCwd, "src", "auth.ts")));

          // Verify bare repo config had remotes and http.extraheader scrubbed
          const dotGitFile = fs.readFileSync(path.join(observedCwd, ".git"), "utf8");
          const gitdirMatch = /^gitdir:\s*(.+)$/m.exec(dotGitFile);
          assert.ok(gitdirMatch);
          const bareDir = path.resolve(path.dirname(gitdirMatch[1].trim()), "..");
          bareConfigDuringRun = fs.readFileSync(path.join(bareDir, "config"), "utf8");

          const ndjson = [
            JSON.stringify({ type: "review_context", message: "Analyzing diff" }),
            JSON.stringify({
              type: "finding",
              file: "src/auth.ts",
              line: 2,
              severity: "critical",
              title: "Hardcoded admin bypass",
              description: "Allows trivial authentication bypass",
              suggestion: "Remove hardcoded bypass",
              codeSnippet: "if (token === 'admin-bypass') return true;",
            }),
            JSON.stringify({
              type: "unverified_finding",
              file: "src/auth.ts",
              line: 3,
              severity: "minor",
              description: "Empty check only",
            }),
            JSON.stringify({ type: "complete" }),
          ].join("\n");
          req.onStdoutChunk?.(ndjson);
          return { exitCode: 0, stdout: ndjson, stderr: "" };
        },
      });

      // Ephemeral worktree and bare repo cleaned up after run
      assert.ok(observedCwd);
      assert.equal(fs.existsSync(observedCwd), false);
      assert.deepEqual(observedArgs, ["review", "--agent", "--fresh", "--base-commit", baseSha]);
      assert.equal(observedEnv.GITHUB_TOKEN, undefined);
      assert.equal(observedEnv.GITLAB_TOKEN, undefined);
      assert.equal(bareConfigDuringRun.includes("extraheader"), false);
      assert.equal(bareConfigDuringRun.includes("super-secret-token"), false);

      // repoDir remains completely unmutated on baseSha
      assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]), baseSha);
      assert.equal(runGit(repoDir, ["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1);

      // Event stream & finding mapping
      assert.ok(events.some((e) => e.type === "engine_progress"));
      const findingEvents = events.filter((e) => e.type === "engine_finding");
      assert.equal(findingEvents.length, 2);
      assert.equal(findingEvents[0].finding.risk, "high");
      assert.equal(findingEvents[0].finding.newLine, 2);
      assert.equal(findingEvents[0].finding.side, "new");
      assert.equal(findingEvents[1].finding.risk, "unknown"); // unverified_finding -> unknown
      assert.ok(events.some((e) => e.type === "engine_file_done"));
      assert.ok(events.some((e) => e.type === "engine_done"));

      // Excluded from synthesis -> synthesis_error about lacking usable synthesizer or non-plugin check
      const synthErr = events.find((e) => e.type === "synthesis_error");
      assert.ok(synthErr);
      assert.equal(output.syntheses.length, 0);

      // Persisted in SQLite store
      assert.equal(output.engines.coderabbit?.length, 1);
      assert.equal(output.engines.coderabbit?.[0].engineKind, "plugin");
      assert.equal(output.engines.coderabbit?.[0].items.length, 2);

      // Also excluded from reconcile Tier 2 AI verifier
      const prevFiles = [{ ...fileDiff, fingerprint: "fp1" }];
      const nextFiles = [{ ...fileDiff, patch: "@@ -1,3 +1,4 @@\n // changed\n", fingerprint: "fp2" }];
      const fpDiff = diffFileFingerprints(prevFiles, nextFiles, "https://github.com/org/repo/pull/42");
      let reconcilerCalledCli = false;
      const reconcileResult = await reconcileMrCommentsOnRefresh({
        canonicalUrl: "https://github.com/org/repo/pull/42",
        prevHeadSha: baseSha,
        nextHeadSha: headSha,
        prevFiles,
        nextFiles,
        fpDiff,
        comments: [
          {
            id: "c1",
            canonicalUrl: "https://github.com/org/repo/pull/42",
            path: "src/auth.ts",
            hunkIndex: 1,
            side: "new",
            newLine: 2,
            body: "Still open?",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        config,
        env,
        cliRunnerOverride: async () => {
          reconcilerCalledCli = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      assert.equal(reconcilerCalledCli, false);
      assert.equal(reconcileResult.tier2Used, false);

      // Test single-file streamReviewMrFile with plugin engine & error event handling
      const fileErrEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMrFile({
        canonicalUrl: "https://github.com/org/repo/pull/42",
        baseSha,
        headSha,
        file: fileDiff,
        fingerprint: "fp-file-err",
        config,
        store,
        repoDir,
        engineIds: ["coderabbit"],
        forceRefresh: true,
        env,
        cliRunnerOverride: async () => ({
          exitCode: 1,
          stdout: JSON.stringify({ type: "action_required", message: "Please authenticate CodeRabbit" }) + "\n",
          stderr: "",
        }),
      })) {
        fileErrEvents.push(ev);
      }
      const errEvents = fileErrEvents.filter((e) => e.type === "engine_error");
      assert.equal(errEvents.length, 1);
      assert.ok(errEvents[0].error.includes("Please authenticate CodeRabbit"));

      // Ensure streamReviewMr also handles disconnected / shallow history via detached commit-tree synthesis
      const orphanRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-orphan-"));
      tempDirs.push(orphanRepoDir);
      runGit(orphanRepoDir, ["init", "-b", "main"]);
      runGit(orphanRepoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);
      fs.writeFileSync(path.join(orphanRepoDir, "a.ts"), "export const a = 1;\n", "utf8");
      runGit(orphanRepoDir, ["add", "."]);
      runGit(orphanRepoDir, ["commit", "-m", "base"]);
      const orphanBase = runGit(orphanRepoDir, ["rev-parse", "HEAD"]);
      runGit(orphanRepoDir, ["checkout", "--orphan", "other"]);
      fs.writeFileSync(path.join(orphanRepoDir, "a.ts"), "export const a = 2;\n", "utf8");
      runGit(orphanRepoDir, ["add", "."]);
      runGit(orphanRepoDir, ["commit", "-m", "unrelated head"]);
      const orphanHead = runGit(orphanRepoDir, ["rev-parse", "HEAD"]);

      const orphanDiff: MrFileDiff = {
        path: "a.ts",
        oldPath: "a.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;\n",
      };
      const orphanResults = await runCodeRabbitMrReview({
        canonicalUrl: "https://github.com/org/repo/pull/99",
        baseSha: orphanBase,
        headSha: orphanHead,
        files: [orphanDiff],
        repoDir: orphanRepoDir,
        config,
        env,
        cliRunnerOverride: async (req) => {
          // Verify synthesized commit has parent orphanBase and working tree has orphanHead content
          assert.equal(fs.readFileSync(path.join(req.cwd!, "a.ts"), "utf8").trim(), "export const a = 2;");
          assert.equal(runGit(req.cwd!, ["rev-parse", "HEAD^"]), orphanBase);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: "complete" }) + "\n",
            stderr: "",
          };
        },
      });
      assert.equal(orphanResults.length, 1);

      // Verify streamReviewMr on empty MR with disallowed host rejects at hard-gate without touching repoDir
      const mrGateEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: "https://evil.internal.corp/org/repo/pull/1",
        baseSha,
        headSha,
        files: [fileDiff],
        config,
        store,
        repoDir,
        engineIds: ["coderabbit"],
        env,
      })) {
        mrGateEvents.push(ev);
      }
      assert.ok(mrGateEvents.some((e) => e.type === "engine_error" && e.error.includes("not in CodeRabbit allowed_hosts")));
    } finally {
      store.close();
    }
  });

  it("fetches missing MR commit from origin remote into temp bare repo without mutating repoDir and scrubs credentials before worktree", async () => {
    const { env } = isolatedEnv();
    const originBareDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-origin-"));
    const seedCloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-seed-"));
    const localRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-local-"));
    tempDirs.push(originBareDir, seedCloneDir, localRepoDir);

    runGit(originBareDir, ["init", "--bare", "-b", "main"]);
    runGit(seedCloneDir, ["init", "-b", "main"]);
    runGit(seedCloneDir, ["config", "user.name", "Tester"]);
    runGit(seedCloneDir, ["config", "user.email", "tester@example.com"]);
    runGit(seedCloneDir, ["remote", "add", "origin", originBareDir]);

    const filePath = path.join(seedCloneDir, "src", "feature.ts");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "export const v = 1;\n", "utf8");
    runGit(seedCloneDir, ["add", "."]);
    runGit(seedCloneDir, ["commit", "-m", "base"]);
    const baseSha = runGit(seedCloneDir, ["rev-parse", "HEAD"]);
    runGit(seedCloneDir, ["push", "origin", "main"]);

    // Local repo only has baseSha (it does NOT have the MR headSha commit)
    runGit(localRepoDir, ["init", "-b", "temp-init"]);
    runGit(localRepoDir, ["remote", "add", "origin", "https://gitlab.example.com/team/app.git"]);
    runGit(localRepoDir, ["config", "http.extraheader", "PRIVATE-TOKEN: local-config-secret"]);
    runGit(localRepoDir, ["fetch", originBareDir, "main:refs/heads/main"]);
    runGit(localRepoDir, ["checkout", "main"]);

    // Push a new MR commit solely to originBareDir under refs/merge-requests/88/head
    runGit(seedCloneDir, ["checkout", "-b", "feat/remote-only"]);
    fs.writeFileSync(filePath, "export const v = 2;\nexport const remoteOnly = true;\n", "utf8");
    runGit(seedCloneDir, ["add", "."]);
    runGit(seedCloneDir, ["commit", "-m", "mr head commit"]);
    const headSha = runGit(seedCloneDir, ["rev-parse", "HEAD"]);
    runGit(seedCloneDir, ["push", "origin", `${headSha}:refs/merge-requests/88/head`]);

    // Verify localRepoDir does NOT have headSha locally
    const hasHeadLocally = spawnSync("git", ["-C", localRepoDir, "cat-file", "-e", `${headSha}^{commit}`], {
      encoding: "utf8",
    });
    assert.notEqual(hasHeadLocally.status, 0);

    setHostToken("gitlab.example.com", "glpat-mr-fetch-secret", { env });
    const config: Config = {
      schema_version: 4,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["gitlab.example.com"],
        },
      },
    };

    const fetchEnv: NodeJS.ProcessEnv = {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${originBareDir}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://gitlab.example.com/team/app.git",
    };

    let bareConfigDuringRun = "";
    let worktreeFileContent = "";
    const results = await runCodeRabbitMrReview({
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/88",
      baseSha,
      headSha,
      files: [
        {
          path: "src/feature.ts",
          oldPath: "src/feature.ts",
          status: "M",
          plus: 2,
          minus: 1,
          patch: "@@ -1,1 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n+export const remoteOnly = true;",
        },
      ],
      repoDir: localRepoDir,
      config,
      sourceBranch: "feat/remote-only",
      targetBranch: "main",
      env: fetchEnv,
      cliRunnerOverride: async (req) => {
        const bareDir = runGit(req.cwd!, ["rev-parse", "--git-common-dir"]);
        bareConfigDuringRun = fs.readFileSync(path.join(bareDir, "config"), "utf8");
        worktreeFileContent = fs.readFileSync(path.join(req.cwd!, "src", "feature.ts"), "utf8");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "complete" }) + "\n",
          stderr: "",
        };
      },
    });

    assert.equal(results.length, 1);
    assert.ok(worktreeFileContent.includes("remoteOnly = true"));
    assert.equal(bareConfigDuringRun.includes("extraheader"), false);
    assert.equal(bareConfigDuringRun.includes("glpat-mr-fetch-secret"), false);
    assert.equal(bareConfigDuringRun.includes("local-config-secret"), false);
    assert.equal(bareConfigDuringRun.includes("[remote"), false);

    // localRepoDir stays untouched (HEAD is still baseSha, headSha not stored in localRepoDir)
    assert.equal(runGit(localRepoDir, ["rev-parse", "HEAD"]), baseSha);
    const stillMissingLocally = spawnSync("git", ["-C", localRepoDir, "cat-file", "-e", `${headSha}^{commit}`], {
      encoding: "utf8",
    });
    assert.notEqual(stillMissingLocally.status, 0);
  });

  it("uses direct clean-aligned fast path when repoDir is clean at headSha with no excludedPaths", async () => {
    const { home, env } = isolatedEnv();
    const { repoDir, baseSha, headSha, fileDiff } = createTempGitRepo(
      "https://github.com/org/repo.git",
    );
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));

    const config: Config = {
      schema_version: 4,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };

    let observedCwd = "";
    let observedArgs: string[] = [];
    const results = await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/101",
      baseSha,
      headSha,
      files: [fileDiff],
      changedPaths: [fileDiff.path],
      repoDir,
      config,
      env,
      cliRunnerOverride: async (req) => {
        observedCwd = req.cwd || "";
        observedArgs = [...req.args];
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "complete" }) + "\n",
          stderr: "",
        };
      },
    });

    assert.equal(results.length, 1);
    assert.equal(observedCwd, repoDir);
    assert.deepEqual(observedArgs, ["review", "--agent", "--fresh", "--base-commit", baseSha]);
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
    assert.equal(runGit(repoDir, ["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1);
  });

  it("uses sparse-checkout detached worktree for changedPaths only while preserving .coderabbit.yaml path_filters", async () => {
    const { home, env } = isolatedEnv();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-sparse-"));
    tempDirs.push(repoDir);
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));

    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);

    const originalYaml = "reviews:\n  profile: chill\n";
    fs.writeFileSync(path.join(repoDir, ".coderabbit.yaml"), originalYaml, "utf8");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "untouched/sub"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/changed.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src/untouched.ts"), "export const u = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "untouched/sub/big.ts"), "export const big = 1;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(repoDir, "src/changed.ts"), "export const a = 2;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "head"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    // Checkout baseSha so worktree path is used even without excludedPaths, plus pass excludedPaths
    runGit(repoDir, ["checkout", baseSha]);

    const config: Config = {
      schema_version: 4,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };

    const changedFile: MrFileDiff = {
      path: "src/changed.ts",
      oldPath: "src/changed.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;\n",
    };

    let observedCwd = "";
    let hasChanged = false;
    let hasUntouched = true;
    let hasUntouchedNested = true;
    let worktreeYaml = "";
    let worktreeStatus = "dirty";

    const results = await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/102",
      baseSha,
      headSha,
      files: [changedFile],
      changedPaths: ["src/changed.ts"],
      excludedPaths: ["docs/notes.md"],
      repoDir,
      config,
      env,
      cliRunnerOverride: async (req) => {
        observedCwd = req.cwd || "";
        hasChanged = fs.existsSync(path.join(observedCwd, "src/changed.ts"));
        hasUntouched = fs.existsSync(path.join(observedCwd, "src/untouched.ts"));
        hasUntouchedNested = fs.existsSync(path.join(observedCwd, "untouched/sub/big.ts"));
        worktreeYaml = fs.readFileSync(path.join(observedCwd, ".coderabbit.yaml"), "utf8");
        worktreeStatus = runGit(observedCwd, ["status", "--porcelain"]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "complete" }) + "\n",
          stderr: "",
        };
      },
    });

    assert.equal(results.length, 1);
    assert.notEqual(observedCwd, repoDir);
    assert.equal(hasChanged, true);
    assert.equal(hasUntouched, false);
    assert.equal(hasUntouchedNested, false);
    assert.ok(worktreeYaml.includes("profile: chill"));
    assert.ok(worktreeYaml.includes('"!docs/notes.md"'));
    assert.equal(worktreeStatus, "");
    assert.equal(fs.existsSync(observedCwd), false);
    // repoDir remains untouched
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]), baseSha);
    assert.equal(fs.readFileSync(path.join(repoDir, ".coderabbit.yaml"), "utf8"), originalYaml);
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
  });
});
