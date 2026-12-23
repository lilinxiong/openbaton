import type { TokenSpeedSample } from "../token-speed.js";
import { isRecord } from "../../../types.js";
import { modelBudget } from "../../providers/model-limits.js";
import type { Config, MrFunnelConfig } from "../../config.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  invokeReviewEngine,
  type CliRunnerOverride,
  type ReviewFetchLike,
} from "../engines.js";
import type { MrSecretsData, MrSecretsTarget } from "../secrets.js";
import type { MrStore } from "../store.js";
import type {
  FileTriageEntry,
  MrFileDiff,
  MrTriageCategory,
  MrTriagePriority,
} from "../types.js";
import { resolveL1TriageEngine } from "./l1-engine-resolver.js";
import {
  buildL1TriageSchema,
  buildL1TriageSystemPrompt,
  resolveL1PromptVersion,
} from "./l1-prompt-schema.js";

import { extendSegmentSchema, L1_SEGMENT_INSTRUCTIONS } from "./l1-segments.js";
import { runAdaptiveL1Scheduler } from "./l1-scheduler.js";

const MAX_L1_FILES_PER_BATCH = 15;
const MAX_L1_PATCH_CHARS_PER_FILE = 2_000;
const MAX_L1_BATCH_BYTES = 28_000;

export interface FunnelL1TriageItemInput {
  file: MrFileDiff;
  fingerprint: string;
}

export interface RunFunnelL1TriageOptions {
  canonicalUrl: string;
  repoDir?: string;
  items: readonly FunnelL1TriageItemInput[];
  funnelConfig: MrFunnelConfig;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  store?: MrStore;
  forceRefresh?: boolean;
  cacheOnly?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cliRunnerOverride?: CliRunnerOverride;
  fetchOverride?: ReviewFetchLike;
  onTokenSpeed?: (engineId: string, sample: TokenSpeedSample) => void;
  onProgress?: (info: {
    done: number;
    total: number;
    batchIndex: number;
    totalBatches: number;
    requestsDone?: number;
    requestsTotal?: number;
    inFlight?: number;
    concurrency?: number;
    etaSeconds?: number;
    providerId?: string;
    providerName?: string;
    model?: string;
    inputCount?: number;
    cachedCount?: number;
    analyzedCount?: number;
    filteredCount?: number;
    triages?: FileTriageEntry[];
    message: string;
  }) => void | Promise<void>;
}

export interface RunFunnelL1TriageResult {
  triages: FileTriageEntry[];
  providerId?: string;
  providerName?: string;
  model?: string;
  inputCount?: number;
  cachedCount?: number;
  analyzedCount?: number;
  disabled?: boolean;
  skippedReason?: string;
  error?: string;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function throwIfFunnelAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error && reason.name === "AbortError"
    ? reason
    : Object.assign(
        new Error(reason instanceof Error ? reason.message : String(reason ?? "Aborted")),
        { name: "AbortError" },
      );
}

function compactPatchSnippet(patch: string, maxChars = MAX_L1_PATCH_CHARS_PER_FILE): string {
  if (!patch) return "";
  if (patch.length <= maxChars) return patch;
  return `${patch.slice(0, maxChars)}\n... [truncated ${patch.length - maxChars} chars]`;
}

function normalizeTriageCategory(value: unknown): MrTriageCategory {
  if (
    value === "doc_only" ||
    value === "rename_or_move" ||
    value === "generated_or_noise" ||
    value === "custom_exclusion"
  ) {
    return value;
  }
  return "real_code";
}

function shouldSkipL1Category(
  category: MrTriageCategory,
  filterSet: ReadonlySet<string>,
  hasCustomPrompt: boolean,
): boolean {
  if (category === "real_code") return false;
  if (category === "custom_exclusion") return hasCustomPrompt;
  return filterSet.has(category);
}

function normalizeTriagePriority(
  value: unknown,
  category: MrTriageCategory,
  skipDeepCr: boolean,
): MrTriagePriority {
  if (skipDeepCr) return "skip";
  if (value === "high" || value === "medium" || value === "low") {
    return value;
  }
  return category === "real_code" ? "medium" : "low";
}

