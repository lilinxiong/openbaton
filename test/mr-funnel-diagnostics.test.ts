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

describe("MR Funnel stage diagnostics & triage provider auto-selection", () => {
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
