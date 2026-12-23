import { startRequestTrace } from "./request-trace.js";
import { withProviderSlot } from "../../providers/concurrency.js";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { generateText, streamText, type JSONSchema7, type LanguageModel, type LanguageModelUsage } from "ai";
import {
  resolveProviderEffectiveProxy,
  type EffectiveProxy,
} from "../../proxy.js";
import { assertProviderHostAllowed } from "../../providers/registry.js";
import type { MrApiEngineProtocol } from "../types.js";
import {
  createSdkFetch,
  stripAdditionalPropertiesForGemini,
  type AttemptFailureState,
} from "./api-fetch.js";
import { resolveApiEngineFields, resolveApiKeyForEngine } from "./discovery.js";
import { isAbortError, makeAbortError, redactSecret } from "./env-proxy.js";
import { parseJsonResponseText } from "./parser.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  type InvokeReviewEngineOptions,
  type InvokeReviewEngineResult,
} from "./types.js";

const MAX_OPENAI_TEMP_COMPAT_CACHE_SIZE = 256;

type OpenAiTemperatureCompatMode = { kind: "fixed"; value: number } | { kind: "omit" };
const openAiTempCompatCache = new Map<string, OpenAiTemperatureCompatMode>();

/** Clear the in-memory OpenAI-compatible temperature compatibility cache (intended for tests). */
export function clearOpenAiTemperatureCompatCache(): void {
  openAiTempCompatCache.clear();
}

function getOpenAiTemperatureCompatKey(baseUrl: string, model: string): string {
  return `${baseUrl}\0${model}`;
}

function setOpenAiTemperatureCompatMode(
  key: string,
  mode: OpenAiTemperatureCompatMode,
): void {
  if (!openAiTempCompatCache.has(key) && openAiTempCompatCache.size >= MAX_OPENAI_TEMP_COMPAT_CACHE_SIZE) {
    const oldestKey = openAiTempCompatCache.keys().next().value;
    if (oldestKey !== undefined) {
      openAiTempCompatCache.delete(oldestKey);
    }
  }
  openAiTempCompatCache.set(key, mode);
}

function resolveOpenAiTemperatureRetryMode(
  errorText: string,
  sentTemperature: number,
): OpenAiTemperatureCompatMode | null {
  if (!/temperature/i.test(errorText)) {
    return null;
  }
  const match =
    /only\s+(?:the\s+default\s*\(\s*)?([0-9]+(?:\.[0-9]+)?)(?:\s*\)\s*(?:value\s*)?)?\s*(?:is|are)\s+(?:allowed|supported)/i.exec(
      errorText,
    );
  if (match) {
    const allowed = Number(match[1]);
    if (Number.isFinite(allowed) && allowed !== sentTemperature) {
      return { kind: "fixed", value: allowed };
    }
  }
  return { kind: "omit" };
}

function createLanguageModelForProtocol(params: {
  protocol: MrApiEngineProtocol;
  providerName: string;
  useAnthropicBearer: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
  sdkFetch: typeof fetch;
  disableDeepSeekThinking: boolean;
}): LanguageModel {
  const { protocol, providerName, baseUrl, apiKey, model, sdkFetch } = params;
  if (protocol === "openai-compatible") {
    const provider = createOpenAICompatible({
      name: providerName,
      transformRequestBody: params.disableDeepSeekThinking
        ? body => ({ ...body, thinking: { type: "disabled" } })
        : undefined,
      baseURL: baseUrl,
      apiKey,
      fetch: sdkFetch,
    });
    return provider.chatModel(model);
  }
  if (protocol === "gemini") {
    const provider = createGoogleGenerativeAI({
      baseURL: baseUrl,
      apiKey,
      fetch: sdkFetch,
    });
    return provider(model);
  }
  const provider = createAnthropic({
    baseURL: baseUrl,
    ...(params.useAnthropicBearer ? { authToken: apiKey } : { apiKey }),
    fetch: sdkFetch,
  });
  return provider(model);
}

type GenerateTextOutputSpec = NonNullable<Parameters<typeof generateText>[0]["output"]>;

