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
