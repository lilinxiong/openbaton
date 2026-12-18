import fs from "node:fs";
import { defaultMrConfig, defaultMrFunnelConfig, type Config } from "../config.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  resolveAvailableEngines,
  type ResolvedReviewEngine,
} from "./engines.js";
import type { MrSecretsData, MrSecretsTarget } from "./secrets.js";
import { runMrFunnelStage } from "./reviewer/funnel-stage.js";
import {
  isAbortError,
  isSynthesizerProviderDisabled,
  throwIfAborted,
} from "./reviewer/helpers.js";
import { stageHolisticReviewDir } from "./reviewer/holistic.js";
import { runHolisticSynthesisStage } from "./reviewer/holistic-synthesis.js";
import {
  runMrCrossReviewStage,
  runMrLoadBalanceStage,
} from "./reviewer/multi-engine.js";
import type {
  ReviewableMrFile,
  ReviewMrOptions,
  ReviewMrOutput,
  ReviewStreamEvent,
} from "./reviewer/types.js";
import type {
  EngineReviewResult,
  MrFunnelConfig,
  MrReviewProgress,
  MrReviewProgressStatus,
  SynthesizedReviewResult,
} from "./types.js";

export {
  CONTEXT_CHARS,
  HOLISTIC_CLUSTER_DIFF_BUDGET,
  INPUT_BYTES,
  MAX_HUNKS_PER_BATCH,
  RISK_ORDER,
} from "./reviewer/types.js";

export type {
  BuildHunkBatchesOptions,
  HunkBatchItem,
  ReviewMrFileOptions,
  ReviewMrFileOutput,
  ReviewMrOptions,
  ReviewMrOutput,
  ReviewStreamEvent,
} from "./reviewer/types.js";

export {
  DEFAULT_MR_CUSTOM_PROMPT,
  HOLISTIC_REVIEW_SYSTEM_PROMPT,
  HOLISTIC_SYNTHESIS_SYSTEM_PROMPT,
  REVIEW_SYSTEM_PROMPT,
  SYNTHESIS_SYSTEM_PROMPT,
  appendCustomReviewPrompt,
  resolveMrCustomPrompt,
} from "./reviewer/prompts.js";

export { buildReviewResponseSchema } from "./reviewer/helpers.js";

export {
  buildHunkBatches,
  computeSynthesisInputsHash,
  mergePartResults,
} from "./reviewer/merge.js";

export { reviewMrFile, streamReviewMrFile } from "./reviewer/single-file.js";

/** Returns true when either L0 rule pre-filter or L1 AI triage is enabled. */
export function isFunnelEnabled(funnel: MrFunnelConfig | undefined): boolean {
  const resolved = funnel ?? defaultMrFunnelConfig();
  return Boolean(resolved.l0_enabled || resolved.l1_enabled);
}

/** Resolves enabled/requested L2 review engines while respecting global provider disablement. */
export function resolveTargetReviewEngines(
  config: Config,
  secrets?: MrSecretsData | MrSecretsTarget,
  engineIds?: readonly string[],
): {
  byId: Map<string, ResolvedReviewEngine>;
  targetEngines: ResolvedReviewEngine[];
} {
  const allResolved = resolveAvailableEngines(config, secrets);
  const byId = new Map(allResolved.map((e) => [e.id, e]));
  let targetEngines: ResolvedReviewEngine[];
  if (engineIds && engineIds.length > 0) {
    targetEngines = [];
    for (const id of engineIds) {
      const found = byId.get(id);
      if (found && !(found.providerId && !found.enabled)) {
        targetEngines.push(found);
      }
    }
  } else {
    targetEngines = allResolved.filter((e) => e.enabled);
  }
  return { byId, targetEngines };
}

/**
 * Holistic whole-MR streaming code review with full manifest staging, trivial-move filtering,
 * priority-first directory clustering (~140KB budget), live NDJSON finding/file streaming,
 * immediate per-file SQLite persistence, and holistic cross-file synthesis.
 */