function failOpenEntry(
  canonicalUrl: string,
  item: FunnelL1TriageItemInput,
  reason: string,
  providerId?: string,
  model?: string,
): FileTriageEntry {
  return {
    canonicalUrl,
    path: item.file.path,
    fingerprint: item.fingerprint,
    layer: "l1",
    category: "real_code",
    priority: "medium",
    skipDeepCr: false,
    reason,
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    updatedAt: Date.now(),
  };
}

function buildL1Batches(
  items: readonly FunnelL1TriageItemInput[],
): FunnelL1TriageItemInput[][] {
  const batches: FunnelL1TriageItemInput[][] = [];
  let current: FunnelL1TriageItemInput[] = [];
  let currentBytes = 0;

  for (const item of items) {
    const snippet = compactPatchSnippet(item.file.patch);
    const estBytes = Buffer.byteLength(item.file.path, "utf8") + Buffer.byteLength(snippet, "utf8") + 128;
    if (
      current.length > 0 &&
      (current.length >= MAX_L1_FILES_PER_BATCH || currentBytes + estBytes > MAX_L1_BATCH_BYTES)
    ) {
      batches.push(current);
      current = [];
      currentBytes = 0;
    }
    current.push(item);
    currentBytes += estBytes;
  }

  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

function formatDeduplicatedBatchErrors(errors: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const raw of errors) {
    const msg = raw.trim();
    if (!msg) continue;
    counts.set(msg, (counts.get(msg) ?? 0) + 1);
  }
  const formatted: string[] = [];
  for (const [msg, count] of counts) {
    formatted.push(count > 1 ? `${msg} (×${count})` : msg);
  }
  return formatted.join("; ");
}

/**
 * Layer 1 fast semantic triage: classifies uncached non-L0 files in compact batches,
 * caches results by `(path, fingerprint)` in `mr_file_triage`, and fails open to `real_code`
 * on any provider/parse error or omitted file.
 */
