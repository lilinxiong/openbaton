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
import { resolveAvailableEngines, type ReviewFetchLike } from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { runFunnelL1Triage } from "../src/lib/mr/funnel.js";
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
  resolveProviderModelForMode,
} from "../src/lib/providers/registry.js";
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

    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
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
        ["l0", "l1_start", "l1_progress", "l1_done", "l2_start"],
      );
      assert.equal(funnelEvents[0].totalFiles, 4);
      assert.equal(funnelEvents[0].l0Filtered, 2);
      assert.equal(funnelEvents[3].l1Filtered, 1);
      assert.equal(funnelEvents[4].deepCrFiles, 1);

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
});
