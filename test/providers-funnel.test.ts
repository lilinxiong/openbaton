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
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
  type ApiProviderConfig,
  type Config,
} from "../src/lib/config.js";
import {
  clearOpenAiTemperatureCompatCache,
  invokeReviewEngine,
  resolveAvailableEngines,
  type ReviewFetchLike,
} from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import {
  L1_TRIAGE_PROMPT_VERSION,
  L1_TRIAGE_SYSTEM_PROMPT,
  buildL1TriageSchema,
  buildL1TriageSystemPrompt,
  resolveL1PromptVersion,
  resolveL1TriageEngine,
  runFunnelL1Triage,
} from "../src/lib/mr/funnel.js";
import { classifyFileL0 } from "../src/lib/mr/move.js";
import { streamReviewMr, streamReviewMrFile, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import {
  deleteProviderApiKey,
  getProviderApiKey,
  loadMrSecrets,
  setProviderApiKey,
} from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { configPath, mrSecretsPath } from "../src/lib/paths.js";
import { runCodeRabbitMrReview } from "../src/lib/plugins/coderabbit.js";
import {
  API_PROVIDER_PRESETS,
  assertProviderHostAllowed,
  fetchProviderBalance,
  providerSupportsBalance,
  resolveProviderConsoleUrl,
  resolveProviderModelForMode,
} from "../src/lib/providers/registry.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  clearOpenAiTemperatureCompatCache();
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
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-pf-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-pf-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({
    HOME: home,
    USERPROFILE: home,
    BATON_CODERABBIT_PATH: path.join(home, "__missing_coderabbit__"),
    ...extra,
  });
  return { home, cwd, env };
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function initTempGitRepo(remoteUrl = "https://github.com/org/repo.git"): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-pf-repo-"));
  tempDirs.push(repoDir);
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Tester"]);
  runGit(repoDir, ["config", "user.email", "tester@example.com"]);
  runGit(repoDir, ["remote", "add", "origin", remoteUrl]);
  return repoDir;
}