function createReviewOutputSpec(
  protocol: MrApiEngineProtocol,
  isNdjson: boolean,
  jsonSchema: Record<string, unknown>,
): GenerateTextOutputSpec {
  const strippedSchema =
    protocol === "gemini" && !isNdjson
      ? (stripAdditionalPropertiesForGemini(jsonSchema) as JSONSchema7)
      : undefined;
  return {
    name: !isNdjson && protocol !== "anthropic" ? "json" : "text",
    responseFormat: Promise.resolve(
      !isNdjson && protocol !== "anthropic"
        ? protocol === "gemini"
          ? { type: "json" as const, schema: strippedSchema }
          : { type: "json" as const }
        : { type: "text" as const },
    ),
    parseCompleteOutput: async ({ text }) => text,
    parsePartialOutput: async ({ text }) => ({ partial: text }),
    createElementStreamTransform: () => undefined,
  };
}

const TRANSIENT_RETRY_DELAYS_MS = [1000, 2500] as const;

function isMissingFinishReasonStreamError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /ended without a finish reason/i.test(message);
}

function isTransientApiEngineError(error: unknown): boolean {
  if (isAbortError(error)) {
    return false;
  }
  const httpStatus = (error as { httpStatus?: unknown } | null)?.httpStatus;
  if (
    httpStatus === 429 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    httpStatus === 529
  ) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return (
    /\bHTTP (?:429|502|503|504|529)\b/.test(message) ||
    /returned empty SSE stream/i.test(message) ||
    /empty response body after keep-alive/i.test(message) ||
    /timed out after/i.test(message) ||
    /\b(?:ECONNRESET|EPIPE|ETIMEDOUT)\b/i.test(message) ||
    /fetch failed/i.test(message)
  );
}

