import { createTokenSpeedMeter } from "./token-speed.js";
import { invokeApiKeyEngine } from "./engines/api-sdk.js";
import {
  invokeAgyCli,
  invokeCodexCli,
  invokeCustomLocalCli,
  invokeGeminiApiCli,
} from "./engines/cli-engines.js";
import {
  resolveBuiltinCandidateModels,
  resolveLocalCliPreset,
} from "./engines/discovery.js";
import type {
  InvokeReviewEngineOptions,
  InvokeReviewEngineResult,
} from "./engines/types.js";

export {
  API_ENGINE_PRESETS,
  DEFAULT_ENGINE_TIMEOUT_MS,
  LOCAL_CLI_PRESETS,
  MR_AUTH_ENV_KEYS,
  type ApiEnginePresetMeta,
  type CliRunnerOverride,
  type CliRunRequest,
  type CliRunResult,
  type InvokeReviewEngineOptions,
  type InvokeReviewEngineResult,
  type LocalCliPresetMeta,
  type ParsedNdjsonFileReviewedEvent,
  type ParsedNdjsonFindingEvent,
  type ParsedNdjsonStreamEvent,
  type ParsedNdjsonSummaryEvent,
  type ResolvedReviewEngine,
  type ReviewFetchLike,
} from "./engines/types.js";

export { clearOpenAiTemperatureCompatCache } from "./engines/api-sdk.js";

export {
  canonicalPath,
  isExecutableFile,
  pathExecutableCandidates,
  resolveAgyBinary,
  resolveCodexBinary,
  resolveGeminiApiBinary,
  resolveLocalCliCommand,
} from "./engines/binaries.js";

export {
  resolveAvailableEngines,
  resolveLocalCliPresets,
} from "./engines/discovery.js";

export {
  buildCliReviewEnv,
  buildLocalCliEnv,
  clearMacOsSystemProxyCache,
  parseScutilProxyOutput,
  resolveMacOsSystemProxy,
  stripMrAuthEnv,
} from "./engines/env-proxy.js";

export { defaultCliRunner } from "./engines/cli-runner.js";

export { httpJsonRequest } from "./engines/http.js";

export {
  createLineBuffer,
  isRetryableModelOrCapacityError,
  NdjsonFindingStreamParser,
  parseJsonResponseText,
} from "./engines/parser.js";

/** Invoke the configured MR review engine (built-in CLI, local CLI, or API-key SDK driver). */
export async function invokeReviewEngine(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  if (!options.onTokenSpeed) return dispatchReviewEngine(options);
  const meter = createTokenSpeedMeter(options.onTokenSpeed);
  let sampled = false;
  // Queued requests do not appear as active model calls.
  let started = options.engine.kind === "builtin-cli" || options.engine.kind === "local-cli";
  if (started) meter.reset();
  try {
    return await dispatchReviewEngine({
      ...options,
      reviewCallId: meter.callId,
      onProviderReady: () => {
        started = true;
        meter.reset();
        options.onProviderReady?.();
      },
      onToolActivity: activity => {
        meter.toolActivity(activity);
        options.onToolActivity?.(activity);
      },
      onAttemptStart: () => { sampled = false; meter.reset(); options.onAttemptStart?.(); },
      onTextChunk: chunk => { if (!sampled) meter.text(chunk); options.onTextChunk?.(chunk); },
      onMeterText: chunk => { sampled = true; meter.text(chunk); },
      onAgentActivity: phase => { meter.agentActivity(phase); options.onAgentActivity?.(phase); },
      onOutputUsage: (tokens, reasoning) => { meter.usage(tokens, reasoning); options.onOutputUsage?.(tokens, reasoning); },
    });
  } finally {
    if (started) meter.finish();
  }
}

async function dispatchReviewEngine(options: InvokeReviewEngineOptions): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;

  if (engine.kind === "builtin-cli") {
    const cliId = (engine.cli || engine.id).trim();
    const candidates = options.strictModel ? [engine.model].filter(Boolean) : resolveBuiltinCandidateModels(config, cliId, engine.model);
    if (candidates.length === 0) {
      throw new Error(
        `No review_models or fallback_models configured for built-in CLI "${cliId}"`,
      );
    }
    if (cliId === "codex") {
      return invokeCodexCli(options, candidates);
    }
    if (cliId === "agy") {
      return invokeAgyCli(options, candidates);
    }
    throw new Error(`Unsupported built-in review CLI "${cliId}"`);
  }

  if (engine.kind === "local-cli") {
    if (resolveLocalCliPreset(engine) === "gemini-api") {
      return invokeGeminiApiCli(options);
    }
    return invokeCustomLocalCli(options);
  }

  if (engine.kind === "plugin") {
    throw new Error(
      `Plugin review engine "${engine.id}" must be invoked through the plugin runner`,
    );
  }

  return invokeApiKeyEngine(options);
}