export async function* streamReviewMr(
  options: ReviewMrOptions,
): AsyncGenerator<ReviewStreamEvent, ReviewMrOutput, void> {
  const mrConfig = options.config.mr ?? defaultMrConfig();
  const timeoutMs = mrConfig.timeout_sec * 1000 || DEFAULT_ENGINE_TIMEOUT_MS;
  const idleTimeoutMs =
    timeoutMs < 10_000 ? timeoutMs : Math.max(timeoutMs, 600_000);
  const totalTimeoutMs =
    timeoutMs < 10_000 ? timeoutMs : Math.max(timeoutMs * 4, 1_200_000);

  const emitEvent = async (event: ReviewStreamEvent) => {
    if (options.onEvent) {
      await options.onEvent(event);
    }
  };

  const mrKey = options.canonicalUrl;
  const headSha = options.headSha;
  const isResume = options.resume === true;
  const targetPathSet =
    options.targetPaths && options.targetPaths.length > 0
      ? new Set(options.targetPaths)
      : null;
  const candidateFiles = targetPathSet
    ? options.files.filter((file) => targetPathSet.has(file.path))
    : [...options.files];

  let totalL2Files = candidateFiles.length;
  let priorReviewedPaths: string[] = [];
  if (options.store) {
    if (isResume) {
      priorReviewedPaths =
        options.store.getMrReviewProgress(mrKey, headSha)?.reviewedPaths ?? [];
    } else if (!options.signal?.aborted) {
      options.store.clearMrReviewProgress(mrKey);
      if (options.forceRefresh) {
        options.store.deleteEngineReviews({ canonicalUrl: mrKey });
        options.store.deleteSyntheses({ canonicalUrl: mrKey });
        options.store.retainTriagesByFingerprint(mrKey, []);
      }
    }
  }
  let reviewedPathSet = new Set(priorReviewedPaths);
  let l2Started = false;
  let syncCompletedPaths: (() => void) | null = null;
  let stageDir: string | null = null;

  const buildProgress = (status: MrReviewProgressStatus): MrReviewProgress => {
    const reviewedPaths = [...reviewedPathSet];
    const remainingCount =
      status === "completed" ? 0 : Math.max(0, totalL2Files - reviewedPaths.length);
    return {
      status,
      headSha,
      totalFiles: totalL2Files,
      reviewedPaths,
      remainingCount,
      updatedAt: new Date().toISOString(),
    };
  };

  const persistProgress = (status: MrReviewProgressStatus): MrReviewProgress => {
    const progress = buildProgress(status);
    if (options.store && headSha) {
      options.store.upsertMrReviewProgress(mrKey, progress);
    }
    return progress;
  };

  const funnelConfig = mrConfig.funnel ?? defaultMrFunnelConfig();
  const { byId, targetEngines } = resolveTargetReviewEngines(
    options.config,
    options.secrets,
    options.engineIds,
  );
  if (targetEngines.length === 0 && !isFunnelEnabled(funnelConfig)) {
    throw new Error("No review engines enabled");
  }

  try {
    throwIfAborted(options.signal);

    const { reviewables, skippedFiles } = yield* runMrFunnelStage({
      options,
      funnelConfig,
      timeoutMs,
      emitEvent,
    });

    const allReviewablePathSet = new Set(reviewables.map((r) => r.file.path));
    totalL2Files = reviewables.length;
    reviewedPathSet = new Set(
      priorReviewedPaths.filter((p) => allReviewablePathSet.has(p)),
    );

    if (reviewables.length === 0 || targetEngines.length === 0) {
      if (reviewables.length === 0) {
        persistProgress("completed");
      }
      const doneEv: ReviewStreamEvent = {
        type: "done",
        scope: "mr",
        engines: [],
        synthesis: null,
        syntheses: [],
        skippedFiles,
      };
      await emitEvent(doneEv);
      yield doneEv;
      return { engines: {}, syntheses: [], skippedFiles };
    }

    const l2Reviewables: ReviewableMrFile[] = isResume
      ? reviewables.filter((item) => !reviewedPathSet.has(item.file.path))
      : reviewables;

    const ensureStageDir = (): string => {
      if (!stageDir) {
        stageDir = stageHolisticReviewDir(
          {
            canonicalUrl: options.canonicalUrl,
            title: options.title,
            baseSha: options.baseSha,
            headSha: options.headSha,
            files: options.files,
          },
          l2Reviewables.length > 0 ? l2Reviewables : reviewables,
        );
      }
      return stageDir;
    };

    const resultsByPath = new Map<string, Map<string, EngineReviewResult>>();
    for (const item of reviewables) {
      resultsByPath.set(item.file.path, new Map());
    }
    const resultsByEngineId = new Map<string, EngineReviewResult[]>();

    if (isResume && options.store && reviewedPathSet.size > 0) {
      for (const item of reviewables) {
        if (!reviewedPathSet.has(item.file.path)) continue;
        for (const engine of targetEngines) {
          const cached = options.store.getEngineReview({
            canonicalUrl: mrKey,
            path: item.file.path,
            fingerprint: item.fingerprint,
            isLfs: item.isLfs,
            engineId: engine.id,
          });
          if (cached && !cached.error) {
            resultsByPath.get(item.file.path)!.set(engine.id, cached);
            const list = resultsByEngineId.get(engine.id) ?? [];
            list.push(cached);
            resultsByEngineId.set(engine.id, list);
          }
        }
      }
    }

    const usableEngines = targetEngines.filter((e) => e.available);
    const erroredEngineIds = new Set<string>();
    const isFileComplete = (filePath: string): boolean => {
      const perEngine = resultsByPath.get(filePath);
      if (!perEngine || perEngine.size === 0) return false;
      if (mrConfig.mode === "load_balance") {
        for (const res of perEngine.values()) {
          if (!res.error) return true;
        }
        return false;
      }
      const activeRequired = usableEngines.filter((e) => !erroredEngineIds.has(e.id));
      if (activeRequired.length === 0) return false;
      return activeRequired.every((e) => {
        const res = perEngine.get(e.id);
        return Boolean(res && !res.error);
      });
    };

    syncCompletedPaths = () => {
      for (const item of l2Reviewables) {
        const p = item.file.path;
        if (!reviewedPathSet.has(p) && isFileComplete(p)) {
          reviewedPathSet.add(p);
        }
      }
    };

    const trackAndEmitEvent = async (event: ReviewStreamEvent) => {
      if (event.type === "engine_error") {
        erroredEngineIds.add(event.engineId);
      } else if (
        (event.type === "engine_file_done" || event.type === "engine_cached") &&
        event.path &&
        !event.result.error
      ) {
        resultsByPath.get(event.path)?.set(event.engineId, event.result);
        if (!reviewedPathSet.has(event.path) && isFileComplete(event.path)) {
          reviewedPathSet.add(event.path);
          persistProgress("in_progress");
        }
      }
      await emitEvent(event);
    };

    if (l2Reviewables.length > 0) {
      l2Started = true;
      persistProgress("in_progress");
      if (mrConfig.mode === "load_balance") {
        yield* runMrLoadBalanceStage({
          options,
          targetEngines,
          reviewables: l2Reviewables,
          skippedFiles,
          ensureStageDir,
          timeoutMs,
          idleTimeoutMs,
          totalTimeoutMs,
          resultsByPath,
          resultsByEngineId,
          emitEvent: trackAndEmitEvent,
        });
      } else {
        yield* runMrCrossReviewStage({
          options,
          targetEngines,
          reviewables: l2Reviewables,
          skippedFiles,
          maxConcurrencySetting: mrConfig.max_concurrency,
          ensureStageDir,
          timeoutMs,
          idleTimeoutMs,
          totalTimeoutMs,
          resultsByPath,
          resultsByEngineId,
          emitEvent: trackAndEmitEvent,
        });
      }
    }

    throwIfAborted(options.signal);

    let syntheses: SynthesizedReviewResult[] = [];
    if (
      mrConfig.mode === "cross_review" &&
      mrConfig.synthesizer_enabled &&
      !isSynthesizerProviderDisabled(options.config, mrConfig.synthesizer_engine_id, byId)
    ) {
      syntheses = yield* runHolisticSynthesisStage({
        options,
        synthesizerEngineId: mrConfig.synthesizer_engine_id,
        byId,
        reviewables,
        resultsByPath,
        ensureStageDir,
        timeoutMs,
        idleTimeoutMs,
        totalTimeoutMs,
        emitEvent,
      });
    }

    syncCompletedPaths();
    const hasUnfinishedEngineError =
      l2Reviewables.length > 0 &&
      erroredEngineIds.size > 0 &&
      reviewedPathSet.size < totalL2Files;
    persistProgress(hasUnfinishedEngineError ? "error" : "completed");

    const enginesObj: Record<string, EngineReviewResult[]> = {};
    const flatEngines: EngineReviewResult[] = [];
    for (const [engId, list] of resultsByEngineId.entries()) {
      enginesObj[engId] = list;
      flatEngines.push(...list);
    }

    const doneEvent: ReviewStreamEvent = {
      type: "done",
      scope: "mr",
      engines: flatEngines,
      synthesis: null,
      syntheses,
      skippedFiles,
    };
    await emitEvent(doneEvent);
    yield doneEvent;

    return {
      engines: enginesObj,
      syntheses,
      skippedFiles,
    };
  } catch (error) {
    syncCompletedPaths?.();
    if (isAbortError(error)) {
      const progress = persistProgress("cancelled");
      const cancelEvent: ReviewStreamEvent = {
        type: "cancelled",
        reviewedCount: progress.reviewedPaths.length,
        totalFiles: progress.totalFiles,
        remainingCount: progress.remainingCount,
        progress,
      };
      await emitEvent(cancelEvent);
      yield cancelEvent;
      throw error;
    }
    if (reviewedPathSet.size > 0 || (l2Started && options.store && headSha)) {
      persistProgress("error");
    }
    throw error;
  } finally {
    if (stageDir) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // ignore stage dir cleanup errors
      }
    }
  }
}

export async function reviewMr(
  options: ReviewMrOptions,
): Promise<ReviewMrOutput> {
  const iter = streamReviewMr(options);
  while (true) {
    const next = await iter.next();
    if (next.done) {
      return next.value;
    }
  }
}