function sleepWithAbort(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal.reason));
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(makeAbortError(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Invoke an API-key review engine via the Vercel AI SDK with temperature compatibility retry. */
export async function invokeApiKeyEngine(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;
  const providerId =
    "providerId" in engine && typeof engine.providerId === "string" && engine.providerId.trim()
      ? engine.providerId.trim()
      : engine.id.startsWith("provider:")
        ? engine.id.slice("provider:".length)
        : undefined;
  const invoke = () => {
    options.onProviderReady?.();
    return invokeApiKeyEngineUnlocked(options, providerId);
  };
  if (!providerId) return invoke();
  return withProviderSlot({
    providerId,
    limit: config.providers?.[providerId]?.max_concurrency,
    signal: options.signal,
    env: options.env,
  }, invoke);
}

async function invokeApiKeyEngineUnlocked(
  options: InvokeReviewEngineOptions,
  providerId: string | undefined,
): Promise<InvokeReviewEngineResult> {
  const { engine, config, secrets, systemPrompt, userPrompt, jsonSchema } = options;
  if (providerId) {
    const provider = config.providers?.[providerId];
    if (!provider) {
      throw new Error(`Global provider "${providerId}" was not found in config`);
    }
    if (provider.enabled === false) {
      throw new Error(`Global provider "${providerId}" is disabled`);
    }
    if (!options.canonicalUrl) {
      throw new Error(
        `Missing MR canonicalUrl for global provider "${providerId}" host whitelist check`,
      );
    }
    assertProviderHostAllowed({
      provider,
      canonicalUrl: options.canonicalUrl,
      repoDir: options.repoDir,
      config,
    });
  }

  const apiKey = resolveApiKeyForEngine(engine.id, secrets);
  if (!apiKey) {
    throw new Error(`Missing API key for MR review engine "${engine.id}"`);
  }

  const { protocol, baseUrl, model } = resolveApiEngineFields(engine);
  if (!baseUrl) {
    throw new Error(`Missing baseUrl for MR review engine "${engine.id}"`);
  }
  if (!model) {
    throw new Error(`Missing model for MR review engine "${engine.id}"`);
  }

  const timeoutMs =
    options.timeoutMs ??
    (config.mr?.timeout_sec ? config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);
  const effectiveProxy =
    engine.useProxy === false
      ? (providerId ? ({ source: "direct" } satisfies EffectiveProxy) : null)
      : resolveProviderEffectiveProxy(
          config.proxy,
          providerId ? config.providers?.[providerId]?.proxy : undefined,
        );

  const provider = providerId && config.providers?.[providerId];
  if (provider && provider.agent_runtime && !options.plainModelOnly) {
    if (effectiveProxy && effectiveProxy.source !== "direct") {
      throw new Error("Agent runtimes require a direct provider connection");
    }
    const { invokeAgentReview } = await import("./agent-review.js");
    return invokeAgentReview(options, provider.agent_runtime, {
      model, baseUrl, apiKey, timeoutMs,
      authMode: provider.agent_runtime === "claude" ? provider.anthropic_auth : undefined,
    });
  }

  const trace = options.onModelTrace ? startRequestTrace(options, { model, apiKey }) : undefined;
  if (trace) options.onModelTrace(trace);

  function recordUsage(usage: LanguageModelUsage) {
    if (!trace) return;
    // Compatible SDKs may default missing counters to zero. Only trace reported values.
    const raw = protocol === "openai-compatible" ? usage.raw : undefined;
    const reported = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value : undefined;
    const counters = {
      input_tokens: reported(raw ? raw.prompt_tokens : usage.inputTokens),
      cached_input_tokens: raw
        ? reported(raw.prompt_tokens_details?.["cached_tokens"]) ?? reported(raw.prompt_cache_hit_tokens)
        : reported(usage.inputTokenDetails?.cacheReadTokens),
      output_tokens: reported(raw ? raw.completion_tokens : usage.outputTokens),
      reasoning_output_tokens: reported(raw ? raw.completion_tokens_details?.["reasoning_tokens"]
        : usage.outputTokenDetails?.reasoningTokens),
    };
    if (Object.values(counters).some(value => value !== undefined)) trace.event("usage", counters);
  }

  const disableDeepSeekThinking =
    ((options.fastInitialPass === true && options.reviewStage === "prefilter") ||
      (options.fastEvidencePass === true && options.reviewStage === "review")) &&
    options.plainModelOnly === true &&
    protocol === "openai-compatible" &&
    (provider ? provider.preset : engine.preset) === "deepseek" &&
    URL.parse(baseUrl)?.origin === "https://api.deepseek.com";
  const isNdjson = options.outputMode === "ndjson";
  const wantsStream = isNdjson || Boolean(options.onTextChunk || options.onActivity);
  const outputSpec = createReviewOutputSpec(protocol, isNdjson, jsonSchema);

  const resolveAttemptTemperature = (tempMode?: OpenAiTemperatureCompatMode): number | undefined => {
    if (protocol !== "openai-compatible") return 0.1;
    if (!tempMode) return 0.1;
    return tempMode.kind === "fixed" ? tempMode.value : undefined;
  };

  const executeAttempt = async (temperature: number | undefined): Promise<string> => {
    options.onAttemptStart?.();
    const attemptState: AttemptFailureState = {};
    const sdkFetch = createSdkFetch({
      protocol,
      model,
      wantsStream,
      effectiveProxy,
      baseEnv: options.env ?? process.env,
      timeoutMs,
      disableTimeouts: options.disableTimeouts,
      idleTimeoutMs: options.idleTimeoutMs,
      totalTimeoutMs: options.totalTimeoutMs,
      externalSignal: options.signal,
      fetchOverride: options.fetchOverride,
      attemptState,
      onActivity: options.onActivity,
    });

    const languageModel = createLanguageModelForProtocol({
      protocol,
      providerName: providerId ?? engine.id,
      useAnthropicBearer: !!providerId && config.providers?.[providerId]?.anthropic_auth === "bearer",
      baseUrl,
      apiKey,
      model,
      sdkFetch,
      disableDeepSeekThinking,
    });

    try {
      if (wantsStream) {
        let streamedText = "";
        const result = streamText({
          model: languageModel,
          system: systemPrompt,
          prompt: userPrompt,
          ...(temperature !== undefined ? { temperature } : {}),
          ...(protocol === "anthropic" ? { maxOutputTokens: 4096 } : {}),
          output: outputSpec,
          abortSignal: options.signal,
          maxRetries: 0,
          onError: () => {},
        });
        for await (const part of result.fullStream) {
          if (part.type === "text-delta") {
            if (part.text) {
              streamedText += part.text;
              options.onTextChunk?.(part.text);
            }
          } else if (part.type === "finish") {
            recordUsage(part.totalUsage);
            const { outputTokens, outputTokenDetails } = part.totalUsage;
            if (outputTokens !== undefined) options.onOutputUsage?.(outputTokens, outputTokenDetails?.reasoningTokens);
          } else if (part.type === "error") {
            if (streamedText && isMissingFinishReasonStreamError(part.error)) {
              continue;
            }
            throw part.error instanceof Error ? part.error : new Error(String(part.error));
          } else if (part.type === "abort") {
            throw makeAbortError(options.signal?.reason ?? part.reason);
          }
        }
        if (!streamedText) {
          throw new Error(`Engine "${engine.id}" (${protocol}) returned empty SSE stream`);
        }
        return streamedText;
      }

      const result = await generateText({
        model: languageModel,
        system: systemPrompt,
        prompt: userPrompt,
        ...(temperature !== undefined ? { temperature } : {}),
        ...(protocol === "anthropic" ? { maxOutputTokens: 4096 } : {}),
        output: outputSpec,
        abortSignal: options.signal,
        maxRetries: 0,
      });
      recordUsage(result.totalUsage);
      return result.text;
    } catch (error) {
      if (options.signal?.aborted || isAbortError(error)) {
        throw makeAbortError(options.signal?.reason ?? (error instanceof Error ? error.message : undefined));
      }
      if (attemptState.httpFailure) {
        const failure = new Error(
          `Engine "${engine.id}" (${protocol}) HTTP ${attemptState.httpFailure.status}${
            attemptState.httpFailure.text.trim()
              ? `: ${redactSecret(attemptState.httpFailure.text.trim().slice(0, 400), apiKey)}`
              : ""
          }`,
        );
        throw Object.assign(failure, {
          httpStatus: attemptState.httpFailure.status,
          httpText: attemptState.httpFailure.text,
        });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(redactSecret(message, apiKey));
    }
  };

  const executeWithTempCompat = async (): Promise<string> => {
    const tempCacheKey =
      protocol === "openai-compatible"
        ? getOpenAiTemperatureCompatKey(baseUrl, model)
        : "";
    const cachedTempMode =
      protocol === "openai-compatible"
        ? openAiTempCompatCache.get(tempCacheKey)
        : undefined;

    const firstTemperature = resolveAttemptTemperature(cachedTempMode);
    try {
      return await executeAttempt(firstTemperature);
    } catch (error) {
      const httpErr = error as Error & { httpStatus?: number; httpText?: string };
      if (
        protocol === "openai-compatible" &&
        httpErr.httpStatus === 400 &&
        typeof firstTemperature === "number"
      ) {
        const retryMode = resolveOpenAiTemperatureRetryMode(
          httpErr.httpText ?? "",
          firstTemperature,
        );
        if (retryMode) {
          const retryTemp = resolveAttemptTemperature(retryMode);
          const retried = await executeAttempt(retryTemp);
          setOpenAiTemperatureCompatMode(tempCacheKey, retryMode);
          return retried;
        }
      }
      throw error;
    }
  };

  let rawText: string;
  for (let attempt = 0; ; attempt += 1) {
    try {
      rawText = await executeWithTempCompat();
      break;
    } catch (error) {
      if (
        options.signal?.aborted ||
        isAbortError(error) ||
        attempt >= TRANSIENT_RETRY_DELAYS_MS.length ||
        !isTransientApiEngineError(error)
      ) {
        throw error;
      }
      await sleepWithAbort(TRANSIENT_RETRY_DELAYS_MS[attempt], options.signal);
    }
  }

  if (isNdjson) {
    return { model, rawText, parsed: { rawText } };
  }

  const parsed = parseJsonResponseText(rawText);
  return { model, rawText, parsed };
}