describe("Global API Providers & Three-Layer Funnel CR", () => {
  it("(a) round-trips [providers.<id>] and [mr.funnel], omits when unset, preserves providers on PUT /api/config, and scopes provider secrets", async () => {
    const { home, cwd, env } = isolatedEnv();

    assert.equal(normalizeUiTabAlias("providers"), "__providers__");

    // Unset providers/funnel remain omitted for byte-identical config preservation
    const emptyCfg = normalizeConfig({});
    assert.equal("providers" in emptyCfg, false);
    const emptyMr = normalizeMrConfig({});
    assert.equal("funnel" in emptyMr, false);

    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: { alpha: { enabled: true } },
      },
      { env },
    );
    const beforeRaw = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.equal(beforeRaw.includes("[providers"), false);
    assert.equal(beforeRaw.includes("[mr.funnel"), false);
    saveConfig(cwd, loadConfig(cwd, { env }), { env });
    assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8"), beforeRaw);

    // Unified secrets shape preserved when empty, provider keys live under engineApiKeys['provider:<id>']
    assert.deepEqual(loadMrSecrets(home), {
      engineApiKeys: {},
      hostCookies: {},
      hostTokens: {},
    });
    setProviderApiKey("deepseek", "sk-ds-secret-123456", home);
    assert.equal(getProviderApiKey("deepseek", home), "sk-ds-secret-123456");
    const rawSecrets = JSON.parse(fs.readFileSync(mrSecretsPath(home), "utf8")) as {
      engineApiKeys: Record<string, string>;
    };
    assert.equal(rawSecrets.engineApiKeys["provider:deepseek"], "sk-ds-secret-123456");
    assert.equal(deleteProviderApiKey("deepseek", home), true);
    assert.equal(getProviderApiKey("deepseek", home), undefined);

    // Round-trip [providers.<id>] and [mr.funnel]
    const providerCfg: ApiProviderConfig = {
      id: "deepseek",
      name: "DeepSeek Global",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      execution_models: ["deepseek-chat"],
      implementation_models: ["deepseek-reasoner"],
      investigation_models: ["deepseek-reasoner"],
      review_models: ["deepseek-reasoner"],
      triage_models: ["deepseek-chat"],
      disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["GitHub.COM"],
    };
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: { alpha: { enabled: true } },
        providers: { deepseek: providerCfg },
        mr: {
          ...emptyMr,
          enabled: true,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "deepseek",
            l1_model: "deepseek-chat",
            filter_categories: ["doc_only", "generated_or_noise"],
          },
        },
      },
      { env },
    );

    const loaded = loadConfig(cwd, { env });
    assert.equal(loaded.providers?.deepseek.preset, "deepseek");
    assert.deepEqual(loaded.providers?.deepseek.triage_models, ["deepseek-chat"]);
    assert.deepEqual(loaded.providers?.deepseek.allowed_hosts, ["github.com"]);
    assert.deepEqual(loaded.mr?.funnel, {
      l0_enabled: true,
      l1_enabled: true,
      l1_provider_id: "deepseek",
      l1_model: "deepseek-chat",
      filter_categories: ["doc_only", "generated_or_noise"],
    });

    // PUT /api/config without providers preserves existing.providers
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    const putRes = await fetch(`${ui.origin}/api/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        config: {
          schema_version: CONFIG_SCHEMA_VERSION,
          cli: { alpha: { enabled: false } },
        },
      }),
    });
    assert.equal(putRes.status, 200);
    const afterPut = loadConfig(cwd, { env });
    assert.equal(afterPut.cli.alpha?.enabled, false);
    assert.equal(afterPut.providers?.deepseek.id, "deepseek");
    assert.equal(afterPut.mr?.funnel?.l1_provider_id, "deepseek");
  });

  it("(b) supports /api/providers CRUD, secret redaction, mocked /models & /test, and strict /mr-access validation with CodeRabbit import", async () => {
    const { cwd, env } = isolatedEnv();

    const providerFetchOverride: ReviewFetchLike = async (url, init) => {
      const headers = new Headers(init?.headers);
      if (url === "https://api.xiaomimimo.com/v1/models") {
        assert.equal(headers.get("authorization"), "Bearer sk-mimo-very-secret-key-9999");
        return new Response(
          JSON.stringify({
            data: [{ id: "mimo-v2-flash" }, { id: "mimo-v2-pro" }, { id: "mimo-v2-flash" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://generativelanguage.googleapis.com/v1beta/models") {
        assert.equal(headers.get("x-goog-api-key"), "AIza-gemini-secret-key");
        return new Response(
          JSON.stringify({
            models: [{ name: "models/gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.anthropic.com/v1/models") {
        assert.equal(headers.get("x-api-key"), "sk-ant-bad-key");
        return new Response(
          JSON.stringify({ error: { message: "invalid key sk-ant-bad-key" } }),
          { status: 401, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      providerFetchOverride,
    });
    openServers.push(ui);

    // Check built-in presets include mimo
    const list0 = await fetch(`${ui.origin}/api/providers`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(list0.status, 200);
    const list0Json = (await list0.json()) as {
      ok: boolean;
      presets: typeof API_PROVIDER_PRESETS;
      providers: unknown[];
    };
    assert.equal(list0Json.ok, true);
    assert.equal(list0Json.presets.mimo.baseUrl, "https://api.xiaomimimo.com/v1");
    assert.equal(list0Json.presets.mimo.defaultModel, "mimo-v2-flash");
    assert.equal(list0Json.providers.length, 0);

    // PUT /api/providers/mimo creates provider + 0o600 secret + redacted hint
    const createRes = await fetch(`${ui.origin}/api/providers/mimo`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        name: "Xiaomi MiMo",
        preset: "mimo",
        protocol: "openai-compatible",
        base_url: "https://api.xiaomimimo.com/v1",
        models: ["mimo-v2-flash"],
        triage_models: ["mimo-v2-flash"],
        apiKey: "sk-mimo-very-secret-key-9999",
      }),
    });
    assert.equal(createRes.status, 200);
    const createdJson = (await createRes.json()) as {
      ok: boolean;
      provider: {
        id: string;
        hasApiKey: boolean;
        apiKeyHint: string;
        apiKey?: string;
      };
    };
    assert.equal(createdJson.provider.hasApiKey, true);
    assert.equal(createdJson.provider.apiKeyHint, "sk-m...9999");
    assert.equal("apiKey" in createdJson.provider, false);

    // POST /models with save: true fetches, deduplicates, sorts, and merges into provider.models
    const modelsRes = await fetch(`${ui.origin}/api/providers/mimo/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ save: true }),
    });
    assert.equal(modelsRes.status, 200);
    const modelsJson = (await modelsRes.json()) as {
      ok: boolean;
      models: string[];
      latencyMs: number;
      provider?: { models: string[] };
    };
    assert.equal(modelsJson.ok, true);
    assert.deepEqual(modelsJson.models, ["mimo-v2-flash", "mimo-v2-pro"]);
    assert.deepEqual(modelsJson.provider?.models, ["mimo-v2-flash", "mimo-v2-pro"]);

    // POST /test succeeds on mimo and redacts key on anthropic failure
    const testOk = await fetch(`${ui.origin}/api/providers/mimo/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(testOk.status, 200);
    const testOkJson = (await testOk.json()) as { ok: boolean; modelsCount: number };
    assert.equal(testOkJson.ok, true);
    assert.equal(testOkJson.modelsCount, 2);

    // Gemini /models strips models/ prefix
    const gemModelsRes = await fetch(`${ui.origin}/api/providers/gem/models`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        preset: "gemini",
        apiKey: "AIza-gemini-secret-key",
      }),
    });
    assert.equal(gemModelsRes.status, 200);
    const gemModelsJson = (await gemModelsRes.json()) as { models: string[] };
    assert.deepEqual(gemModelsJson.models, ["gemini-2.5-flash", "gemini-2.5-pro"]);

    const testFail = await fetch(`${ui.origin}/api/providers/ant/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        preset: "anthropic",
        apiKey: "sk-ant-bad-key",
      }),
    });
    assert.equal(testFail.status, 200);
    const testFailJson = (await testFail.json()) as { ok: boolean; error: string };
    assert.equal(testFailJson.ok, false);
    assert.equal(testFailJson.error.includes("sk-ant-bad-key"), false);
    assert.equal(testFailJson.error.includes("***"), true);

    // Strict /mr-access validation
    const noDisclaimer = await fetch(`${ui.origin}/api/providers/mimo/mr-access`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ mrEnabled: true }),
    });
    assert.equal(noDisclaimer.status, 400);

    const wildcardHost = await fetch(`${ui.origin}/api/providers/mimo/mr-access`, {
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
    assert.equal(wildcardHost.status, 400);

    const mismatchConfirm = await fetch(`${ui.origin}/api/providers/mimo/mr-access`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        addHost: {
          host: "git.example.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "other.example.com",
        },
      }),
    });
    assert.equal(mismatchConfirm.status, 400);

    // Seed CodeRabbit plugin whitelist before testing importFromCodeRabbit
    saveConfig(
      cwd,
      {
        ...loadConfig(cwd, { env }),
        plugins: {
          coderabbit: {
            enabled: true,
            disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
            allowed_hosts: ["github.com", "gitlab.internal.org"],
          },
        },
      },
      { env },
    );

    // importFromCodeRabbit rejects unauthorized host not in coderabbit.allowed_hosts
    const badImport = await fetch(`${ui.origin}/api/providers/mimo/mr-access`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        importFromCodeRabbit: {
          confirmRiskAccepted: true,
          hosts: ["evil.unauthorized.com"],
        },
      }),
    });
    assert.equal(badImport.status, 400);

    // Valid importFromCodeRabbit + addHost + mrEnabled
    const goodAccess = await fetch(`${ui.origin}/api/providers/mimo/mr-access`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        acceptDisclaimer: true,
        mrEnabled: true,
        importFromCodeRabbit: {
          confirmRiskAccepted: true,
          hosts: ["github.com"],
        },
        addHost: {
          host: "git.example.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "git.example.com",
        },
      }),
    });
    assert.equal(goodAccess.status, 200);
    const goodAccessJson = (await goodAccess.json()) as {
      provider: { mr_enabled: boolean; allowed_hosts: string[]; disclaimer_accepted_at?: string };
    };
    assert.equal(goodAccessJson.provider.mr_enabled, true);
    assert.ok(goodAccessJson.provider.disclaimer_accepted_at);
    assert.deepEqual([...goodAccessJson.provider.allowed_hosts].sort(), [
      "git.example.com",
      "github.com",
    ]);

    // removeHost + DELETE provider
    const removeHostRes = await fetch(`${ui.origin}/api/providers/mimo/mr-access`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ removeHost: "git.example.com" }),
    });
    assert.equal(removeHostRes.status, 200);
    const removeHostJson = (await removeHostRes.json()) as {
      provider: { allowed_hosts: string[] };
    };
    assert.deepEqual(removeHostJson.provider.allowed_hosts, ["github.com"]);

    const delRes = await fetch(`${ui.origin}/api/providers/mimo`, {
      method: "DELETE",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(delRes.status, 200);
    assert.equal(getProviderApiKey("mimo", { env }), undefined);
    assert.equal(loadConfig(cwd, { env }).providers, undefined);
  });

  it("(c) enforces assertProviderHostAllowed default-deny & origin check and isolates mode model pools", () => {
    const repoDir = initTempGitRepo("https://gitlab.internal.org/team/app.git");
    const baseProvider: ApiProviderConfig = {
      id: "ds",
      name: "DeepSeek",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      execution_models: ["deepseek-chat"],
      implementation_models: [],
      investigation_models: [],
      review_models: ["deepseek-reasoner"],
      triage_models: [],
      disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };

    // No cross-mode fallback in resolveProviderModelForMode
    assert.equal(resolveProviderModelForMode(baseProvider, "execution"), "deepseek-chat");
    assert.equal(resolveProviderModelForMode(baseProvider, "review"), "deepseek-reasoner");
    assert.equal(resolveProviderModelForMode(baseProvider, "triage"), undefined);
    assert.equal(
      resolveProviderModelForMode(baseProvider, "triage", "deepseek-chat"),
      "deepseek-chat",
    );

    // Default-deny gates
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: { ...baseProvider, mr_enabled: false },
          canonicalUrl: "https://github.com/org/repo/pull/1",
        }),
      /not enabled for MR review/,
    );
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: { ...baseProvider, disclaimer_accepted_at: undefined },
          canonicalUrl: "https://github.com/org/repo/pull/1",
        }),
      /disclaimer has not been accepted/,
    );
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: { ...baseProvider, allowed_hosts: [] },
          canonicalUrl: "https://github.com/org/repo/pull/1",
        }),
      /default-deny/,
    );
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: baseProvider,
          canonicalUrl: "https://evil.com/org/repo/pull/1",
        }),
      /not in provider "ds" allowed_hosts/,
    );

    // Origin remote host check
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: baseProvider,
          canonicalUrl: "https://github.com/org/repo/pull/1",
          repoDir,
        }),
      /origin remote host "gitlab\.internal\.org" is not in provider "ds" allowed_hosts/,
    );

    assert.doesNotThrow(() =>
      assertProviderHostAllowed({
        provider: {
          ...baseProvider,
          allowed_hosts: ["github.com", "gitlab.internal.org"],
        },
        canonicalUrl: "https://gitlab.internal.org/team/app/-/merge_requests/12",
        repoDir,
      }),
    );
  });

  it("(d) classifies L0 deterministic files, caches L1 triage in SQLite, enforces L1 host gate, and fails open on errors/omissions", async () => {
    const { env } = isolatedEnv();
    const url = "https://github.com/org/repo/pull/101";

    // L0 classification checks
    const moveFile: MrFileDiff = {
      path: "src/new/a.ts",
      oldPath: "src/old/a.ts",
      status: "R",
      plus: 0,
      minus: 0,
      patch: "",
    };
    const lockFile: MrFileDiff = {
      path: "package-lock.json",
      oldPath: "package-lock.json",
      status: "M",
      plus: 50,
      minus: 20,
      patch: "@@ -1,2 +1,2 @@\n-old\n+new\n",
    };
    const docFile: MrFileDiff = {
      path: "docs/README.md",
      oldPath: "docs/README.md",
      status: "M",
      plus: 3,
      minus: 0,
      patch: "@@ -1,1 +1,4 @@\n # Title\n+More docs\n",
    };
    const reqTxt: MrFileDiff = {
      path: "requirements.txt",
      oldPath: "requirements.txt",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n flask==3.0\n+requests==2.32\n",
    };
    const codeFile: MrFileDiff = {
      path: "src/auth.ts",
      oldPath: "src/auth.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,2 +1,3 @@\n export function check(x: string) {\n+  return x.length > 0;\n }\n",
    };
    const noiseFile: MrFileDiff = {
      path: "src/types.generated.ts",
      oldPath: "src/types.generated.ts",
      status: "M",
      plus: 2,
      minus: 1,
      patch: "@@ -1,1 +1,2 @@\n-export type A = 1;\n+export type A = 2;\n",
    };

    assert.equal(classifyFileL0(moveFile)?.category, "rename_or_move");
    assert.equal(classifyFileL0(lockFile)?.category, "generated_or_noise");
    assert.equal(classifyFileL0(docFile)?.category, "doc_only");
    assert.equal(classifyFileL0(docFile, ["rename_or_move"])?.skipDeepCr, false);
    assert.equal(classifyFileL0(reqTxt), null);
    assert.equal(classifyFileL0(codeFile), null);
    assert.equal(classifyFileL0(noiseFile)?.category, "generated_or_noise");

    const store = await openMrStore({ env });
    try {
      const codeFp = computeFileFingerprint(url, codeFile);
      const smallNoise: MrFileDiff = {
        path: "src/banners.ts",
        oldPath: "src/banners.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const BANNER = 'a';\n+const BANNER = 'b';\n",
      };
      const noiseFp = computeFileFingerprint(url, smallNoise);

      const provider: ApiProviderConfig = {
        id: "mimo",
        name: "MiMo",
        preset: "mimo",
        protocol: "openai-compatible",
        base_url: "https://api.xiaomimimo.com/v1",
        models: ["mimo-v2-flash"],
        execution_models: [],
        implementation_models: [],
        investigation_models: [],
        review_models: [],
        triage_models: ["mimo-v2-flash"],
        disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
        mr_enabled: true,
        allowed_hosts: ["github.com"],
      };
      setProviderApiKey("mimo", "sk-mimo-triage", { env });
      const config: Config = {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        providers: { mimo: provider },
      };

      // Disallowed host fails hard-gate before any fetch
      let fetchCalls = 0;
      await assert.rejects(
        () =>
          runFunnelL1Triage({
            canonicalUrl: "https://evil.host/org/repo/pull/1",
            items: [{ file: codeFile, fingerprint: codeFp }],
            funnelConfig: {
              l0_enabled: true,
              l1_enabled: true,
              l1_provider_id: "mimo",
              filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
            },
            config,
            secrets: { env },
            store,
            fetchOverride: async () => {
              fetchCalls += 1;
              return new Response("{}", { status: 200 });
            },
          }),
        /not in provider "mimo" allowed_hosts/,
      );
      assert.equal(fetchCalls, 0);

      // Omission fail-open: response returns smallNoise only -> codeFile fails open to real_code and is NOT cached
      const partialRes = await runFunnelL1Triage({
        canonicalUrl: url,
        items: [
          { file: codeFile, fingerprint: codeFp },
          { file: smallNoise, fingerprint: noiseFp },
        ],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "mimo",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config,
        secrets: { env },
        store,
        fetchOverride: async () => {
          fetchCalls += 1;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      files: [
                        {
                          path: "src/banners.ts",
                          category: "generated_or_noise",
                          priority: "skip",
                          reason: "Generated banner string",
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      assert.equal(fetchCalls, 1);
      assert.equal(partialRes.triages[0].path, "src/auth.ts");
      assert.equal(partialRes.triages[0].category, "real_code");
      assert.equal(partialRes.triages[0].skipDeepCr, false);
      assert.equal(partialRes.triages[1].path, "src/banners.ts");
      assert.equal(partialRes.triages[1].skipDeepCr, true);

      // smallNoise is cached; codeFile was omitted so only codeFile is queried on second run
      const secondRes = await runFunnelL1Triage({
        canonicalUrl: url,
        items: [
          { file: codeFile, fingerprint: codeFp },
          { file: smallNoise, fingerprint: noiseFp },
        ],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "mimo",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config,
        secrets: { env },
        store,
        fetchOverride: async () => {
          fetchCalls += 1;
          return new Response("upstream error", { status: 500 });
        },
      });
      assert.equal(fetchCalls, 2);
      // HTTP 500 fails open to real_code for uncached codeFile while preserving cached smallNoise
      assert.equal(secondRes.triages[0].category, "real_code");
      assert.equal(secondRes.triages[0].skipDeepCr, false);
      assert.equal(secondRes.triages[1].category, "generated_or_noise");
      assert.equal(secondRes.triages[1].skipDeepCr, true);
      assert.ok(secondRes.error?.includes("HTTP 500"));

      // Snapshot & deleteMrData
      assert.equal(store.getMrStateSnapshot(url).fileTriages.length, 1);
      assert.equal(store.retainTriagesByFingerprint(url, []).length, 0);
      store.saveFileTriages(url, [partialRes.triages[1]]);
      assert.equal(store.listFileTriages(url).length, 1);
      store.deleteMrData(url);
      assert.equal(store.listFileTriages(url).length, 0);
    } finally {
      store.close();
    }
  });

  it("(e) integrates L0 -> L1 -> L2 into streamReviewMr with funnel_stage events, global provider synthesis, and streamReviewMrFile bypass", async () => {
    const { env } = isolatedEnv();
    const url = "https://github.com/org/repo/pull/202";
    const baseSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";

    const docFile: MrFileDiff = {
      path: "README.md",
      oldPath: "README.md",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n # App\n+Updated docs\n",
    };
    const lockFile: MrFileDiff = {
      path: "bun.lock",
      oldPath: "bun.lock",
      status: "M",
      plus: 2,
      minus: 1,
      patch: "@@ -1,1 +1,2 @@\n-old\n+new\n",
    };
    const bannerFile: MrFileDiff = {
      path: "src/constants.ts",
      oldPath: "src/constants.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const V = '1';\n+export const V = '2';\n",
    };
    const codeFile: MrFileDiff = {
      path: "src/core.ts",
      oldPath: "src/core.ts",
      status: "M",
      plus: 2,
      minus: 0,
      patch: "@@ -1,1 +1,3 @@\n export function run(x: any) {\n+  return x.foo;\n }\n",
    };

    const provider: ApiProviderConfig = {
      id: "deepseek",
      name: "DeepSeek Global",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: ["deepseek-reasoner"],
      triage_models: ["deepseek-chat"],
      disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };
    setProviderApiKey("deepseek", "sk-ds-global-key", { env });

    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: { deepseek: provider },
      mr: {
        ...normalizeMrConfig({}),
        enabled: true,
        synthesizer_enabled: false,
        funnel: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-chat",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
      },
    };

    // Synthesizes provider:deepseek into resolveAvailableEngines ONLY when configured & mr_enabled
    const available = resolveAvailableEngines(config, { env });
    const synthesized = available.find((e) => e.id === "provider:deepseek");
    assert.ok(synthesized);
    assert.equal(synthesized.available, true);
    assert.deepEqual(synthesized.candidateModels, ["deepseek-reasoner"]);

    const l2PromptPaths: string[][] = [];
    const fetchOverride: ReviewFetchLike = async (_reqUrl, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model: string;
        messages: Array<{ role: string; content: string }>;
      };
      if (body.model === "deepseek-chat") {
        // L1 triage call
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: [
                      {
                        path: "src/constants.ts",
                        category: "generated_or_noise",
                        priority: "skip",
                        reason: "Version bump constant only",
                      },
                      {
                        path: "src/core.ts",
                        category: "real_code",
                        priority: "high",
                        reason: "Core logic edit",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      // L2 Deep CR call (deepseek-reasoner)
      const userJson = JSON.parse(body.messages[1].content) as {
        files: Array<{ path: string }>;
      };
      l2PromptPaths.push(userJson.files.map((f) => f.path));
      const sse = [
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: `${JSON.stringify({
                  type: "finding",
                  path: "src/core.ts",
                  hunk: 1,
                  side: "new",
                  newLine: 2,
                  risk: "medium",
                  reason: "Missing null check on x",
                  suggestion: "Check x != null",
                })}\n`,
              },
            },
          ],
        })}`,
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                content: `${JSON.stringify({
                  type: "file_reviewed",
                  path: "src/core.ts",
                  risk: "medium",
                  summary: "Checked core.ts",
                })}\n`,
              },
            },
          ],
        })}`,
        "data: [DONE]\n",
      ].join("\n\n");
      return new Response(sse, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const store = await openMrStore({ env });
    try {
      const events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: url,
        baseSha,
        headSha,
        files: [docFile, lockFile, bannerFile, codeFile],
        config,
        secrets: { env },
        store,
        engineIds: ["provider:deepseek"],
        fetchOverride,
        env,
      })) {
        events.push(ev);
      }

      const funnelEvents = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> => e.type === "funnel_stage",
      );
      assert.deepEqual(
        funnelEvents.map((e) => e.stage),
        ["l0", "l1_start", "l1_progress", "l1_progress", "l1_done", "l2_start"],
      );
      assert.equal(funnelEvents[0].totalFiles, 4);
      assert.equal(funnelEvents[0].l0Filtered, 2);
      assert.equal(funnelEvents[2].l1Done, 0);
      assert.equal(funnelEvents[2].l1Total, 2);
      assert.equal(funnelEvents[2].l1BatchIndex, 0);
      assert.equal(funnelEvents[2].l1TotalBatches, 1);
      assert.equal(funnelEvents[3].l1Done, 2);
      assert.equal(funnelEvents[3].l1Total, 2);
      assert.equal(funnelEvents[3].l1BatchIndex, 1);
      assert.equal(funnelEvents[3].l1Filtered, 1);
      assert.equal(funnelEvents[3].deepCrFiles, 1);
      assert.equal(funnelEvents[4].l1Filtered, 1);
      assert.equal(funnelEvents[5].deepCrFiles, 1);

      // Only real_code file src/core.ts was sent to L2
      assert.deepEqual(l2PromptPaths, [["src/core.ts"]]);

      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv);
      assert.deepEqual(doneEv.skippedFiles, ["README.md", "bun.lock", "src/constants.ts"]);

      // Single-file streamReviewMrFile bypasses funnel filtering for README.md
      let singleFileInvoked = false;
      const singleEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMrFile({
        canonicalUrl: url,
        baseSha,
        headSha,
        file: docFile,
        fingerprint: computeFileFingerprint(url, docFile),
        config,
        secrets: { env },
        store,
        engineIds: ["provider:deepseek"],
        env,
        fetchOverride: async () => {
          singleFileInvoked = true;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      items: [
                        {
                          hunk: 1,
                          side: "new",
                          newLine: 2,
                          risk: "none",
                          reason: "Doc checked",
                          suggestion: "No changes needed",
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      })) {
        singleEvents.push(ev);
      }
      assert.equal(singleFileInvoked, true);
      assert.ok(singleEvents.some((e) => e.type === "engine_done"));
    } finally {
      store.close();
    }
  });

  it("(f) injects .coderabbit.yaml reviews.path_filters cleanly for both untracked and tracked repos without altering CLI args or repoDir", async () => {
    const { env } = isolatedEnv();
    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };
    const codeFile: MrFileDiff = {
      path: "src/app.ts",
      oldPath: "src/app.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;\n",
    };

    // Case 1: Repository without .coderabbit.yaml -> untracked + info/exclude
    const repo1 = initTempGitRepo("https://github.com/org/repo.git");
    fs.mkdirSync(path.join(repo1, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo1, "src/app.ts"), "export const x = 1;\n", "utf8");
    runGit(repo1, ["add", "."]);
    runGit(repo1, ["commit", "-m", "base"]);
    const base1 = runGit(repo1, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo1, "src/app.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");
    runGit(repo1, ["add", "."]);
    runGit(repo1, ["commit", "-m", "head"]);
    const head1 = runGit(repo1, ["rev-parse", "HEAD"]);

    let seenArgs1: string[] = [];
    let seenYaml1 = "";
    let seenGitStatus1 = "dirty";
    await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/10",
      baseSha: base1,
      headSha: head1,
      files: [codeFile],
      excludedPaths: ["README.md", "package-lock.json"],
      repoDir: repo1,
      config,
      env,
      cliRunnerOverride: async (req) => {
        seenArgs1 = [...req.args];
        seenYaml1 = fs.readFileSync(path.join(req.cwd!, ".coderabbit.yaml"), "utf8");
        seenGitStatus1 = runGit(req.cwd!, ["status", "--porcelain"]);
        return { exitCode: 0, stdout: `${JSON.stringify({ type: "complete" })}\n`, stderr: "" };
      },
    });
    assert.deepEqual(seenArgs1, ["review", "--agent", "--fresh", "--base-commit", base1]);
    assert.equal(seenGitStatus1, "");
    assert.ok(seenYaml1.includes("reviews:"));
    assert.ok(seenYaml1.includes("path_filters:"));
    assert.ok(seenYaml1.includes('"!README.md"'));
    assert.ok(seenYaml1.includes('"!package-lock.json"'));
    assert.equal(fs.existsSync(path.join(repo1, ".coderabbit.yaml")), false);
    assert.equal(runGit(repo1, ["status", "--porcelain"]), "");

    // Case 2: Repository with tracked .coderabbit.yaml -> merge + git update-index --skip-worktree
    const repo2 = initTempGitRepo("https://github.com/org/repo.git");
    const originalYaml = [
      'language: "zh-CN"',
      "reviews:",
      "  profile: assertive",
      "  path_filters:",
      '    - "src/**"',
      "",
    ].join("\n");
    fs.writeFileSync(path.join(repo2, ".coderabbit.yaml"), originalYaml, "utf8");
    fs.mkdirSync(path.join(repo2, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo2, "src/app.ts"), "export const x = 1;\n", "utf8");
    runGit(repo2, ["add", "."]);
    runGit(repo2, ["commit", "-m", "base"]);
    const base2 = runGit(repo2, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo2, "src/app.ts"), "export const x = 1;\nexport const y = 2;\n", "utf8");
    runGit(repo2, ["add", "."]);
    runGit(repo2, ["commit", "-m", "head"]);
    const head2 = runGit(repo2, ["rev-parse", "HEAD"]);

    let seenArgs2: string[] = [];
    let seenYaml2 = "";
    let seenGitStatus2 = "dirty";
    await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/11",
      baseSha: base2,
      headSha: head2,
      files: [codeFile],
      excludedPaths: ["README.md"],
      repoDir: repo2,
      config,
      env,
      cliRunnerOverride: async (req) => {
        seenArgs2 = [...req.args];
        seenYaml2 = fs.readFileSync(path.join(req.cwd!, ".coderabbit.yaml"), "utf8");
        seenGitStatus2 = runGit(req.cwd!, ["status", "--porcelain"]);
        return { exitCode: 0, stdout: `${JSON.stringify({ type: "complete" })}\n`, stderr: "" };
      },
    });
    assert.deepEqual(seenArgs2, ["review", "--agent", "--fresh", "--base-commit", base2]);
    assert.equal(seenGitStatus2, "");
    assert.ok(seenYaml2.includes('language: "zh-CN"'));
    assert.ok(seenYaml2.includes("profile: assertive"));
    assert.ok(seenYaml2.includes('"src/**"'));
    assert.ok(seenYaml2.includes('"!README.md"'));
    assert.equal(fs.readFileSync(path.join(repo2, ".coderabbit.yaml"), "utf8"), originalYaml);
    assert.equal(runGit(repo2, ["status", "--porcelain"]), "");
  });

  it("(g) unifies global one-time disclaimer and PUT /api/mr/cloud-whitelist sync & removal across CodeRabbit and providers", async () => {
    const { cwd, env } = isolatedEnv();

    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        plugins: {
          coderabbit: {
            enabled: false,
            allowed_hosts: [],
          },
        },
        providers: {
          mimo: {
            id: "mimo",
            name: "Xiaomi MiMo",
            preset: "mimo",
            protocol: "openai-compatible",
            base_url: "https://api.xiaomimimo.com/v1",
            models: ["mimo-v2-flash"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: ["mimo-v2-flash"],
            triage_models: ["mimo-v2-flash"],
            allowed_hosts: [],
          },
        },
      },
      { env },
    );

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
    });
    openServers.push(ui);

    // Reject addHost before disclaimer is accepted
    const preDiscRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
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
    assert.equal(preDiscRes.status, 400);

    // Accept global disclaimer once via POST /api/providers/accept-disclaimer
    const acceptRes = await fetch(`${ui.origin}/api/providers/accept-disclaimer`, {
      method: "POST",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(acceptRes.status, 200);
    const acceptJson = (await acceptRes.json()) as {
      ok: boolean;
      thirdPartyDisclaimerAcceptedAt: string;
    };
    assert.equal(acceptJson.ok, true);
    assert.ok(acceptJson.thirdPartyDisclaimerAcceptedAt);

    // Both GET /api/providers and GET /api/plugins expose thirdPartyDisclaimerAcceptedAt
    const providersRes = await fetch(`${ui.origin}/api/providers`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const providersJson = (await providersRes.json()) as {
      thirdPartyDisclaimerAcceptedAt: string | null;
      providers: Array<{ id: string; disclaimer_accepted_at?: string }>;
    };
    assert.equal(
      providersJson.thirdPartyDisclaimerAcceptedAt,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );
    assert.equal(
      providersJson.providers[0]?.disclaimer_accepted_at,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );

    const pluginsRes = await fetch(`${ui.origin}/api/plugins`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const pluginsJson = (await pluginsRes.json()) as {
      thirdPartyDisclaimerAcceptedAt: string | null;
      plugins: { coderabbit: { config: { disclaimer_accepted_at?: string } } };
    };
    assert.equal(
      pluginsJson.thirdPartyDisclaimerAcceptedAt,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );
    assert.equal(
      pluginsJson.plugins.coderabbit.config.disclaimer_accepted_at,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );

    // Strict double-confirm & non-wildcard validation on PUT /api/mr/cloud-whitelist
    const wildcardRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "*.github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "*.github.com",
        },
      }),
    });
    assert.equal(wildcardRes.status, 400);

    const mismatchRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        addHost: {
          host: "github.com",
          confirmRiskAccepted: true,
          confirmHostMatch: "gitlab.com",
        },
      }),
    });
    assert.equal(mismatchRes.status, 400);

    // Valid addHost syncs into cloud_allowed_hosts, plugins.coderabbit, and all providers
    const addRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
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
    assert.equal(addRes.status, 200);
    const addJson = (await addRes.json()) as {
      ok: boolean;
      cloudAllowedHosts: string[];
      thirdPartyDisclaimerAcceptedAt: string | null;
    };
    assert.deepEqual(addJson.cloudAllowedHosts, ["github.com"]);
    assert.equal(
      addJson.thirdPartyDisclaimerAcceptedAt,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );

    const afterAddCfg = loadConfig(cwd, { env });
    assert.deepEqual(afterAddCfg.cloud_allowed_hosts, ["github.com"]);
    assert.deepEqual(afterAddCfg.plugins?.coderabbit?.allowed_hosts, ["github.com"]);
    assert.deepEqual(afterAddCfg.providers?.mimo?.allowed_hosts, ["github.com"]);

    // Creating a new provider automatically inherits global disclaimer & cloud_allowed_hosts
    const createDeepseekRes = await fetch(`${ui.origin}/api/providers/deepseek`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        name: "DeepSeek",
        preset: "deepseek",
        protocol: "openai-compatible",
        base_url: "https://api.deepseek.com/v1",
        models: ["deepseek-chat"],
        review_models: ["deepseek-chat"],
      }),
    });
    assert.equal(createDeepseekRes.status, 200);
    const createdDeepseek = (await createDeepseekRes.json()) as {
      provider: { disclaimer_accepted_at?: string; allowed_hosts: string[] };
    };
    assert.equal(
      createdDeepseek.provider.disclaimer_accepted_at,
      acceptJson.thirdPartyDisclaimerAcceptedAt,
    );
    assert.deepEqual(createdDeepseek.provider.allowed_hosts, ["github.com"]);

    // removeHost revokes immediately everywhere
    const removeRes = await fetch(`${ui.origin}/api/mr/cloud-whitelist`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ removeHost: "github.com" }),
    });
    assert.equal(removeRes.status, 200);
    const removeJson = (await removeRes.json()) as { cloudAllowedHosts: string[] };
    assert.deepEqual(removeJson.cloudAllowedHosts, []);

    const afterRemoveCfg = loadConfig(cwd, { env });
    assert.deepEqual(afterRemoveCfg.cloud_allowed_hosts ?? [], []);
    assert.deepEqual(afterRemoveCfg.plugins?.coderabbit?.allowed_hosts, []);
    assert.deepEqual(afterRemoveCfg.providers?.mimo?.allowed_hosts, []);
    assert.deepEqual(afterRemoveCfg.providers?.deepseek?.allowed_hosts, []);
  });

  it("queries DeepSeek and Kimi live balances, redacts secrets on error, and skips HTTP for unsupported presets", async () => {
    const { env } = isolatedEnv();

    // 1. DeepSeek /user/balance parsing
    let requestedUrl = "";
    let requestedAuth = "";
    const deepseekFetch: ReviewFetchLike = async (input, init) => {
      requestedUrl = String(input);
      const headers = new Headers(init?.headers);
      requestedAuth = headers.get("Authorization") ?? "";
      return new Response(
        JSON.stringify({
          is_available: true,
          balance_infos: [
            {
              currency: "CNY",
              total_balance: "110.00",
              granted_balance: "10.00",
              topped_up_balance: "100.00",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const dsProvider: ApiProviderConfig = {
      id: "deepseek",
      name: "DeepSeek",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat"],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: [],
      triage_models: [],
      allowed_hosts: [],
    };
    assert.equal(providerSupportsBalance(dsProvider), true);
    assert.equal(resolveProviderConsoleUrl(dsProvider), "https://platform.deepseek.com/usage");

    const dsRes = await fetchProviderBalance({
      provider: dsProvider,
      apiKey: "sk-ds-secret-123",
      env,
      fetchOverride: deepseekFetch,
    });
    assert.equal(requestedUrl, "https://api.deepseek.com/user/balance");
    assert.equal(requestedAuth, "Bearer sk-ds-secret-123");
    assert.equal(dsRes.ok, true);
    assert.equal(dsRes.supported, true);
    assert.equal(dsRes.isAvailable, true);
    assert.equal(dsRes.consoleUrl, "https://platform.deepseek.com/usage");
    assert.deepEqual(dsRes.balances, [
      {
        currency: "CNY",
        totalBalance: "110.00",
        grantedBalance: "10.00",
        toppedUpBalance: "100.00",
      },
    ]);

    // DeepSeek error redaction
    const dsErrorFetch: ReviewFetchLike = async () =>
      new Response("Unauthorized for key sk-ds-secret-123", { status: 401 });
    const dsErrRes = await fetchProviderBalance({
      provider: dsProvider,
      apiKey: "sk-ds-secret-123",
      env,
      fetchOverride: dsErrorFetch,
    });
    assert.equal(dsErrRes.ok, false);
    assert.equal(dsErrRes.supported, true);
    assert.ok(dsErrRes.error?.includes("***"));
    assert.ok(!dsErrRes.error?.includes("sk-ds-secret-123"));

    // 2. Kimi .cn (CNY) and .ai (USD)
    const kimiUrls: string[] = [];
    const kimiFetch: ReviewFetchLike = async (input) => {
      kimiUrls.push(String(input));
      return new Response(
        JSON.stringify({
          code: 0,
          data: {
            available_balance: 49.59,
            voucher_balance: 5,
            cash_balance: 44.59,
          },
          status: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const kimiCn: ApiProviderConfig = {
      ...dsProvider,
      id: "kimi-cn",
      name: "Kimi CN",
      preset: "kimi",
      base_url: "https://api.moonshot.cn/v1",
    };
    const kimiCnRes = await fetchProviderBalance({
      provider: kimiCn,
      apiKey: "sk-kimi-cn",
      env,
      fetchOverride: kimiFetch,
    });
    assert.equal(kimiUrls[0], "https://api.moonshot.cn/v1/users/me/balance");
    assert.equal(kimiCnRes.ok, true);
    assert.equal(kimiCnRes.supported, true);
    assert.equal(kimiCnRes.isAvailable, true);
    assert.equal(kimiCnRes.consoleUrl, "https://platform.moonshot.cn/console/account");
    assert.deepEqual(kimiCnRes.balances, [
      {
        currency: "CNY",
        totalBalance: "49.59",
        grantedBalance: "5.00",
        toppedUpBalance: "44.59",
      },
    ]);

    const kimiAi: ApiProviderConfig = {
      ...dsProvider,
      id: "kimi-ai",
      name: "Kimi AI",
      preset: "kimi",
      base_url: "https://api.moonshot.ai",
    };
    const kimiAiRes = await fetchProviderBalance({
      provider: kimiAi,
      apiKey: "sk-kimi-ai",
      env,
      fetchOverride: kimiFetch,
    });
    assert.equal(kimiUrls[1], "https://api.moonshot.ai/v1/users/me/balance");
    assert.equal(kimiAiRes.ok, true);
    assert.equal(kimiAiRes.consoleUrl, "https://platform.moonshot.ai/console/account");
    assert.equal(kimiAiRes.balances?.[0]?.currency, "USD");

    // 3. Xiaomi MiMo Pay-as-you-go (/v1/platform/balance) & Token Plan (/v1/platform/token_plan)
    const mimoUrls: string[] = [];
    const mimoPaygFetch: ReviewFetchLike = async (input) => {
      mimoUrls.push(String(input));
      return new Response(
        JSON.stringify({
          balance_infos: [{ currency: "CNY", total_available: 66.5 }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const mimoProvider: ApiProviderConfig = {
      ...dsProvider,
      id: "mimo",
      name: "Xiaomi MiMo",
      preset: "mimo",
      base_url: "https://api.xiaomimimo.com/v1",
    };
    assert.equal(providerSupportsBalance(mimoProvider), true);
    const mimoRes = await fetchProviderBalance({
      provider: mimoProvider,
      apiKey: "sk-mimo",
      env,
      fetchOverride: mimoPaygFetch,
    });
    assert.equal(mimoUrls[0], "https://api.xiaomimimo.com/v1/platform/balance");
    assert.equal(mimoRes.ok, true);
    assert.equal(mimoRes.supported, true);
    assert.equal(mimoRes.isAvailable, true);
    assert.deepEqual(mimoRes.balances, [{ currency: "CNY", totalBalance: "66.50" }]);

    const mimoTokenPlanFetch: ReviewFetchLike = async (input) => {
      mimoUrls.push(String(input));
      return new Response(
        JSON.stringify({
          plan_code: "pro",
          period: { start_at: "2026-12-01 00:00:00", end_at: "2027-01-01 00:00:00" },
          quota: {
            total_credits: 456000000000,
            used_credits: 26340750440,
            remaining_credits: 429659249560,
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const mimoPlanProvider: ApiProviderConfig = {
      ...dsProvider,
      id: "mimo-plan",
      name: "Xiaomi MiMo Token Plan",
      preset: "mimo",
      base_url: "https://token-plan-cn.xiaomimimo.com/v1",
    };
    const mimoPlanRes = await fetchProviderBalance({
      provider: mimoPlanProvider,
      apiKey: "sk-mimo-plan",
      env,
      fetchOverride: mimoTokenPlanFetch,
    });
    assert.equal(mimoUrls[1], "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan");
    assert.equal(mimoPlanRes.ok, true);
    assert.equal(mimoPlanRes.supported, true);
    assert.equal(mimoPlanRes.isAvailable, true);
    assert.equal(mimoPlanRes.planCode, "pro");
    assert.deepEqual(mimoPlanRes.quotas, [
      {
        name: "Credits",
        usedPercent: 5.8,
        used: 26340750440,
        limit: 456000000000,
        remaining: 429659249560,
        unit: "credits",
        resetsAt: "2027-01-01T00:00:00Z",
      },
    ]);

    // 4. Kimi Code Subscription (api.kimi.com/coding/v1/usages)
    let kimiCodeUrl = "";
    const kimiCodeFetch: ReviewFetchLike = async (input) => {
      kimiCodeUrl = String(input);
      return new Response(
        JSON.stringify({
          usage: { limit: 1000, used: 120, remaining: 880, resetTime: "2026-12-25T00:00:00Z" },
          limits: [
            {
              window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
              detail: { limit: 200, used: 50, remaining: 150, resetTime: "2026-12-18T12:00:00Z" },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const kimiCodeProvider: ApiProviderConfig = {
      ...dsProvider,
      id: "kimi-code",
      name: "Kimi Code",
      preset: "kimi",
      base_url: "https://api.kimi.com/coding",
    };
    assert.equal(providerSupportsBalance(kimiCodeProvider), true);
    const kimiCodeRes = await fetchProviderBalance({
      provider: kimiCodeProvider,
      apiKey: "sk-kimi-code",
      env,
      fetchOverride: kimiCodeFetch,
    });
    assert.equal(kimiCodeUrl, "https://api.kimi.com/coding/v1/usages");
    assert.equal(kimiCodeRes.ok, true);
    assert.equal(kimiCodeRes.supported, true);
    assert.equal(kimiCodeRes.isAvailable, true);
    assert.equal(kimiCodeRes.quotas?.length, 2);
    assert.equal(kimiCodeRes.quotas?.[0]?.name, "7 days");
    assert.equal(kimiCodeRes.quotas?.[0]?.usedPercent, 12);
    assert.equal(kimiCodeRes.quotas?.[1]?.name, "5 hours");
    assert.equal(kimiCodeRes.quotas?.[1]?.usedPercent, 25);

    // 5. Unsupported preset (OpenAI) makes ZERO outbound HTTP requests
    let openaiCalls = 0;
    const openaiFetch: ReviewFetchLike = async () => {
      openaiCalls += 1;
      return new Response("should not be called", { status: 500 });
    };
    const openaiProvider: ApiProviderConfig = {
      ...dsProvider,
      id: "openai",
      name: "OpenAI",
      preset: "openai",
      base_url: "https://api.openai.com/v1",
    };
    assert.equal(providerSupportsBalance(openaiProvider), false);
    const openaiRes = await fetchProviderBalance({
      provider: openaiProvider,
      apiKey: "sk-openai",
      env,
      fetchOverride: openaiFetch,
    });
    assert.equal(openaiCalls, 0);
    assert.equal(openaiRes.ok, true);
    assert.equal(openaiRes.supported, false);
    assert.equal(
      openaiRes.consoleUrl,
      "https://platform.openai.com/settings/organization/billing/overview",
    );
  });

  it("exposes POST /api/providers/:id/balance and attaches balance on /test for supported providers", async () => {
    const { cwd, env } = isolatedEnv();
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        providers: {
          deepseek: {
            id: "deepseek",
            name: "DeepSeek",
            preset: "deepseek",
            protocol: "openai-compatible",
            base_url: "https://api.deepseek.com/v1",
            models: ["deepseek-chat"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: [],
            triage_models: [],
            allowed_hosts: [],
          },
          "deepseek-nokey": {
            id: "deepseek-nokey",
            name: "DeepSeek NoKey",
            preset: "deepseek",
            protocol: "openai-compatible",
            base_url: "https://api.deepseek.com/v1",
            models: ["deepseek-chat"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: [],
            triage_models: [],
            allowed_hosts: [],
          },
          mimo: {
            id: "mimo",
            name: "Xiaomi MiMo",
            preset: "mimo",
            protocol: "openai-compatible",
            base_url: "https://api.xiaomimimo.com/v1",
            models: ["mimo-v2-flash"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: [],
            triage_models: [],
            allowed_hosts: [],
          },
          "mimo-plan": {
            id: "mimo-plan",
            name: "Xiaomi MiMo Token Plan",
            preset: "mimo",
            protocol: "openai-compatible",
            base_url: "https://token-plan-cn.xiaomimimo.com/v1",
            models: ["mimo-v2-flash"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: [],
            triage_models: [],
            allowed_hosts: [],
          },
          openai: {
            id: "openai",
            name: "OpenAI",
            preset: "openai",
            protocol: "openai-compatible",
            base_url: "https://api.openai.com/v1",
            models: ["gpt-4.1-mini"],
            execution_models: [],
            implementation_models: [],
            investigation_models: [],
            review_models: [],
            triage_models: [],
            allowed_hosts: [],
          },
        },
      },
      { env },
    );
    setProviderApiKey("deepseek", "sk-ds-route-key", { env });
    setProviderApiKey("mimo", "sk-mimo-route-key", { env });
    setProviderApiKey("mimo-plan", "sk-mimo-plan-route-key", { env });

    const mockFetch: ReviewFetchLike = async (input) => {
      const url = String(input);
      if (url === "https://api.deepseek.com/v1/models") {
        return new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url === "https://api.deepseek.com/user/balance") {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "88.50",
                granted_balance: "8.50",
                topped_up_balance: "80.00",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.xiaomimimo.com/v1/platform/balance") {
        return new Response(
          JSON.stringify({
            balance_infos: [{ currency: "CNY", total_available: 42.25 }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan") {
        return new Response(
          JSON.stringify({
            plan_code: "pro",
            period: { start_at: "2026-12-01 00:00:00", end_at: "2027-01-01 00:00:00" },
            quota: {
              total_credits: 1000,
              used_credits: 58,
              remaining_credits: 942,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected url", { status: 500 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      providerFetchOverride: mockFetch,
    });
    openServers.push(ui);

    // 1. POST /api/providers/deepseek/balance
    const dsBalRes = await fetch(`${ui.origin}/api/providers/deepseek/balance`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(dsBalRes.status, 200);
    const dsBalJson = (await dsBalRes.json()) as {
      ok: boolean;
      supported: boolean;
      balances?: Array<{ currency: string; totalBalance: string }>;
    };
    assert.equal(dsBalJson.ok, true);
    assert.equal(dsBalJson.supported, true);
    assert.equal(dsBalJson.balances?.[0]?.totalBalance, "88.50");

    // 2. POST /api/providers/deepseek-nokey/balance -> 200 with missing key error
    const noKeyRes = await fetch(`${ui.origin}/api/providers/deepseek-nokey/balance`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(noKeyRes.status, 200);
    const noKeyJson = (await noKeyRes.json()) as {
      ok: boolean;
      supported: boolean;
      error?: string;
    };
    assert.equal(noKeyJson.ok, false);
    assert.equal(noKeyJson.supported, true);
    assert.equal(noKeyJson.error, "API key is not configured");

    // 3. POST /api/providers/mimo/balance -> 200 supported: true with MiMo PAYG balance
    const mimoBalRes = await fetch(`${ui.origin}/api/providers/mimo/balance`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(mimoBalRes.status, 200);
    const mimoBalJson = (await mimoBalRes.json()) as {
      ok: boolean;
      supported: boolean;
      balances?: Array<{ currency: string; totalBalance: string }>;
    };
    assert.equal(mimoBalJson.ok, true);
    assert.equal(mimoBalJson.supported, true);
    assert.equal(mimoBalJson.balances?.[0]?.totalBalance, "42.25");

    // 4. POST /api/providers/mimo-plan/balance -> 200 supported: true with Token Plan quotas
    const mimoPlanRes = await fetch(`${ui.origin}/api/providers/mimo-plan/balance`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(mimoPlanRes.status, 200);
    const mimoPlanJson = (await mimoPlanRes.json()) as {
      ok: boolean;
      supported: boolean;
      planCode?: string;
      quotas?: Array<{ name: string; usedPercent: number }>;
    };
    assert.equal(mimoPlanJson.ok, true);
    assert.equal(mimoPlanJson.supported, true);
    assert.equal(mimoPlanJson.planCode, "pro");
    assert.equal(mimoPlanJson.quotas?.[0]?.usedPercent, 5.8);

    // 5. POST /api/providers/openai/balance -> 200 supported: false with consoleUrl
    const openaiBalRes = await fetch(`${ui.origin}/api/providers/openai/balance`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(openaiBalRes.status, 200);
    const openaiBalJson = (await openaiBalRes.json()) as {
      ok: boolean;
      supported: boolean;
      consoleUrl?: string;
    };
    assert.equal(openaiBalJson.ok, true);
    assert.equal(openaiBalJson.supported, false);
    assert.equal(
      openaiBalJson.consoleUrl,
      "https://platform.openai.com/settings/organization/billing/overview",
    );

    // 6. POST /api/providers/deepseek/test attaches balance
    const testRes = await fetch(`${ui.origin}/api/providers/deepseek/test`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      balance?: { ok: boolean; balances?: Array<{ totalBalance: string }> };
    };
    assert.equal(testJson.ok, true);
    assert.equal(testJson.balance?.ok, true);
    assert.equal(testJson.balance?.balances?.[0]?.totalBalance, "88.50");
  });

  it("exposes GET /api/providers/:id/quota for DeepSeek, Kimi Coding, Moonshot Standard, and Xiaomi MiMo fallback", async () => {
    const { cwd, env } = isolatedEnv();

    const cfg = normalizeConfig({
      providers: {
        deepseek: {
          id: "deepseek",
          name: "DeepSeek",
          preset: "deepseek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          models: ["deepseek-chat"],
        },
        "kimi-coding": {
          id: "kimi-coding",
          name: "Kimi Coding",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.kimi.com/coding/v1",
          models: ["kimi-for-coding"],
        },
        "kimi-std": {
          id: "kimi-std",
          name: "Moonshot Standard",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.moonshot.cn/v1",
          models: ["moonshot-v1-auto"],
        },
        mimo: {
          id: "mimo",
          name: "Xiaomi MiMo",
          preset: "mimo",
          protocol: "openai-compatible",
          base_url: "https://api.xiaomimimo.com/v1",
          models: ["mimo-v2-flash"],
        },
        "deepseek-nokey": {
          id: "deepseek-nokey",
          name: "DeepSeek No Key",
          preset: "deepseek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          models: ["deepseek-chat"],
        },
      },
    });
    saveConfig(cwd, cfg, { env });
    setProviderApiKey("deepseek", "sk-ds-quota-secret", { env });
    setProviderApiKey("kimi-coding", "sk-kimi-coding-secret", { env });
    setProviderApiKey("kimi-std", "sk-moonshot-std-secret", { env });
    setProviderApiKey("mimo", "sk-mimo-secret", { env });

    const seenUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seenUrls.push(url);
      if (url === "https://api.deepseek.com/user/balance") {
        return new Response(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "CNY",
                total_balance: "110.00",
                granted_balance: "10.00",
                topped_up_balance: "100.00",
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.kimi.com/coding/v1/usages") {
        return new Response(
          JSON.stringify({
            user: { membership: { level: "LEVEL_INTERMEDIATE" } },
            usage: {
              limit: 1000,
              used: 150,
              remaining: 850,
              resetTime: "2026-12-25T00:00:00Z",
            },
            limits: [
              {
                window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
                detail: {
                  limit: 100,
                  used: 28,
                  remaining: 72,
                  resetTime: "2026-12-18T12:00:00Z",
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.moonshot.cn/v1/users/me/balance") {
        return new Response(
          JSON.stringify({
            data: {
              available_balance: 49.59,
              cash_balance: 44.59,
              voucher_balance: 5,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url === "https://api.xiaomimimo.com/v1/platform/token_plan") {
        return new Response("Not Found", { status: 404 });
      }
      return new Response("Not Found", { status: 404 });
    }) as unknown as ReviewFetchLike;

    const ui = await startUiServer({
      cwd,
      env,
      port: 0,
      open: false,
      autoShutdown: false,
      providerFetchOverride: mockFetch,
    });
    openServers.push(ui);

    // 1. DeepSeek /user/balance
    const dsRes = await fetch(`${ui.origin}/api/providers/deepseek/quota`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(dsRes.status, 200);
    const dsJson = (await dsRes.json()) as {
      ok: boolean;
      providerId: string;
      quota: {
        supported: boolean;
        ok: boolean;
        kind: string;
        summary: string;
        currency?: string;
        availableBalance?: number;
      };
    };
    assert.equal(dsJson.ok, true);
    assert.equal(dsJson.providerId, "deepseek");
    assert.equal(dsJson.quota.supported, true);
    assert.equal(dsJson.quota.error, undefined);
    assert.equal(dsJson.quota.ok, true);
    assert.equal(dsJson.quota.kind, "balance");
    assert.equal(dsJson.quota.summary, "¥110.00");
    assert.equal(dsJson.quota.currency, "CNY");
    assert.equal(dsJson.quota.availableBalance, 110);

    // 2. Kimi Coding /coding/v1/usages
    const kcRes = await fetch(`${ui.origin}/api/providers/kimi-coding/quota`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(kcRes.status, 200);
    const kcJson = (await kcRes.json()) as {
      ok: boolean;
      quota: {
        supported: boolean;
        ok: boolean;
        kind: string;
        summary: string;
        detail?: string;
        windows?: Array<{ label: string; percentRemaining?: number; remaining?: number; limit?: number }>;
      };
    };
    assert.equal(kcJson.ok, true);
    assert.equal(kcJson.quota.supported, true);
    assert.equal(kcJson.quota.ok, true);
    assert.equal(kcJson.quota.kind, "usage");
    assert.equal(kcJson.quota.summary, "85% · 5h 72%");
    assert.ok(kcJson.quota.detail?.includes("LEVEL_INTERMEDIATE"));
    assert.equal(kcJson.quota.windows?.length, 2);
    assert.equal(kcJson.quota.windows?.[0]?.percentRemaining, 85);
    assert.equal(kcJson.quota.windows?.[1]?.label, "5h");
    assert.equal(kcJson.quota.windows?.[1]?.percentRemaining, 72);

    // 3. Moonshot Standard /v1/users/me/balance
    const ksRes = await fetch(`${ui.origin}/api/providers/kimi-std/quota`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(ksRes.status, 200);
    const ksJson = (await ksRes.json()) as {
      ok: boolean;
      quota: { supported: boolean; ok: boolean; kind: string; summary: string; currency?: string };
    };
    assert.equal(ksJson.ok, true);
    assert.equal(ksJson.quota.supported, true);
    assert.equal(ksJson.quota.ok, true);
    assert.equal(ksJson.quota.kind, "balance");
    assert.equal(ksJson.quota.summary, "¥49.59");
    assert.equal(ksJson.quota.currency, "CNY");

    // 4. Xiaomi MiMo graceful unsupported fallback (404 is NOT an error)
    const mimoRes = await fetch(`${ui.origin}/api/providers/mimo/quota`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(mimoRes.status, 200);
    const mimoJson = (await mimoRes.json()) as {
      ok: boolean;
      quota: { supported: boolean; ok: boolean; kind: string; summary: string; consoleUrl?: string; error?: string };
    };
    assert.equal(mimoJson.ok, true);
    assert.equal(mimoJson.quota.supported, false);
    assert.equal(mimoJson.quota.ok, true);
    assert.equal(mimoJson.quota.kind, "unsupported");
    assert.equal(mimoJson.quota.summary, "Console only");
    assert.equal(mimoJson.quota.consoleUrl, "https://platform.xiaomimimo.com/console/plan-manage");
    assert.equal(mimoJson.quota.error, undefined);

    // 5. Missing API key returns cleanly without 500
    const noKeyRes = await fetch(`${ui.origin}/api/providers/deepseek-nokey/quota`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(noKeyRes.status, 200);
    const noKeyJson = (await noKeyRes.json()) as {
      ok: boolean;
      quota: { supported: boolean; ok: boolean; kind: string; summary: string };
    };
    assert.equal(noKeyJson.ok, true);
    assert.equal(noKeyJson.quota.supported, false);
    assert.equal(noKeyJson.quota.ok, false);
    assert.equal(noKeyJson.quota.summary, "No API key");

    assert.ok(seenUrls.includes("https://api.deepseek.com/user/balance"));
    assert.ok(seenUrls.includes("https://api.kimi.com/coding/v1/usages"));
    assert.ok(seenUrls.includes("https://api.moonshot.cn/v1/users/me/balance"));
    assert.ok(seenUrls.includes("https://api.xiaomimimo.com/v1/platform/token_plan"));
  });

  it("inherits unified cloud whitelist and disclaimer across global providers (Kimi) and L1 triage when only coderabbit has the host", async () => {
    const { env } = isolatedEnv();
    const repoDir = initTempGitRepo("https://gitlab.example.com/team/app.git");
    setProviderApiKey("kimi", "sk-kimi-unified-test", { env });

    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["gitlab.example.com"],
        },
      },
      providers: {
        kimi: {
          id: "kimi",
          name: "Kimi",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.kimi.com/coding/v1",
          models: ["kimi-k2"],
          execution_models: ["kimi-k2"],
          implementation_models: [],
          investigation_models: [],
          review_models: ["kimi-k2"],
          triage_models: ["kimi-k2"],
          mr_enabled: true,
          allowed_hosts: [],
        },
      },
      mr: {
        ...normalizeMrConfig({
          enabled: true,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "kimi",
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
        }),
      },
    };

    // resolveAvailableEngines inherits global disclaimer and unified allowed_hosts
    const engines = resolveAvailableEngines(config, { env });
    const kimiEngine = engines.find((e) => e.id === "provider:kimi");
    assert.ok(kimiEngine);
    assert.equal(kimiEngine.available, true, kimiEngine.unavailableReason);

    // assertProviderHostAllowed accepts host inherited from plugins.coderabbit.allowed_hosts and still denies unlisted hosts
    assert.doesNotThrow(() =>
      assertProviderHostAllowed({
        provider: config.providers!.kimi,
        canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/9",
        repoDir,
        config,
      }),
    );
    assert.throws(
      () =>
        assertProviderHostAllowed({
          provider: config.providers!.kimi,
          canonicalUrl: "https://unlisted.example.org/team/app/-/merge_requests/9",
          config,
        }),
      /not in provider "kimi" allowed_hosts/,
    );

    // L1 triage + Deep CR both succeed with inherited whitelist
    const codeFile: MrFileDiff = {
      path: "src/app.ts",
      oldPath: "src/app.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = 2;",
    };
    const l1Res = await runFunnelL1Triage({
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/9",
      repoDir,
      items: [{ file: codeFile, fingerprint: "fp-1" }],
      funnelConfig: config.mr!.funnel!,
      config,
      secrets: { env },
      fetchOverride: async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: [
                      {
                        path: "src/app.ts",
                        category: "real_code",
                        priority: "high",
                        reason: "业务逻辑变更",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(l1Res.error, undefined);
    assert.equal(l1Res.triages[0]?.category, "real_code");

    const { invokeReviewEngine } = await import("../src/lib/mr/engines.js");
    const l2Res = await invokeReviewEngine({
      engine: kimiEngine,
      config,
      secrets: { env },
      systemPrompt: "Review",
      userPrompt: "Diff",
      jsonSchema: { type: "object" },
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/9",
      repoDir,
      fetchOverride: async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ items: [] }) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
    });
    assert.equal(l2Res.model, "kimi-k2");
  });

  it("emits rich funnel_stage diagnostics (entries, l1Status, l1Reason) and preserves L1 diagnostics on l2_start", async () => {
    const { env } = isolatedEnv();
    setProviderApiKey("deepseek", "sk-ds-diag-test", { env });

    const baseProvider: ApiProviderConfig = {
      id: "deepseek",
      name: "DeepSeek",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat"],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: ["deepseek-chat"],
      triage_models: ["deepseek-chat"],
      disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };

    const docFile: MrFileDiff = {
      path: "README.md",
      oldPath: "README.md",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n # Title\n+Docs",
    };
    const bannerFile: MrFileDiff = {
      path: "src/banner.ts",
      oldPath: "src/banner.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-// old\n+// new",
    };
    const codeFile: MrFileDiff = {
      path: "src/main.ts",
      oldPath: "src/main.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;",
    };

    // 1. L1 enabled & completed: entries emitted on l0 & l1_done, and L1 diagnostics preserved on l2_start
    const enabledCfg: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: { deepseek: baseProvider },
      mr: {
        ...normalizeMrConfig({
          enabled: true,
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "deepseek",
            l1_model: "deepseek-chat",
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
        }),
      },
    };

    const okFetch: ReviewFetchLike = async (_url, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("Fast Diff Triage Classifier")) {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: [
                      { path: "src/banner.ts", category: "doc_only", priority: "skip", reason: "仅注释改动" },
                      { path: "src/main.ts", category: "real_code", priority: "high", reason: "逻辑修改" },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        `${JSON.stringify({ type: "file_done", path: "src/main.ts", items: [] })}\n`,
        { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
      );
    };

    const okEvents: Extract<ReviewStreamEvent, { type: "funnel_stage" }>[] = [];
    for await (const ev of streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/301",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      files: [docFile, bannerFile, codeFile],
      config: enabledCfg,
      secrets: { env },
      engineIds: ["provider:deepseek"],
      fetchOverride: okFetch,
      env,
    })) {
      if (ev.type === "funnel_stage") okEvents.push(ev);
    }

    const l0Ev = okEvents.find((e) => e.stage === "l0");
    const l1DoneEv = okEvents.find((e) => e.stage === "l1_done");
    const l2StartEv = okEvents.find((e) => e.stage === "l2_start");
    assert.ok(l0Ev?.entries?.some((e) => e.path === "README.md" && e.skipDeepCr));
    assert.equal(l1DoneEv?.l1Status, "completed");
    assert.equal(l1DoneEv?.l1ProviderName, "DeepSeek");
    assert.equal(l1DoneEv?.l1Model, "deepseek-chat");
    assert.equal(l1DoneEv?.l1InputCount, 2);
    assert.equal(l1DoneEv?.l1CachedCount, 0);
    assert.equal(l1DoneEv?.l1AnalyzedCount, 2);
    assert.equal(l1DoneEv?.entries?.length, 2);
    // l2_start MUST preserve L1 diagnostics
    assert.equal(l2StartEv?.l1Status, "completed");
    assert.equal(l2StartEv?.l1ProviderName, "DeepSeek");
    assert.equal(l2StartEv?.l1Model, "deepseek-chat");
    assert.equal(l2StartEv?.l1InputCount, 2);
    assert.equal(l2StartEv?.l1CachedCount, 0);
    assert.equal(l2StartEv?.l1AnalyzedCount, 2);

    // 2. L1 disabled -> explicit l1Status: 'disabled' & l1Reason on l2_start
    const disabledCfg: Config = {
      ...enabledCfg,
      mr: {
        ...enabledCfg.mr!,
        funnel: { ...enabledCfg.mr!.funnel!, l1_enabled: false },
      },
    };
    const disabledEvents: Extract<ReviewStreamEvent, { type: "funnel_stage" }>[] = [];
    for await (const ev of streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/302",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      files: [codeFile],
      config: disabledCfg,
      secrets: { env },
      engineIds: ["provider:deepseek"],
      fetchOverride: okFetch,
      env,
    })) {
      if (ev.type === "funnel_stage") disabledEvents.push(ev);
    }
    const disabledL0 = disabledEvents.find((e) => e.stage === "l0");
    const disabledL2 = disabledEvents.find((e) => e.stage === "l2_start");
    assert.equal(disabledL0?.l1Status, "disabled");
    assert.equal(disabledL2?.l1Status, "disabled");
    assert.ok(disabledL2?.l1Reason?.includes("disabled"));

    // 3. L1 skipped when l1_provider_id is missing AND no triage provider or local CLI qualifies
    const noProvCfg: Config = {
      ...enabledCfg,
      providers: {
        deepseek: {
          ...baseProvider,
          triage_models: [],
        },
      },
      mr: {
        ...enabledCfg.mr!,
        funnel: { ...enabledCfg.mr!.funnel!, l1_enabled: true, l1_provider_id: undefined },
      },
    };
    const skippedEvents: Extract<ReviewStreamEvent, { type: "funnel_stage" }>[] = [];
    for await (const ev of streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/303",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      files: [codeFile],
      config: noProvCfg,
      secrets: { env },
      engineIds: ["provider:deepseek"],
      fetchOverride: okFetch,
      env,
    })) {
      if (ev.type === "funnel_stage") skippedEvents.push(ev);
    }
    const skippedL0 = skippedEvents.find((e) => e.stage === "l0");
    const skippedL2 = skippedEvents.find((e) => e.stage === "l2_start");
    assert.equal(skippedL0?.l1Status, "skipped");
    assert.equal(skippedL2?.l1Status, "skipped");
    assert.ok(skippedL2?.l1Reason?.includes("No available triage provider or local CLI"));

    // 4. L1 error -> preserves l1Status: 'error', l1Reason, and message on l2_start
    const errFetch: ReviewFetchLike = async (_url, init) => {
      const bodyStr = String(init?.body ?? "");
      if (bodyStr.includes("Fast Diff Triage Classifier")) {
        return new Response("Upstream 500", { status: 500 });
      }
      return new Response(
        `${JSON.stringify({ type: "file_done", path: "src/main.ts", items: [] })}\n`,
        { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
      );
    };
    const errEvents: Extract<ReviewStreamEvent, { type: "funnel_stage" }>[] = [];
    for await (const ev of streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/304",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      files: [codeFile],
      config: enabledCfg,
      secrets: { env },
      engineIds: ["provider:deepseek"],
      fetchOverride: errFetch,
      env,
    })) {
      if (ev.type === "funnel_stage") errEvents.push(ev);
    }
    const errL1Done = errEvents.find((e) => e.stage === "l1_done");
    const errL2Start = errEvents.find((e) => e.stage === "l2_start");
    assert.equal(errL1Done?.l1Status, "error");
    assert.ok(errL1Done?.l1Reason);
    assert.equal(errL2Start?.l1Status, "error");
    assert.equal(errL2Start?.l1Reason, errL1Done?.l1Reason);
    assert.equal(errL2Start?.message, errL1Done?.message);
  });

  it("auto-selects a valid triage provider or local/builtin CLI when l1_provider_id is empty and populates l1Status on l0", async () => {
    const { env } = isolatedEnv();
    setProviderApiKey("validtriage", "sk-valid-triage", { env });

    const noTriageProvider: ApiProviderConfig = {
      id: "notriage",
      name: "No Triage Provider",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat"],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: ["deepseek-chat"],
      triage_models: [],
      disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };
    setProviderApiKey("notriage", "sk-notriage", { env });

    const hostRestrictedProvider: ApiProviderConfig = {
      ...noTriageProvider,
      id: "blocked",
      name: "Host Restricted Provider",
      triage_models: ["deepseek-chat"],
      allowed_hosts: ["gitlab.example.com"],
    };
    setProviderApiKey("blocked", "sk-blocked", { env });

    const validProvider: ApiProviderConfig = {
      id: "validtriage",
      name: "Valid Triage",
      preset: "deepseek",
      protocol: "openai-compatible",
      base_url: "https://api.deepseek.com/v1",
      models: ["deepseek-chat"],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: ["deepseek-chat"],
      triage_models: ["deepseek-chat-fast"],
      disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };

    const autoCfg: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: {
        notriage: noTriageProvider,
        validtriage: validProvider,
      },
      mr: {
        ...normalizeMrConfig({
          enabled: true,
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
        }),
      },
    };

    // Priority (i): skips provider without triage_models and picks validtriage
    const pickedProvider = resolveL1TriageEngine({
      canonicalUrl: "https://github.com/org/repo/pull/401",
      funnelConfig: autoCfg.mr!.funnel!,
      config: autoCfg,
      secrets: { env },
    });
    assert.ok(pickedProvider.engine);
    assert.equal(pickedProvider.providerId, "validtriage");
    assert.equal(pickedProvider.providerName, "Valid Triage");
    assert.equal(pickedProvider.model, "deepseek-chat-fast");

    // Priority (ii): skips host-disallowed provider non-throwingly and falls back to local-cli
    const localCliCfg: Config = {
      ...autoCfg,
      providers: { blocked: hostRestrictedProvider },
      mr: {
        ...autoCfg.mr!,
        engines: [
          {
            id: "gemini-api",
            name: "Gemini API",
            kind: "local-cli",
            cliPreset: "gemini-api",
            enabled: true,
            model: "gemini-2.5-flash",
          },
        ],
      },
    };
    const pickedLocalCli = resolveL1TriageEngine({
      canonicalUrl: "https://github.com/org/repo/pull/401",
      funnelConfig: localCliCfg.mr!.funnel!,
      config: localCliCfg,
      secrets: { env },
    });
    assert.ok(pickedLocalCli.engine);
    assert.equal(pickedLocalCli.providerId, "gemini-api");

    // Priority (iii): falls back to builtin-cli when no global provider or local-cli qualifies
    const builtinCliCfg: Config = {
      ...autoCfg,
      providers: { blocked: hostRestrictedProvider },
      cli: {
        agy: {
          enabled: true,
          review_models: ["gemini-2.5-flash"],
        },
      },
    };
    const pickedBuiltin = resolveL1TriageEngine({
      canonicalUrl: "https://github.com/org/repo/pull/401",
      funnelConfig: builtinCliCfg.mr!.funnel!,
      config: builtinCliCfg,
      secrets: { env },
    });
    assert.ok(pickedBuiltin.engine);
    assert.equal(pickedBuiltin.providerId, "agy");

    // End-to-end streamReviewMr with empty l1_provider_id runs L1 & emits l1Status on l0
    const codeFile: MrFileDiff = {
      path: "src/main.ts",
      oldPath: "src/main.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;",
    };
    const bannerFile: MrFileDiff = {
      path: "src/banner.ts",
      oldPath: "src/banner.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-// old\n+// new",
    };

    let l1Triggered = false;
    const autoEvents: Extract<ReviewStreamEvent, { type: "funnel_stage" }>[] = [];
    for await (const ev of streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/402",
      baseSha: "1".repeat(40),
      headSha: "2".repeat(40),
      files: [bannerFile, codeFile],
      config: autoCfg,
      secrets: { env },
      engineIds: ["provider:validtriage"],
      fetchOverride: async (_url, init) => {
        const bodyStr = String(init?.body ?? "");
        if (bodyStr.includes("Fast Diff Triage Classifier")) {
          l1Triggered = true;
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      files: [
                        { path: "src/banner.ts", category: "doc_only", priority: "skip", reason: "注释修改" },
                        { path: "src/main.ts", category: "real_code", priority: "high", reason: "逻辑修改" },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          `${JSON.stringify({ type: "file_done", path: "src/main.ts", items: [] })}\n`,
          { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
        );
      },
      env,
    })) {
      if (ev.type === "funnel_stage") autoEvents.push(ev);
    }

    assert.equal(l1Triggered, true);
    const l0Ev = autoEvents.find((e) => e.stage === "l0");
    assert.equal(l0Ev?.l1Status, "running");
    assert.equal(l0Ev?.l1ProviderName, "Valid Triage");
    assert.equal(l0Ev?.l1Model, "deepseek-chat-fast");
    const l1DoneEv = autoEvents.find((e) => e.stage === "l1_done");
    assert.equal(l1DoneEv?.l1Status, "completed");
    assert.equal(l1DoneEv?.l1Filtered, 1);
  });
});

describe("OpenAI-compatible HTTP 400 temperature fallback & L1 error deduplication", () => {
  function makeKimiLikeProvider(id = "kimi", model = "k3.1-pro-highspeed"): ApiProviderConfig {
    return {
      id,
      name: `Provider ${id}`,
      preset: "kimi",
      protocol: "openai-compatible",
      base_url: "https://api.moonshot.cn/v1",
      models: [model],
      execution_models: [],
      implementation_models: [],
      investigation_models: [],
      review_models: [model],
      triage_models: [model],
      disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
      mr_enabled: true,
      allowed_hosts: ["github.com"],
    };
  }

  function makeDiffItems(
    canonicalUrl: string,
    count: number,
  ): Array<{ file: MrFileDiff; fingerprint: string }> {
    return Array.from({ length: count }, (_, idx) => {
      const filePath = `src/mod-${idx}.ts`;
      const file: MrFileDiff = {
        path: filePath,
        oldPath: filePath,
        status: "M",
        plus: 1,
        minus: 0,
        patch: `@@ -1,1 +1,2 @@\n export const v${idx} = 1;\n+export const w${idx} = 2;`,
      };
      return { file, fingerprint: computeFileFingerprint(canonicalUrl, file) };
    });
  }

  it("(a) retries HTTP 400 'only 1 is allowed' with temperature=1 and caches (baseUrl, model) across L1 batches and L2 streaming", async () => {
    clearOpenAiTemperatureCompatCache();
    const { env } = isolatedEnv();
    const provider = makeKimiLikeProvider("kimi", "k3.1-pro-highspeed");
    setProviderApiKey("kimi", "sk-kimi-temp-test", { env });
    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: { kimi: provider },
    };

    // 16 files -> 2 L1 batches (MAX_L1_FILES_PER_BATCH = 15)
    const canonicalUrl = "https://github.com/org/repo/pull/901";
    const items = makeDiffItems(canonicalUrl, 16);
    const seenTemperatures: Array<unknown> = [];
    let batch2Hit400 = false;

    const l1Res = await runFunnelL1Triage({
      canonicalUrl: "https://github.com/org/repo/pull/901",
      items,
      funnelConfig: {
        l0_enabled: true,
        l1_enabled: true,
        l1_provider_id: "kimi",
        filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
      },
      config,
      secrets: { env },
      fetchOverride: async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
          temperature?: unknown;
          messages?: Array<{ content?: string }>;
        };
        seenTemperatures.push(parsedBody.temperature);

        if (parsedBody.temperature !== 1) {
          if (seenTemperatures.length > 2) {
            batch2Hit400 = true;
          }
          return new Response(
            JSON.stringify({
              error: {
                message: "invalid temperature: only 1 is allowed for this model",
                type: "invalid_request_error",
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }

        const userMsg = JSON.parse(parsedBody.messages?.[1]?.content ?? "{}") as {
          files?: Array<{ path: string }>;
        };
        const filesPayload = (userMsg.files ?? []).map((f) => ({
          path: f.path,
          category: "real_code",
          priority: "medium",
          reason: "Business logic change",
        }));
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ files: filesPayload }) } }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    assert.equal(l1Res.error, undefined);
    assert.equal(l1Res.analyzedCount, 16);
    assert.equal(batch2Hit400, false);
    // Batch 1: 0.1 -> 400, retry 1 -> 200; Batch 2: directly 1 -> 200
    assert.deepEqual(seenTemperatures, [0.1, 1, 1]);

    // Subsequent L2 streaming call for same (baseUrl, model) immediately uses cached temperature=1
    let l2Temp: unknown;
    const streamedChunks: string[] = [];
    const l2Res = await invokeReviewEngine({
      engine: {
        id: "provider:kimi",
        providerId: "kimi",
        name: "Provider kimi",
        kind: "api-key",
        enabled: true,
        protocol: "openai-compatible",
        preset: "kimi",
        baseUrl: provider.base_url,
        model: "k3.1-pro-highspeed",
      },
      config,
      secrets: { env },
      canonicalUrl: "https://github.com/org/repo/pull/901",
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: {},
      outputMode: "ndjson",
      onTextChunk: (chunk) => streamedChunks.push(chunk),
      fetchOverride: async (_url, init) => {
        const parsedBody = JSON.parse(String(init?.body ?? "{}")) as {
          temperature?: unknown;
          stream?: boolean;
        };
        l2Temp = parsedBody.temperature;
        assert.equal(parsedBody.stream, true);
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: '{"type":"done"}\n' } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });

    assert.equal(l2Temp, 1);
    assert.equal(streamedChunks.join(""), '{"type":"done"}\n');
    assert.equal(l2Res.rawText, '{"type":"done"}\n');
  });

  it("(b) omits temperature on generic HTTP 400 temperature error (streaming & non-streaming) and caches omission; does not retry non-temperature 400", async () => {
    clearOpenAiTemperatureCompatCache();
    const { env } = isolatedEnv();
    const provider = makeKimiLikeProvider("compat", "reasoning-model-x");
    provider.base_url = "https://api.example-compat.test/v1";
    setProviderApiKey("compat", "sk-compat-test", { env });
    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: { compat: provider },
    };

    const recordedBodies: Array<Record<string, unknown>> = [];
    const chunks: string[] = [];
    const res1 = await invokeReviewEngine({
      engine: {
        id: "provider:compat",
        providerId: "compat",
        name: "Provider compat",
        kind: "api-key",
        enabled: true,
        protocol: "openai-compatible",
        preset: "custom",
        baseUrl: provider.base_url,
        model: "reasoning-model-x",
      },
      config,
      secrets: { env },
      canonicalUrl: "https://github.com/org/repo/pull/902",
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: {},
      outputMode: "ndjson",
      onTextChunk: (c) => chunks.push(c),
      fetchOverride: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recordedBodies.push(body);
        if ("temperature" in body) {
          return new Response(
            JSON.stringify({ error: { message: "unsupported parameter: temperature" } }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok-stream" } }] })}\n\ndata: [DONE]\n\n`,
          { status: 200, headers: { "Content-Type": "text/event-stream" } },
        );
      },
    });

    assert.equal(recordedBodies.length, 2);
    assert.equal(recordedBodies[0].temperature, 0.1);
    assert.equal("temperature" in recordedBodies[1], false);
    assert.equal(chunks.join(""), "ok-stream");
    assert.equal(res1.rawText, "ok-stream");

    // Second call for same (baseUrl, model) omits temperature upfront without 400
    await invokeReviewEngine({
      engine: {
        id: "provider:compat",
        providerId: "compat",
        name: "Provider compat",
        kind: "api-key",
        enabled: true,
        protocol: "openai-compatible",
        preset: "custom",
        baseUrl: provider.base_url,
        model: "reasoning-model-x",
      },
      config,
      secrets: { env },
      canonicalUrl: "https://github.com/org/repo/pull/902",
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: {},
      outputMode: "json",
      fetchOverride: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        recordedBodies.push(body);
        return new Response(
          JSON.stringify({ choices: [{ message: { content: '{"ok":true}' } }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    assert.equal(recordedBodies.length, 3);
    assert.equal("temperature" in recordedBodies[2], false);

    // Non-temperature HTTP 400 must NOT retry and must NOT cache
    let nonTempCalls = 0;
    await assert.rejects(
      () =>
        invokeReviewEngine({
          engine: {
            id: "provider:compat",
            providerId: "compat",
            name: "Provider compat",
            kind: "api-key",
            enabled: true,
            protocol: "openai-compatible",
            preset: "custom",
            baseUrl: provider.base_url,
            model: "other-model-y",
          },
          config,
          secrets: { env },
          canonicalUrl: "https://github.com/org/repo/pull/902",
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: {},
          outputMode: "json",
          fetchOverride: async () => {
            nonTempCalls += 1;
            return new Response(
              JSON.stringify({ error: { message: "context_length_exceeded" } }),
              { status: 400, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      /HTTP 400.*context_length_exceeded/,
    );
    assert.equal(nonTempCalls, 1);
  });

  it("(c) deduplicates repeated per-batch errors in runFunnelL1Triage with (×N)", async () => {
    clearOpenAiTemperatureCompatCache();
    const { env } = isolatedEnv();
    const provider = makeKimiLikeProvider("kimi", "moonshot-v1-auto");
    setProviderApiKey("kimi", "sk-kimi-err-dedup", { env });
    const config: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: { kimi: provider },
    };

    // 32 files -> 3 L1 batches (15 + 15 + 2)
    const items = makeDiffItems("https://github.com/org/repo/pull/903", 32);
    let callIdx = 0;
    const res = await runFunnelL1Triage({
      canonicalUrl: "https://github.com/org/repo/pull/903",
      items,
      funnelConfig: {
        l0_enabled: true,
        l1_enabled: true,
        l1_provider_id: "kimi",
        filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
      },
      config,
      secrets: { env },
      fetchOverride: async () => {
        callIdx += 1;
        if (callIdx === 2) {
          return new Response("not implemented", { status: 501 });
        }
        return new Response("upstream down", { status: 500 });
      },
    });

    assert.equal(callIdx, 3);
    assert.equal(
      res.error,
      'Engine "provider:kimi" (openai-compatible) HTTP 500: upstream down (×2); Engine "provider:kimi" (openai-compatible) HTTP 501: not implemented',
    );
  });
});

describe("MR Funnel custom_prompt config, prompt injection, and cache invalidation", () => {
  it("round-trips mr.funnel.custom_prompt in TOML and /api/mr/config while preserving byte-identical TOML when unset", async () => {
    const { cwd, env } = isolatedEnv();

    // Unset custom_prompt remains omitted and preserves byte-identical TOML
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        mr: normalizeMrConfig({
          enabled: true,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "generated_or_noise"],
            custom_prompt: "   \n  ",
          },
        }),
      },
      { env },
    );
    const beforeRaw = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.equal(beforeRaw.includes("custom_prompt"), false);
    const loadedEmpty = loadConfig(cwd, { env });
    assert.equal("custom_prompt" in (loadedEmpty.mr?.funnel ?? {}), false);
    saveConfig(cwd, loadedEmpty, { env });
    assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8"), beforeRaw);

    // Non-empty custom_prompt (multiline) round-trips in TOML cleanly
    const customRule = "Exclude **/testdata/**\nExclude **/mocks/**";
    saveConfig(
      cwd,
      {
        ...loadedEmpty,
        mr: normalizeMrConfig({
          ...loadedEmpty.mr,
          funnel: {
            ...loadedEmpty.mr!.funnel!,
            custom_prompt: `  ${customRule}  `,
          },
        }),
      },
      { env },
    );
    const loadedWithPrompt = loadConfig(cwd, { env });
    assert.equal(loadedWithPrompt.mr?.funnel?.custom_prompt, customRule);

    assert.throws(
      () =>
        normalizeMrConfig({
          funnel: { custom_prompt: 42 },
        }),
      /mr\.funnel\.custom_prompt must be a string/,
    );

    // PUT / GET /api/mr/config round-trip, partial preserve, clear, and 400 validation
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    const getInitial = await fetch(`${ui.origin}/api/mr/config`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(getInitial.status, 200);
    const initialBody = (await getInitial.json()) as {
      config: { funnel?: { custom_prompt?: string } };
    };
    assert.equal(initialBody.config.funnel?.custom_prompt, customRule);

    const nextRule = "Exclude **/generated/** and *.pb.go";
    const putUpdate = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "generated_or_noise"],
            custom_prompt: `  ${nextRule}  `,
          },
        },
      }),
    });
    assert.equal(putUpdate.status, 200);
    const updatedBody = (await putUpdate.json()) as {
      config: { funnel?: { custom_prompt?: string } };
    };
    assert.equal(updatedBody.config.funnel?.custom_prompt, nextRule);

    // Partial PUT /api/mr/config without funnel preserves funnel.custom_prompt
    const putPartial = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: { diff_font_size: 15 },
      }),
    });
    assert.equal(putPartial.status, 200);
    const partialBody = (await putPartial.json()) as {
      config: { diff_font_size?: number; funnel?: { custom_prompt?: string } };
    };
    assert.equal(partialBody.config.diff_font_size, 15);
    assert.equal(partialBody.config.funnel?.custom_prompt, nextRule);

    // Clearing with empty string removes funnel.custom_prompt
    const putClear = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "generated_or_noise"],
            custom_prompt: "",
          },
        },
      }),
    });
    assert.equal(putClear.status, 200);
    const clearedBody = (await putClear.json()) as {
      config: { funnel?: { custom_prompt?: string } };
    };
    assert.equal("custom_prompt" in (clearedBody.config.funnel ?? {}), false);
    assert.equal("custom_prompt" in (loadConfig(cwd, { env }).mr?.funnel ?? {}), false);

    // Invalid non-string funnel.custom_prompt returns 400
    const putInvalid = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            custom_prompt: 123,
          },
        },
      }),
    });
    assert.equal(putInvalid.status, 400);
  });

  it("injects custom_prompt into L1 system prompt and invalidates SQLite cache by prompt hash", async () => {
    clearOpenAiTemperatureCompatCache();
    const { env } = isolatedEnv();
    const url = "https://github.com/org/repo/pull/950";
    const store = await openMrStore({ env });
    try {
      const provider: ApiProviderConfig = {
        id: "mimo",
        name: "Xiaomi MiMo",
        preset: "mimo",
        protocol: "openai-compatible",
        base_url: "https://api.xiaomimimo.com/v1",
        models: ["mimo-v2-flash"],
        execution_models: [],
        implementation_models: [],
        investigation_models: [],
        review_models: [],
        triage_models: ["mimo-v2-flash"],
        disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
        mr_enabled: true,
        allowed_hosts: ["github.com"],
      };
      setProviderApiKey("mimo", "sk-mimo-custom-prompt", { env });
      const config: Config = {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        providers: { mimo: provider },
      };

      const targetFile: MrFileDiff = {
        path: "src/testdata/fixture_helper.ts",
        oldPath: "src/testdata/fixture_helper.ts",
        status: "M",
        plus: 3,
        minus: 0,
        patch: "@@ -1,1 +1,4 @@\n export const a = 1;\n+export const b = 2;",
      };
      const targetFp = computeFileFingerprint(url, targetFile);

      // Baseline prompt version, schema & system prompt remain unchanged when custom_prompt is unset/empty
      assert.equal(resolveL1PromptVersion(undefined), L1_TRIAGE_PROMPT_VERSION);
      assert.equal(resolveL1PromptVersion("   \n "), L1_TRIAGE_PROMPT_VERSION);
      assert.equal(
        buildL1TriageSystemPrompt({
          l0_enabled: true,
          l1_enabled: true,
          filter_categories: ["doc_only", "generated_or_noise"],
        }),
        L1_TRIAGE_SYSTEM_PROMPT,
      );
      const baseSchemaEnum = (
        buildL1TriageSchema(false) as {
          properties: { files: { items: { properties: { category: { enum: string[] } } } } };
        }
      ).properties.files.items.properties.category.enum;
      assert.equal(baseSchemaEnum.includes("custom_exclusion"), false);
      const customSchemaEnum = (
        buildL1TriageSchema(true) as {
          properties: { files: { items: { properties: { category: { enum: string[] } } } } };
        }
      ).properties.files.items.properties.category.enum;
      assert.equal(customSchemaEnum.includes("custom_exclusion"), true);

      // Legacy unversioned cache entry (prompt_version = NULL) stays warm when custom_prompt is unset
      store.saveFileTriages(url, [
        {
          canonicalUrl: url,
          path: targetFile.path,
          fingerprint: targetFp,
          layer: "l1",
          category: "real_code",
          priority: "medium",
          skipDeepCr: false,
          reason: "Legacy cached real_code",
          providerId: "mimo",
          model: "mimo-v2-flash",
          updatedAt: Date.now(),
        },
      ]);

      const capturedSystemPrompts: string[] = [];
      let fetchCalls = 0;
      const runWithPrompt = async (
        customPrompt?: string,
        filterCategories: Array<"doc_only" | "rename_or_move" | "generated_or_noise"> = [
          "doc_only",
          "generated_or_noise",
        ],
        options?: { forceCustomExclusionWithoutPrompt?: boolean },
      ) =>
        runFunnelL1Triage({
          canonicalUrl: url,
          items: [{ file: targetFile, fingerprint: targetFp }],
          funnelConfig: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "mimo",
            filter_categories: filterCategories,
            ...(customPrompt !== undefined ? { custom_prompt: customPrompt } : {}),
          },
          config,
          secrets: { env },
          store,
          fetchOverride: async (_reqUrl, init) => {
            fetchCalls += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              messages?: Array<{ role?: string; content?: string }>;
            };
            const sysMsg = body.messages?.find((m) => m.role === "system")?.content ?? "";
            capturedSystemPrompts.push(sysMsg);
            const activePrompt = customPrompt?.trim();
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        files: [
                          activePrompt
                            ? {
                                path: targetFile.path,
                                category: "custom_exclusion",
                                priority: "skip",
                                reason: `Matched custom exclusion rule: ${activePrompt}`,
                              }
                            : options?.forceCustomExclusionWithoutPrompt
                              ? {
                                  path: targetFile.path,
                                  category: "custom_exclusion",
                                  priority: "skip",
                                  reason: "Unexpected custom_exclusion without active prompt",
                                }
                              : {
                                  path: targetFile.path,
                                  category: "real_code",
                                  priority: "medium",
                                  reason: "Standard real_code without custom rule",
                                },
                        ],
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        });

      // 1) Empty custom_prompt hits legacy warm cache (0 LLM calls)
      const warmRes = await runWithPrompt(undefined);
      assert.equal(fetchCalls, 0);
      assert.equal(warmRes.cachedCount, 1);
      assert.equal(warmRes.triages[0].skipDeepCr, false);

      // 2) Setting custom_prompt Rule A misses legacy cache, injects section, uses l1-v2-cp-* & custom_exclusion
      const ruleA = "Exclude anything under src/testdata/**";
      const hashA = resolveL1PromptVersion(ruleA);
      assert.ok(hashA.startsWith("l1-v2-cp-"));
      assert.notEqual(hashA, L1_TRIAGE_PROMPT_VERSION);
      assert.equal(resolveL1PromptVersion(`  ${ruleA}  `), hashA);

      const resA1 = await runWithPrompt(ruleA);
      assert.equal(fetchCalls, 1);
      assert.equal(resA1.analyzedCount, 1);
      assert.equal(resA1.triages[0].skipDeepCr, true);
      assert.equal(resA1.triages[0].category, "custom_exclusion");
      assert.equal(resA1.triages[0].priority, "skip");
      assert.equal(resA1.triages[0].promptVersion, hashA);
      assert.equal(resA1.triages[0].fingerprint, targetFp);
      assert.ok(capturedSystemPrompts[0].includes("## User Custom Exclusion Rules"));
      assert.ok(capturedSystemPrompts[0].includes(ruleA));
      assert.ok(capturedSystemPrompts[0].includes("custom_exclusion"));
      assert.ok(capturedSystemPrompts[0].includes("skip_deep_cr: true"));

      // Entry retains pure file fingerprint so retainTriagesByFingerprint does not drop it
      assert.equal(
        store.retainTriagesByFingerprint(url, [{ path: targetFile.path, fingerprint: targetFp }]).length,
        1,
      );

      // 3) Re-running with equivalent trimmed Rule A hits SQLite cache & preserves custom_exclusion + skipDeepCr
      const resA2 = await runWithPrompt(`  ${ruleA}\n`);
      assert.equal(fetchCalls, 1);
      assert.equal(resA2.cachedCount, 1);
      assert.equal(resA2.triages[0].category, "custom_exclusion");
      assert.equal(resA2.triages[0].skipDeepCr, true);

      // 4) Changing custom_prompt to Rule B with empty filter_categories still skips custom_exclusion matches
      const ruleB = "Exclude fixture helpers regardless of standard filter checkboxes";
      const hashB = resolveL1PromptVersion(ruleB);
      assert.notEqual(hashB, hashA);
      assert.ok(hashB.startsWith("l1-v2-cp-"));

      const resB = await runWithPrompt(ruleB, []);
      assert.equal(fetchCalls, 2);
      assert.equal(resB.analyzedCount, 1);
      assert.equal(resB.triages[0].category, "custom_exclusion");
      assert.equal(resB.triages[0].skipDeepCr, true);
      assert.equal(resB.triages[0].promptVersion, hashB);
      assert.ok(capturedSystemPrompts[1].includes("## User Custom Exclusion Rules"));
      assert.ok(capturedSystemPrompts[1].includes(ruleB));
      assert.ok(capturedSystemPrompts[1].includes("custom_exclusion"));

      // 5) Clearing custom_prompt back to empty invalidates Rule B cache, restores baseline prompt, and fails open if custom_exclusion is emitted without a prompt
      const resCleared = await runWithPrompt("", ["doc_only", "generated_or_noise"], {
        forceCustomExclusionWithoutPrompt: true,
      });
      assert.equal(fetchCalls, 3);
      assert.equal(resCleared.analyzedCount, 1);
      assert.equal(resCleared.triages[0].skipDeepCr, false);
      assert.equal(resCleared.triages[0].promptVersion, L1_TRIAGE_PROMPT_VERSION);
      assert.equal(capturedSystemPrompts[2], L1_TRIAGE_SYSTEM_PROMPT);
    } finally {
      store.close();
    }
  });

  it("supports ProviderConfig.enabled toggle in TOML, /api/providers, and skips disabled providers across L1/L2/synthesis", async () => {
    const { home, cwd, env } = isolatedEnv();

    // 1. TOML round-trip: omit enabled when true/undefined, emit enabled = false when disabled
    const baseCfg: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: { alpha: { enabled: true } },
      providers: {
        kimi: {
          id: "kimi",
          name: "Kimi",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.moonshot.cn/v1",
          models: ["kimi-k2"],
          execution_models: [],
          implementation_models: [],
          investigation_models: [],
          review_models: ["kimi-k2"],
          triage_models: ["kimi-k2"],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          mr_enabled: true,
          allowed_hosts: ["github.com"],
        },
        deepseek: {
          id: "deepseek",
          name: "DeepSeek",
          preset: "deepseek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          enabled: true,
          models: ["deepseek-chat"],
          execution_models: [],
          implementation_models: [],
          investigation_models: [],
          review_models: ["deepseek-chat"],
          triage_models: ["deepseek-chat"],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          mr_enabled: true,
          allowed_hosts: ["github.com"],
        },
      },
    };
    saveConfig(cwd, baseCfg, { env });
    const rawEnabledToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.equal(rawEnabledToml.includes("enabled = false"), false);
    assert.equal(rawEnabledToml.includes("[providers.kimi]\nid = \"kimi\"\nname = \"Kimi\"\npreset = \"kimi\"\nprotocol = \"openai-compatible\"\nbase_url = \"https://api.moonshot.cn/v1\"\nmodels"), true);

    const disabledCfg: Config = {
      ...baseCfg,
      providers: {
        ...baseCfg.providers!,
        kimi: {
          ...baseCfg.providers!.kimi,
          enabled: false,
        },
      },
    };
    saveConfig(cwd, disabledCfg, { env });
    const rawDisabledToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.ok(rawDisabledToml.includes("enabled = false"));
    const reloaded = loadConfig(cwd, { env });
    assert.equal(reloaded.providers?.kimi.enabled, false);
    assert.equal(reloaded.providers?.deepseek.enabled, undefined);

    // 2. /api/providers GET summary & PUT toggle without re-sending API key
    setProviderApiKey("kimi", "sk-kimi-secret-1234", { env });
    setProviderApiKey("deepseek", "sk-ds-secret-5678", { env });

    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    const getRes = await fetch(`${ui.origin}/api/providers`, {
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(getRes.status, 200);
    const getJson = (await getRes.json()) as {
      ok: boolean;
      providers: Array<{ id: string; enabled: boolean; hasApiKey: boolean }>;
    };
    const kimiSummary0 = getJson.providers.find((p) => p.id === "kimi");
    const dsSummary0 = getJson.providers.find((p) => p.id === "deepseek");
    assert.equal(kimiSummary0?.enabled, false);
    assert.equal(kimiSummary0?.hasApiKey, true);
    assert.equal(dsSummary0?.enabled, true);
    assert.equal(dsSummary0?.hasApiKey, true);

    // Invalid enabled type returns 400
    const badToggleRes = await fetch(`${ui.origin}/api/providers/kimi`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ enabled: "no" }),
    });
    assert.equal(badToggleRes.status, 400);

    // Quick toggle enabled=true without apiKey preserves secret and omits enabled from TOML
    const enableRes = await fetch(`${ui.origin}/api/providers/kimi`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(enableRes.status, 200);
    const enableJson = (await enableRes.json()) as {
      ok: boolean;
      provider: { id: string; enabled: boolean; hasApiKey: boolean; apiKeyHint: string };
    };
    assert.equal(enableJson.provider.enabled, true);
    assert.equal(enableJson.provider.hasApiKey, true);
    assert.equal(getProviderApiKey("kimi", { env }), "sk-kimi-secret-1234");
    assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8").includes("enabled = false"), false);

    // Quick toggle enabled=false without apiKey persists enabled=false and preserves secret
    const disableRes = await fetch(`${ui.origin}/api/providers/kimi`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(disableRes.status, 200);
    const disableJson = (await disableRes.json()) as {
      ok: boolean;
      provider: { id: string; enabled: boolean; hasApiKey: boolean };
    };
    assert.equal(disableJson.provider.enabled, false);
    assert.equal(disableJson.provider.hasApiKey, true);
    assert.equal(getProviderApiKey("kimi", { env }), "sk-kimi-secret-1234");

    // 3. Deep CR engine discovery marks disabled provider as disabled & unavailable
    const resolvedEngines = resolveAvailableEngines(disabledCfg, { env });
    const kimiEngine = resolvedEngines.find((e) => e.id === "provider:kimi");
    const dsEngine = resolvedEngines.find((e) => e.id === "provider:deepseek");
    assert.equal(kimiEngine?.enabled, false);
    assert.equal(kimiEngine?.available, false);
    assert.match(kimiEngine?.unavailableReason ?? "", /disabled/i);
    assert.equal(dsEngine?.enabled, true);
    assert.equal(dsEngine?.available, true);

    // Direct invokeReviewEngine fails closed for disabled global provider
    await assert.rejects(
      () =>
        invokeReviewEngine({
          engine: kimiEngine!,
          config: disabledCfg,
          secrets: { env },
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: { type: "object" },
          canonicalUrl: "https://github.com/org/repo/pull/901",
        }),
      /disabled/i,
    );

    // 4. L1 triage: auto-select skips disabled kimi and selects deepseek; explicit l1_provider_id='kimi' skips cleanly
    const autoL1 = resolveL1TriageEngine({
      canonicalUrl: "https://github.com/org/repo/pull/901",
      funnelConfig: {
        l0_enabled: true,
        l1_enabled: true,
        filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
      },
      config: disabledCfg,
      secrets: { env },
    });
    assert.ok(autoL1.engine);
    assert.equal(autoL1.providerId, "deepseek");

    const explicitDisabledL1 = resolveL1TriageEngine({
      canonicalUrl: "https://github.com/org/repo/pull/901",
      funnelConfig: {
        l0_enabled: true,
        l1_enabled: true,
        l1_provider_id: "kimi",
        filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
      },
      config: disabledCfg,
      secrets: { env },
    });
    assert.equal(explicitDisabledL1.engine, null);
    assert.equal(explicitDisabledL1.disabled, true);
    assert.match(explicitDisabledL1.error ?? "", /disabled/i);

    const sampleFile: MrFileDiff = {
      path: "src/app.ts",
      oldPath: "src/app.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
    };
    const l1RunRes = await runFunnelL1Triage({
      canonicalUrl: "https://github.com/org/repo/pull/901",
      items: [{ file: sampleFile, fingerprint: "fp-disabled-l1" }],
      funnelConfig: {
        l0_enabled: true,
        l1_enabled: true,
        l1_provider_id: "kimi",
        filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
      },
      config: disabledCfg,
      secrets: { env },
    });
    assert.equal(l1RunRes.disabled, true);
    assert.equal(l1RunRes.error, undefined);
    assert.equal(l1RunRes.analyzedCount, 0);
    assert.equal(l1RunRes.triages.length, 1);
    assert.equal(l1RunRes.triages[0].skipDeepCr, false);

    // 5. End-to-end streamReviewMr skips disabled kimi in L1, L2 (cross_review & load_balance), and synthesis
    const requestedUrls: string[] = [];
    const mrFetchOverride: ReviewFetchLike = async (url, init) => {
      requestedUrls.push(url);
      if (url.startsWith("https://api.moonshot.cn/")) {
        throw new Error(`Disabled provider kimi should never be called (${url})`);
      }
      const bodyStr = String(init?.body ?? "");
      const parsedBody = JSON.parse(bodyStr || "{}") as { stream?: boolean };
      if (parsedBody.stream) {
        const sse = [
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: `${JSON.stringify({
                    type: "finding",
                    path: "src/app.ts",
                    hunk: 1,
                    side: "new",
                    newLine: 1,
                    risk: "low",
                    reason: "DeepSeek checked change",
                    suggestion: "Looks fine",
                  })}\n`,
                },
              },
            ],
          })}`,
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: `${JSON.stringify({
                    type: "file_reviewed",
                    path: "src/app.ts",
                    risk: "low",
                    summary: "Checked by DeepSeek",
                  })}\n`,
                },
              },
            ],
          })}`,
          "data: [DONE]\n",
        ].join("\n\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [{ hunk: 1, risk: "low", reason: "DeepSeek file ok", suggestion: "None" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const crossCfg: Config = {
      ...disabledCfg,
      mr: {
        ...normalizeMrConfig({
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "provider:kimi",
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "kimi",
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
        }),
      },
    };
    const crossEvents: ReviewStreamEvent[] = [];
    const crossIter = streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/902",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      files: [sampleFile],
      config: crossCfg,
      secrets: { env },
      engineIds: ["provider:kimi", "provider:deepseek"],
      fetchOverride: mrFetchOverride,
      onEvent: (ev) => {
        crossEvents.push(ev);
      },
    });
    let crossNext = await crossIter.next();
    while (!crossNext.done) {
      crossNext = await crossIter.next();
    }
    const crossOut = crossNext.value;

    assert.equal(requestedUrls.some((u) => u.includes("moonshot.cn")), false);
    assert.equal(requestedUrls.some((u) => u.includes("deepseek.com")), true);
    assert.ok(crossOut.engines["provider:deepseek"]?.length === 1);
    assert.equal(crossOut.engines["provider:kimi"], undefined);
    assert.deepEqual(crossOut.syntheses, []);
    assert.equal(crossEvents.some((e) => e.type === "engine_error"), false);
    assert.equal(crossEvents.some((e) => e.type === "synthesis_error"), false);
    const l2StartEv = crossEvents.find(
      (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> =>
        e.type === "funnel_stage" && e.stage === "l2_start",
    );
    assert.equal(l2StartEv?.l1Status, "skipped");
    assert.match(l2StartEv?.l1Reason ?? "", /disabled/i);

    // Load-balance mode also skips disabled kimi and uses deepseek without erroring
    requestedUrls.length = 0;
    const lbCfg: Config = {
      ...crossCfg,
      mr: {
        ...crossCfg.mr!,
        mode: "load_balance",
      },
    };
    const lbEvents: ReviewStreamEvent[] = [];
    const lbIter = streamReviewMr({
      canonicalUrl: "https://github.com/org/repo/pull/903",
      baseSha: "c".repeat(40),
      headSha: "d".repeat(40),
      files: [sampleFile],
      config: lbCfg,
      secrets: { env },
      roundRobinOffset: 0,
      fetchOverride: mrFetchOverride,
      onEvent: (ev) => {
        lbEvents.push(ev);
      },
    });
    let lbNext = await lbIter.next();
    while (!lbNext.done) {
      lbNext = await lbIter.next();
    }
    const lbOut = lbNext.value;
    assert.equal(requestedUrls.some((u) => u.includes("moonshot.cn")), false);
    assert.ok(lbOut.engines["provider:deepseek"]?.length === 1);
    assert.equal(lbEvents.some((e) => e.type === "engine_error"), false);

    // Single-file review also skips disabled kimi engine & disabled kimi synthesizer cleanly
    requestedUrls.length = 0;
    const sfEvents: ReviewStreamEvent[] = [];
    const sfIter = streamReviewMrFile({
      canonicalUrl: "https://github.com/org/repo/pull/904",
      baseSha: "e".repeat(40),
      headSha: "f".repeat(40),
      file: sampleFile,
      fingerprint: "fp-sf-disabled",
      config: crossCfg,
      secrets: { env },
      engineIds: ["provider:kimi", "provider:deepseek"],
      fetchOverride: mrFetchOverride,
      onEvent: (ev) => {
        sfEvents.push(ev);
      },
    });
    let sfNext = await sfIter.next();
    while (!sfNext.done) {
      sfNext = await sfIter.next();
    }
    const sfOut = sfNext.value;
    assert.equal(requestedUrls.some((u) => u.includes("moonshot.cn")), false);
    assert.equal(sfOut.engines.length, 1);
    assert.equal(sfOut.engines[0].engineId, "provider:deepseek");
    assert.equal(sfOut.synthesis, null);
    assert.equal(sfEvents.some((e) => e.type === "engine_error"), false);
    assert.equal(sfEvents.some((e) => e.type === "synthesis_error"), false);
    assert.ok(home);
  });

  it("invalidates L1 triage SQLite cache when l1_provider_id or l1_model changes", async () => {
    const { env } = isolatedEnv();
    const store = await openMrStore({ env });
    const url = "https://github.com/org/repo/pull/950";
    const file: MrFileDiff = {
      path: "src/triage.ts",
      oldPath: "src/triage.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-const x = 1;\n+const x = 2;",
    };
    const fp = computeFileFingerprint(url, file);
    setProviderApiKey("deepseek", "sk-ds-l1", { env });
    setProviderApiKey("kimi", "sk-kimi-l1", { env });

    const cfg: Config = {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
      providers: {
        deepseek: {
          id: "deepseek",
          name: "DeepSeek",
          preset: "deepseek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          enabled: true,
          mr_enabled: true,
          models: ["deepseek-chat", "deepseek-reasoner"],
          triage_models: ["deepseek-chat", "deepseek-reasoner"],
          review_models: ["deepseek-chat"],
          execution_models: [],
          implementation_models: [],
          investigation_models: [],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
        kimi: {
          id: "kimi",
          name: "Kimi",
          preset: "kimi",
          protocol: "openai-compatible",
          base_url: "https://api.moonshot.cn/v1",
          enabled: true,
          mr_enabled: true,
          models: ["moonshot-v1-auto"],
          triage_models: ["moonshot-v1-auto"],
          review_models: ["moonshot-v1-auto"],
          execution_models: [],
          implementation_models: [],
          investigation_models: [],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };

    let fetchCalls = 0;
    const fakeFetch: ReviewFetchLike = async () => {
      fetchCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  files: [
                    {
                      path: file.path,
                      category: "real_code",
                      priority: "high",
                      reason: "logic change",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-chat",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 1);

      // Same provider + model -> cache hit (0 fetches)
      const hitRes = await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-chat",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 1);
      assert.equal(hitRes.cachedCount, 1);

      // Changing l1_model invalidates cache -> 1 new fetch
      await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "deepseek",
          l1_model: "deepseek-reasoner",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 2);

      // Changing l1_provider_id invalidates cache -> 1 new fetch
      await runFunnelL1Triage({
        canonicalUrl: url,
        items: [{ file, fingerprint: fp }],
        funnelConfig: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "kimi",
          l1_model: "moonshot-v1-auto",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        config: cfg,
        secrets: { env },
        store,
        fetchOverride: fakeFetch,
      });
      assert.equal(fetchCalls, 3);
    } finally {
      store.close();
    }
  });
});
