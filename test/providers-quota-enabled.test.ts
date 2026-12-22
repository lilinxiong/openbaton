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

describe("Global API Providers quota route & enabled toggle", () => {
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
      const parsedBody = JSON.parse(bodyStr || "{}") as { stream?: boolean; response_format?: { type: string } };
      const fileReview = JSON.stringify({
        items: [{ hunk: 1, risk: "low", reason: "DeepSeek file ok", suggestion: "None" }],
      });
      if (parsedBody.stream && parsedBody.response_format?.type === "json_object") {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: fileReview }, finish_reason: "stop" }] })}`,
          "data: [DONE]\n",
        ].join("\n\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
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
                content: fileReview,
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
    assert.ok(sfEvents.some(e => e.type === "token_speed" && e.stage === "review" && e.done));
    assert.equal(sfEvents.some((e) => e.type === "synthesis_error"), false);
    assert.ok(home);
  });

});