export async function runFunnelL1Triage(
  options: RunFunnelL1TriageOptions,
): Promise<RunFunnelL1TriageResult> {
  throwIfFunnelAborted(options.signal);
  if (options.items.length === 0) {
    return { triages: [] };
  }

  const filterSet = new Set(options.funnelConfig.filter_categories);
  const customPromptTrimmed = options.funnelConfig.custom_prompt?.trim() ?? "";
  const hasCustomPrompt = customPromptTrimmed.length > 0;
  const plannerEnabled = options.funnelConfig.planner_enabled === true;
  const matchLegacyUnversioned = !hasCustomPrompt && !plannerEnabled;
  const systemPrompt = buildL1TriageSystemPrompt(options.funnelConfig);
  const resultsByPath = new Map<string, FileTriageEntry>();
  const cachedTriages: FileTriageEntry[] = [];
  const dirty: FunnelL1TriageItemInput[] = [];
  let filteredCount = 0;

  const resolved = resolveL1TriageEngine(options);
  const providerRuntime = (id?: string) =>
    options.config.providers?.[id?.replace(/^provider:/, "") ?? ""]?.agent_runtime ?? "default";
  const plannerCacheSuffix = plannerEnabled
    ? `-planner-segments-v1-${providerRuntime(resolved.providerId)}-${providerRuntime(options.funnelConfig.planner_provider_id)}`
    : "";
  const effectivePromptVersion = resolveL1PromptVersion(customPromptTrimmed) + plannerCacheSuffix;
  if (!resolved.engine) {
    const errMsg = resolved.error ?? "L1 triage provider unavailable; failing open to Deep CR";
    for (const item of options.items) {
      resultsByPath.set(
        item.file.path,
        failOpenEntry(options.canonicalUrl, item, errMsg, resolved.providerId, resolved.model),
      );
    }
    return {
      triages: options.items.map((it) => resultsByPath.get(it.file.path)!),
      ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
      ...(resolved.providerName ? { providerName: resolved.providerName } : {}),
      ...(resolved.model ? { model: resolved.model } : {}),
      inputCount: options.items.length,
      cachedCount: 0,
      analyzedCount: 0,
      ...(resolved.disabled
        ? { disabled: true, skippedReason: errMsg }
        : { error: errMsg }),
    };
  }

  for (const item of options.items) {
    if (!options.forceRefresh && options.store) {
      const cached = options.store.getFileTriage(
        options.canonicalUrl,
        item.file.path,
        item.fingerprint,
        effectivePromptVersion,
        {
          matchUnversioned: matchLegacyUnversioned,
          ...(resolved.providerId ? { providerId: resolved.providerId } : {}),
          ...(resolved.model ? { model: resolved.model } : {}),
        },
      );
      if (cached && cached.layer === "l1" && (!plannerEnabled || cached.semantic?.complete === true)) {
        const skipDeepCr = shouldSkipL1Category(cached.category, filterSet, hasCustomPrompt);
        const priority = normalizeTriagePriority(cached.priority, cached.category, skipDeepCr);
        const entry: FileTriageEntry = {
          ...cached,
          skipDeepCr,
          priority,
        };
        resultsByPath.set(item.file.path, entry);
        cachedTriages.push(entry);
        if (skipDeepCr) {
          filteredCount += 1;
        }
        continue;
      }
    }
    dirty.push(item);
  }

  const inputCount = options.items.length;
  const cachedCount = inputCount - dirty.length;
  if (options.cacheOnly && dirty.length) {
    throw new Error("Pre-filter cache is incomplete or outdated. Use Update review to refresh it.");
  }

  if (dirty.length === 0) {
    const first = options.items
      .map((it) => resultsByPath.get(it.file.path))
      .find((entry) => entry?.providerId || entry?.model);
    const cachedProviderId = first?.providerId ?? resolved.providerId;
    const cachedProviderName =
      cachedProviderId
        ? options.config.providers?.[
            cachedProviderId.startsWith("provider:")
              ? cachedProviderId.slice("provider:".length)
              : cachedProviderId
          ]?.name ?? cachedProviderId
        : resolved.providerName;
    return {
      triages: options.items.map((it) => resultsByPath.get(it.file.path)!),
      ...(cachedProviderId ? { providerId: cachedProviderId } : {}),
      ...(cachedProviderName ? { providerName: cachedProviderName } : {}),
      ...(first?.model ?? resolved.model ? { model: first?.model ?? resolved.model } : {}),
      inputCount,
      cachedCount,
      analyzedCount: 0,
    };
  }

  const engine = resolved.engine;
  const providerId = resolved.providerId;
  const providerName = resolved.providerName;
  let effectiveModel = resolved.model;
  const timeoutMs =
    options.timeoutMs ??
    (options.config.mr?.timeout_sec ? options.config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);
  const errors: string[] = [];
  let doneCount = 0;
  let analyzedCount = 0;

  const requestPrompt = plannerEnabled ? systemPrompt + "\n" + L1_SEGMENT_INSTRUCTIONS : systemPrompt;
  const schema = buildL1TriageSchema(hasCustomPrompt);
  const requestSchema = plannerEnabled ? extendSegmentSchema(schema) : schema;
  const invoke = (payload: { canonicalUrl: string; files: readonly { path: string }[] }, signal = options.signal, batch?: number, batches?: number) => invokeReviewEngine({
    reviewStage: "prefilter",
    reviewScope: { path: payload.files[0]?.path, count: payload.files.length, batch, batches },
    plainModelOnly: true,
    strictModel: true,
    engine,
    config: options.config,
    secrets: options.secrets,
    systemPrompt: requestPrompt,
    userPrompt: JSON.stringify(payload),
    jsonSchema: requestSchema,
    timeoutMs,
    canonicalUrl: options.canonicalUrl,
    repoDir: options.repoDir,
    outputMode: "json",
    signal,
    env: options.env,
    cliRunnerOverride: options.cliRunnerOverride,
    fetchOverride: options.fetchOverride,
    onTokenSpeed: options.onTokenSpeed
      ? (sample) => options.onTokenSpeed!(engine.id, sample)
      : undefined,
  });

  if (plannerEnabled) {
    const pending = [...cachedTriages];
    const promptBytes = Buffer.byteLength(requestPrompt + JSON.stringify(requestSchema) + options.canonicalUrl);
    const limits: Partial<ReturnType<typeof modelBudget>> = engine.providerId && engine.baseUrl && resolved.model
      ? modelBudget(engine.providerId, engine.baseUrl, resolved.model, options.env)
      : {};
    await runAdaptiveL1Scheduler({
      items: dirty,
      hasCustomPrompt,
      signal: options.signal,
      promptTokens: Math.ceil(promptBytes / 2),
      contextWindowTokens: limits.contextWindowTokens,
      maxOutputTokens: engine.protocol === "anthropic"
        ? Math.min(limits.maxOutputTokens ?? 4096, 4096) : limits.maxOutputTokens,
      invoke: (files, signal) => invoke({ canonicalUrl: options.canonicalUrl, files }, signal),
      onFileComplete({ item, evidence, complete, errors: failures, model }) {
        throwIfFunnelAborted(options.signal);
        if (model) effectiveModel = model;
        errors.push(...failures);
        const first = evidence[0];
        const category: MrTriageCategory =
          complete && first && evidence.every(e => e.certain && e.category === first.category &&
            (e.category === "real_code" || e.priority === "skip" || e.priority === "low"))
            ? first.category : "real_code";
        const skipDeepCr = shouldSkipL1Category(category, filterSet, hasCustomPrompt);
        const priority = normalizeTriagePriority(
          !complete || evidence.some(e => e.priority === "high") ? "high" :
            evidence.some(e => e.priority === "medium") ? "medium" : "low",
          category, skipDeepCr,
        );
        const summary = evidence.map(e => e.summary).join("\n");
        const entry: FileTriageEntry = {
          ...failOpenEntry(options.canonicalUrl, item, "L1 incomplete or uncertain segments", providerId, effectiveModel),
          category, priority, skipDeepCr,
          reason: complete ? evidence.map(e => e.reason).join("\n") : "L1 incomplete segment coverage; failing open to Deep CR",
          ...(summary ? { summary } : {}),
          semantic: {
            summary,
            symbols: [...new Set(evidence.flatMap(e => e.symbols))],
            relations: [...new Set(evidence.flatMap(e => e.relations))],
            complete,
          },
          promptVersion: effectivePromptVersion,
        };
        resultsByPath.set(item.file.path, entry);
        pending.push(entry);
        if (complete) {
          options.store?.saveFileTriages(options.canonicalUrl, [entry]);
          analyzedCount++;
        }
        if (skipDeepCr) filteredCount++;
        doneCount++;
      },
      async onProgress(stats) {
        throwIfFunnelAborted(options.signal);
        const triages = pending.splice(0);
        await options.onProgress?.({
          ...stats, done: doneCount, total: dirty.length,
          batchIndex: stats.requestsDone, totalBatches: stats.requestsTotal,
          providerId, providerName, model: effectiveModel,
          inputCount, cachedCount, analyzedCount, filteredCount,
          ...(triages.length ? { triages } : {}),
          message: `L1-A ${doneCount}/${dirty.length} files, ${stats.requestsDone} requests`,
        });
      },
    });
    throwIfFunnelAborted(options.signal);
  } else {
    const batches = buildL1Batches(dirty);
    throwIfFunnelAborted(options.signal);
    await options.onProgress?.({
      done: 0,
      total: dirty.length,
      batchIndex: 0,
      totalBatches: batches.length,
      ...(providerId ? { providerId } : {}),
      ...(providerName ? { providerName } : {}),
      ...(effectiveModel ? { model: effectiveModel } : {}),
      inputCount,
      cachedCount,
      analyzedCount: 0,
      filteredCount,
      ...(cachedTriages.length > 0 ? { triages: cachedTriages } : {}),
      message: `L1 triage starting (${cachedCount} cached, ${dirty.length} to analyze in ${batches.length} batches)`,
    });

    for (let batchIdx = 0; batchIdx < batches.length; batchIdx += 1) {
      throwIfFunnelAborted(options.signal);

      const batch = batches[batchIdx];
      const batchTriages: FileTriageEntry[] = [];
      const promptPayload = () => ({
        canonicalUrl: options.canonicalUrl,
        files: batch.map((item) => ({
          path: item.file.path,
          oldPath: item.file.oldPath,
          status: item.file.status,
          plus: item.file.plus,
          minus: item.file.minus,
          diffSnippet: compactPatchSnippet(item.file.patch),
        })),
      });

      try {
        const response = await invoke(promptPayload(), options.signal, batchIdx + 1, batches.length);
        throwIfFunnelAborted(options.signal);

        if (response.model) {
          effectiveModel = response.model;
        }

        const rawFiles = isRecord(response.parsed)
          ? Array.isArray(response.parsed.files)
            ? response.parsed.files
            : Array.isArray(response.parsed.items)
              ? response.parsed.items
              : null
          : Array.isArray(response.parsed)
            ? response.parsed
            : null;

        if (!rawFiles) {
          throw new Error("L1 triage response missing files array");
        }

        const byPath = new Map<string, Record<string, unknown>>();
        for (const entry of rawFiles) {
          if (!isRecord(entry) || typeof entry.path !== "string") continue;
          const p = entry.path.trim();
          if (p) byPath.set(p, entry);
        }

        const validToCache: FileTriageEntry[] = [];
        for (const item of batch) {
          const rawEntry = byPath.get(item.file.path);
          if (!rawEntry) {
            const entry = failOpenEntry(
              options.canonicalUrl,
              item,
              "L1 omitted file from response; failing open to Deep CR",
              providerId,
              effectiveModel,
            );
            resultsByPath.set(item.file.path, entry);
            batchTriages.push(entry);
            continue;
          }
          const category = normalizeTriageCategory(rawEntry.category);
          const skipDeepCr = shouldSkipL1Category(category, filterSet, hasCustomPrompt);
          const priority = normalizeTriagePriority(rawEntry.priority, category, skipDeepCr);
          const reason =
            typeof rawEntry.reason === "string" && rawEntry.reason.trim()
              ? rawEntry.reason.trim()
              : `Classified by L1 as ${category}`;
          const summary =
            typeof rawEntry.summary === "string" && rawEntry.summary.trim()
              ? rawEntry.summary.trim()
              : undefined;
          const entry: FileTriageEntry = {
            canonicalUrl: options.canonicalUrl,
            path: item.file.path,
            fingerprint: item.fingerprint,
            layer: "l1",
            category,
            priority,
            skipDeepCr,
            reason,
            ...(summary ? { summary } : {}),
            ...(providerId ? { providerId } : {}),
            ...(effectiveModel ? { model: effectiveModel } : {}),
            promptVersion: effectivePromptVersion,
            updatedAt: Date.now(),
          };
          resultsByPath.set(item.file.path, entry);
          validToCache.push(entry);
          batchTriages.push(entry);
          if (entry.skipDeepCr) {
            filteredCount += 1;
          }
        }

        if (validToCache.length > 0) {
          options.store?.saveFileTriages(options.canonicalUrl, validToCache);
        }
        analyzedCount += validToCache.length;
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        const msg = error instanceof Error ? error.message : String(error);
        errors.push(msg);
        for (const item of batch) {
          const entry = failOpenEntry(
            options.canonicalUrl,
            item,
            `L1 triage error (${msg}); failing open to Deep CR`,
            providerId,
            effectiveModel,
          );
          resultsByPath.set(item.file.path, entry);
          batchTriages.push(entry);
        }
      }

      doneCount += batch.length;
      await options.onProgress?.({
        done: doneCount,
        total: dirty.length,
        batchIndex: batchIdx + 1,
        totalBatches: batches.length,
        ...(providerId ? { providerId } : {}),
        ...(providerName ? { providerName } : {}),
        ...(effectiveModel ? { model: effectiveModel } : {}),
        inputCount,
        cachedCount,
        analyzedCount,
        filteredCount,
        ...(batchTriages.length > 0 ? { triages: batchTriages } : {}),
        message: `L1 triage batch ${batchIdx + 1}/${batches.length} (${doneCount}/${dirty.length} files)`,
      });
    }
  }

  return {
    triages: options.items.map((it) => resultsByPath.get(it.file.path)!),
    ...(providerId ? { providerId } : {}),
    ...(providerName ? { providerName } : {}),
    ...(effectiveModel ? { model: effectiveModel } : {}),
    inputCount,
    cachedCount,
    analyzedCount,
    ...(errors.length > 0 ? { error: formatDeduplicatedBatchErrors(errors) } : {}),
  };
}
