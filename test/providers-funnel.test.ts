import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { normalizeUiTabAlias } from "../src/commands/ui-daemon.js";
import { startUiServer } from "../src/commands/ui.js";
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
import {
  initTempGitRepo,
  isolatedEnv,
  openServers,
  registerProvidersFunnelTestCleanup,
  runGit,
} from "./helpers/batch-a-providers-funnel.js";

registerProvidersFunnelTestCleanup();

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

  it("persists Anthropic gateway auth and uses one matching header for models and messages", async () => {
    const { cwd, env } = isolatedEnv();
    const base = "https://example.test/gateway/v1";
    const requests: Array<[string, Headers]> = [];
    const fetchOverride: ReviewFetchLike = async (url, init) => {
      requests.push([String(url), new Headers(init?.headers)]);
      return Response.json(String(url).endsWith("/models")
        ? { data: [{ id: "model" }] }
        : { content: [{ type: "text", text: '{"items":[]}' }] });
    };
    const ui = await startUiServer({
      cwd, env, heartbeatIntervalMs: 0, autoShutdown: false, providerFetchOverride: fetchOverride,
    });
    openServers.push(ui);
    const endpoint = `${ui.origin}/api/providers/gateway`;
    const headers = { "Content-Type": "application/json", "X-Baton-Token": ui.token };
    const save = (auth?: string) => fetch(endpoint, {
      method: "PUT", headers,
      body: JSON.stringify({
        preset: "custom", protocol: "anthropic", base_url: base, anthropic_auth: auth,
        apiKey: "mock-token", acceptDisclaimer: true,
      }),
    });
    assert.equal((await save("invalid")).status, 400);
    const probe = await fetch(`${endpoint}/test`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        preset: "custom", protocol: "anthropic", base_url: base, anthropic_auth: "bearer",
        apiKey: "mock-token",
      }),
    });
    assert.equal((await probe.json()).ok, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0][1].get("authorization"), "Bearer mock-token");
    assert.equal(requests[0][1].has("x-api-key"), false);

    for (const auth of [undefined, "bearer", "x-api-key"]) {
      requests.length = 0;
      const saved = await save(auth);
      assert.equal(saved.status, 200);
      assert.equal((await saved.json()).provider.anthropic_auth, auth);
      const config = loadConfig(cwd, { env });
      const provider = config.providers!.gateway;
      assert.equal(provider.anthropic_auth, auth);
      const models = await fetch(`${endpoint}/models`, { method: "POST", headers, body: "{}" });
      assert.deepEqual((await models.json()).models, ["model"]);
      provider.mr_enabled = true;
      provider.allowed_hosts = ["github.com"];
      await invokeReviewEngine({
        engine: {
          id: "provider:gateway", name: "Gateway", kind: "api-key", enabled: true,
          protocol: provider.protocol, preset: "custom", baseUrl: provider.base_url, model: "model",
        },
        config, secrets: { env }, canonicalUrl: "https://github.com/org/repo/pull/1",
        systemPrompt: "sys", userPrompt: "usr", jsonSchema: { type: "object" }, fetchOverride,
      });
      assert.deepEqual(requests.map(([url]) => url), [base + "/models", base + "/messages"]);
      for (const [, sent] of requests) {
        assert.ok(sent.get("anthropic-version"));
        assert.equal(sent.get("authorization"), auth === "bearer" ? "Bearer mock-token" : null);
        assert.equal(sent.get("x-api-key"), auth === "bearer" ? null : "mock-token");
      }
    }
  });

  it("rejects stale model refreshes and preserves unrelated concurrent saves", async () => {
    const { cwd, env } = isolatedEnv();
    let duringFetch: () => Promise<void>;
    const ui = await startUiServer({
      cwd, env, heartbeatIntervalMs: 0, autoShutdown: false,
      providerFetchOverride: async () => {
        await duringFetch();
        return Response.json({ data: [{ id: "new-model" }] });
      },
    });
    openServers.push(ui);
    const endpoint = `${ui.origin}/api/providers`;
    const headers = { "Content-Type": "application/json", "X-Baton-Token": ui.token };
    const put = async (id: string, changes: Record<string, unknown>) => {
      const response = await fetch(`${endpoint}/${id}`, {
        method: "PUT", headers, body: JSON.stringify(changes),
      });
      assert.equal(response.status, 200);
    };
    const refresh = async (change: () => Promise<void>, status: number) => {
      duringFetch = change;
      const response = await fetch(`${endpoint}/gateway/models`, {
        method: "POST", headers, body: JSON.stringify({ save: true }),
      });
      assert.equal(response.status, status);
    };
    await put("gateway", {
      preset: "custom", protocol: "anthropic", base_url: "https://example.test/v1",
      anthropic_auth: "bearer", apiKey: "mock-key",
    });
    await refresh(() => put("gateway", { anthropic_auth: "x-api-key" }), 409);
    assert.equal(loadConfig(cwd, { env }).providers!.gateway.anthropic_auth, "x-api-key");
    await refresh(() => put("gateway", { apiKey: "rotated-key" }), 409);
    assert.equal(getProviderApiKey("gateway", { env }), "rotated-key");
    assert.deepEqual(loadConfig(cwd, { env }).providers!.gateway.models, []);
    await refresh(() => put("other", { preset: "openai" }), 200);
    const providers = loadConfig(cwd, { env }).providers!;
    assert.equal(providers.other.preset, "openai");
    assert.deepEqual(providers.gateway.models, ["new-model"]);
    await refresh(async () => {
      const response = await fetch(`${endpoint}/gateway`, { method: "DELETE", headers });
      assert.equal(response.status, 200);
    }, 409);
    assert.equal(loadConfig(cwd, { env }).providers!.gateway, undefined);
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

});
