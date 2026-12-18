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

describe("Global API Providers live balance & /balance route", () => {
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

});
