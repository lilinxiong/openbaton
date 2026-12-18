import fs from "node:fs";
import path from "node:path";
import { defaultMrConfig, defaultMrFunnelConfig, type Config } from "../config.js";
import { BATON_DIR } from "../paths.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  resolveAvailableEngines,
  type ResolvedReviewEngine,
} from "./engines.js";
import { getCachedMrSnapshot } from "./export.js";
import {
  syncMrReviewMarkdown,
  type MrMarkdownTarget,
  type MrReviewMarkdownMeta,
} from "./markdown.js";
import type { MrSecretsData, MrSecretsTarget } from "./secrets.js";
import { runMrFunnelStage } from "./reviewer/funnel-stage.js";
import {
  buildCurrentMrReviewConfigSnapshot,
  computeMrCustomPromptHash,
  computeMrReviewDrift,
  isAbortError,
  isCodeRabbitPluginEngine,
  isSynthesizerProviderDisabled,
  reconcileIncrementalComments,
  throwIfAborted,
} from "./reviewer/helpers.js";
import { stageHolisticReviewDir } from "./reviewer/holistic.js";
import { runHolisticSynthesisStage } from "./reviewer/holistic-synthesis.js";
import { computeSynthesisInputsHash } from "./reviewer/merge.js";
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
  MrReviewComment,
  MrReviewProgress,
  MrReviewProgressStatus,
  SynthesizedReviewResult,
} from "./types.js";
import { parseMrUrl } from "./url.js";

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

export {
  buildCurrentMrReviewConfigSnapshot,
  buildReviewResponseSchema,
  computeMrCustomPromptHash,
  computeMrReviewDrift,
} from "./reviewer/helpers.js";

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

function resolveStreamMarkdownMeta(
  options: ReviewMrOptions,
): MrReviewMarkdownMeta | null {
  const cached = getCachedMrSnapshot(options.canonicalUrl)?.snapshot;
  if (cached) {
    return {
      canonicalUrl: cached.canonicalUrl,
      platform: cached.platform,
      host: cached.host,
      projectPath: cached.projectPath,
      iid: cached.iid,
      title: options.title || cached.title,
      webUrl: cached.webUrl,
      baseSha: options.baseSha || cached.base.sha,
      headSha: options.headSha || cached.head.sha,
    };
  }
  const history = options.store?.getHistory(options.canonicalUrl);
  if (history) {
    return {
      canonicalUrl: history.canonicalUrl,
      platform: history.platform,
      host: history.host,
      projectPath: history.projectPath,
      iid: history.iid,
      title: options.title || history.title,
      webUrl: history.canonicalUrl,
      baseSha: options.baseSha || history.baseSha,
      headSha: options.headSha || history.headSha,
    };
  }
  try {
    const parsed = parseMrUrl(options.canonicalUrl);
    return {
      canonicalUrl: parsed.canonicalUrl,
      platform: parsed.platform,
      host: parsed.host,
      projectPath: parsed.projectPath,
      iid: parsed.iid,
      ...(options.title ? { title: options.title } : {}),
      webUrl: parsed.webUrl,
      baseSha: options.baseSha,
      headSha: options.headSha,
    };
  } catch {
    return null;
  }
}

function resolveStreamMarkdownTarget(
  options: ReviewMrOptions,
): MrMarkdownTarget | null {
  if (options.env) {
    return { env: options.env };
  }
  const dbPath = options.store?.dbPath;
  if (!dbPath) return null;
  const dbDir = path.dirname(dbPath);
  if (path.basename(dbDir) === BATON_DIR) {
    return { homeDir: path.dirname(dbDir) };
  }
  return null;
}

function syncMrMarkdownIfPossible(
  options: ReviewMrOptions,
  comments: readonly MrReviewComment[],
): string | undefined {
  const meta = resolveStreamMarkdownMeta(options);
  const target = resolveStreamMarkdownTarget(options);
  if (!meta || !target) return undefined;
  return syncMrReviewMarkdown(meta, comments, target);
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
  const isIncremental = options.incremental === true && !isResume;
  const isFullForce = options.forceRefresh === true && !isResume && !isIncremental;
  const stageOptions: ReviewMrOptions =
    isIncremental && options.forceRefresh
      ? { ...options, forceRefresh: false }
      : options;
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
      if (isFullForce) {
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
  let syncedComments: MrReviewComment[] | undefined;
  let syncedMarkdownPath: string | undefined;
  let syncedPrunedCommentIds: string[] = [];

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

    if (isFullForce && options.store) {
      syncedPrunedCommentIds = options.store.deleteAllMrComments(mrKey);
      syncedComments = [];
      syncedMarkdownPath = syncMrMarkdownIfPossible(options, []);
      const commentsSyncedEv: ReviewStreamEvent = {
        type: "comments_synced",
        comments: [],
        ...(syncedMarkdownPath ? { markdownPath: syncedMarkdownPath } : {}),
        prunedCommentIds: syncedPrunedCommentIds,
      };
      await emitEvent(commentsSyncedEv);
      yield commentsSyncedEv;
    }

    const { reviewables, skippedFiles } = yield* runMrFunnelStage({
      options: stageOptions,
      funnelConfig,
      timeoutMs,
      emitEvent,
    });

    const skippedPathSet = new Set(skippedFiles);
    const currentCustomPromptHash = computeMrCustomPromptHash(
      mrConfig.custom_prompt,
    );
    const synthesisEnabledForRun =
      mrConfig.mode === "cross_review" &&
      mrConfig.synthesizer_enabled &&
      !isSynthesizerProviderDisabled(
        options.config,
        mrConfig.synthesizer_engine_id,
        byId,
      );

    if (isIncremental && options.store) {
      const reviewableByPath = new Map(
        reviewables.map((item) => [item.file.path, item]),
      );
      const activeEngineById = new Map(targetEngines.map((e) => [e.id, e]));
      const existingReviews = options.store.listEngineReviews({
        canonicalUrl: mrKey,
      });
      const existingSyntheses = options.store.listSyntheses({
        canonicalUrl: mrKey,
      });

      const removedPathSet = new Set<string>();
      const removedEngineIdSet = new Set<string>();
      const keptReviewsByPath = new Map<string, EngineReviewResult[]>();
      let clearedSynthesis = false;

      for (const row of existingReviews) {
        if (skippedPathSet.has(row.path)) {
          options.store.deleteEngineReviews({
            canonicalUrl: mrKey,
            path: row.path,
            fingerprint: row.fingerprint,
            isLfs: row.isLfs,
            engineId: row.engineId,
          });
          removedPathSet.add(row.path);
          continue;
        }
        const activeEngine = activeEngineById.get(row.engineId);
        if (!activeEngine) {
          options.store.deleteEngineReviews({
            canonicalUrl: mrKey,
            path: row.path,
            fingerprint: row.fingerprint,
            isLfs: row.isLfs,
            engineId: row.engineId,
          });
          removedEngineIdSet.add(row.engineId);
          continue;
        }
        const expectedReviewable = reviewableByPath.get(row.path);
        const expectedModel = (
          activeEngine.candidateModels[0] ??
          activeEngine.model ??
          ""
        ).trim();
        const fpMismatch =
          expectedReviewable !== undefined &&
          row.fingerprint !== expectedReviewable.fingerprint;
        const modelMismatch =
          expectedModel !== "" && row.model !== expectedModel;
        const promptMismatch =
          !isCodeRabbitPluginEngine(activeEngine) &&
          (row.promptHash ?? "") !== currentCustomPromptHash;

        if (fpMismatch || modelMismatch || promptMismatch) {
          options.store.deleteEngineReviews({
            canonicalUrl: mrKey,
            path: row.path,
            fingerprint: row.fingerprint,
            isLfs: row.isLfs,
            engineId: row.engineId,
          });
          removedEngineIdSet.add(row.engineId);
          continue;
        }

        if (!row.result.error) {
          const list = keptReviewsByPath.get(row.path) ?? [];
          list.push(row.result);
          keptReviewsByPath.set(row.path, list);
        }
      }

      if (!synthesisEnabledForRun) {
        if (existingSyntheses.length > 0) {
          for (const row of existingSyntheses) {
            if (skippedPathSet.has(row.path)) {
              removedPathSet.add(row.path);
            }
          }
          options.store.deleteSyntheses({ canonicalUrl: mrKey });
          clearedSynthesis = true;
        }
      } else {
        const synthesizer = byId.get(mrConfig.synthesizer_engine_id);
        const expectedSynthModel =
          (synthesizer?.candidateModels[0] ?? synthesizer?.model ?? "").trim() ||
          null;
        for (const row of existingSyntheses) {
          if (skippedPathSet.has(row.path)) {
            options.store.deleteSyntheses({
              canonicalUrl: mrKey,
              path: row.path,
              fingerprint: row.fingerprint,
              isLfs: row.isLfs,
            });
            removedPathSet.add(row.path);
            continue;
          }
          const keptForPath = keptReviewsByPath.get(row.path) ?? [];
          const expectedInputsHash = synthesizer
            ? computeSynthesisInputsHash(synthesizer.id, keptForPath, {
                synthesizerModel: expectedSynthModel,
                customPromptHash: currentCustomPromptHash,
              })
            : "";
          const synthMismatch =
            !synthesizer ||
            keptForPath.length === 0 ||
            row.synthesizerId !== synthesizer.id ||
            (expectedSynthModel !== null &&
              row.result.model !== expectedSynthModel) ||
            row.inputsHash !== expectedInputsHash;
          if (synthMismatch) {
            options.store.deleteSyntheses({
              canonicalUrl: mrKey,
              path: row.path,
              fingerprint: row.fingerprint,
              isLfs: row.isLfs,
            });
            clearedSynthesis = true;
          }
        }
      }

      const prunedEvent: ReviewStreamEvent = {
        type: "reviews_pruned",
        removedPaths: [...removedPathSet].sort((a, b) => a.localeCompare(b)),
        removedEngineIds: [...removedEngineIdSet].sort((a, b) =>
          a.localeCompare(b),
        ),
        clearedSynthesis,
      };
      await emitEvent(prunedEvent);
      yield prunedEvent;
    }

    const allReviewablePathSet = new Set(reviewables.map((r) => r.file.path));
    totalL2Files = reviewables.length;
    reviewedPathSet = new Set(
      priorReviewedPaths.filter((p) => allReviewablePathSet.has(p)),
    );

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
    const usableEngines = targetEngines.filter((e) => e.available);
    const erroredEngineIds = new Set<string>();
    const synthesesByPath = new Map<string, SynthesizedReviewResult>();
    let syntheses: SynthesizedReviewResult[] = [];

    if (reviewables.length > 0 && targetEngines.length > 0) {
      if (isResume && options.store && reviewedPathSet.size > 0) {
        for (const item of reviewables) {
          if (!reviewedPathSet.has(item.file.path)) continue;
          for (const engine of targetEngines) {
            const expectedModel = (
              engine.candidateModels[0] ??
              engine.model ??
              ""
            ).trim();
            const cached = options.store.getEngineReview({
              canonicalUrl: mrKey,
              path: item.file.path,
              fingerprint: item.fingerprint,
              isLfs: item.isLfs,
              engineId: engine.id,
              ...(expectedModel ? { expectedModel } : {}),
              ...(!isCodeRabbitPluginEngine(engine)
                ? { promptHash: currentCustomPromptHash, allowUnsetPromptHash: true }
                : {}),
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

      const isFileComplete = (filePath: string): boolean => {
        const perEngine = resultsByPath.get(filePath);
        if (!perEngine || perEngine.size === 0) return false;
        if (mrConfig.mode === "load_balance") {
          for (const res of perEngine.values()) {
            if (!res.error) return true;
          }
          return false;
        }
        const activeRequired = usableEngines.filter(
          (e) => !erroredEngineIds.has(e.id),
        );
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
            options: stageOptions,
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
            options: stageOptions,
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

      const trackAndEmitSynthesisEvent = async (event: ReviewStreamEvent) => {
        if (
          (event.type === "synthesis_cached" ||
            event.type === "synthesis_file_done") &&
          event.path
        ) {
          synthesesByPath.set(event.path, event.result);
        }
        await emitEvent(event);
      };

      if (synthesisEnabledForRun) {
        syntheses = yield* runHolisticSynthesisStage({
          options: stageOptions,
          synthesizerEngineId: mrConfig.synthesizer_engine_id,
          byId,
          reviewables,
          resultsByPath,
          ensureStageDir,
          timeoutMs,
          idleTimeoutMs,
          totalTimeoutMs,
          emitEvent: trackAndEmitSynthesisEvent,
        });
      }

      syncCompletedPaths();
    }

    const hasUnfinishedEngineError =
      reviewables.length > 0 &&
      targetEngines.length > 0 &&
      l2Reviewables.length > 0 &&
      erroredEngineIds.size > 0 &&
      reviewedPathSet.size < totalL2Files;
    if (reviewables.length === 0 || targetEngines.length > 0) {
      persistProgress(hasUnfinishedEngineError ? "error" : "completed");
    }

    if (isIncremental && options.store) {
      if (synthesisEnabledForRun) {
        for (const row of options.store.listSyntheses({ canonicalUrl: mrKey })) {
          if (!synthesesByPath.has(row.path)) {
            synthesesByPath.set(row.path, row.result);
          }
        }
      }
      const existingComments = options.store.listMrComments(mrKey);
      const { remainingComments, prunedCommentIds } =
        reconcileIncrementalComments({
          comments: existingComments,
          skippedPathSet,
          targetEngines,
          resultsByPath,
          synthesesByPath,
          synthesisEnabled: synthesisEnabledForRun,
        });
      if (prunedCommentIds.length > 0) {
        options.store.deleteMrComments(mrKey, prunedCommentIds);
        syncedMarkdownPath = syncMrMarkdownIfPossible(options, remainingComments);
      }
      syncedComments = remainingComments;
      syncedPrunedCommentIds = prunedCommentIds;
      const commentsSyncedEv: ReviewStreamEvent = {
        type: "comments_synced",
        comments: remainingComments,
        ...(syncedMarkdownPath ? { markdownPath: syncedMarkdownPath } : {}),
        prunedCommentIds,
      };
      await emitEvent(commentsSyncedEv);
      yield commentsSyncedEv;
    }

    const currentSnapshot = buildCurrentMrReviewConfigSnapshot(
      options.config,
      options.secrets ?? (options.env ? { env: options.env } : undefined),
    );
    const coversAllFiles =
      !targetPathSet || options.files.every((f) => targetPathSet.has(f.path));
    const reviewConfigSnapshot =
      options.store && !hasUnfinishedEngineError && coversAllFiles
        ? options.store.saveMrReviewConfigSnapshot(mrKey, currentSnapshot)
        : currentSnapshot;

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
      ...(syncedComments !== undefined ? { comments: syncedComments } : {}),
      ...(syncedMarkdownPath ? { markdownPath: syncedMarkdownPath } : {}),
      ...(syncedComments !== undefined
        ? { prunedCommentIds: syncedPrunedCommentIds }
        : {}),
      reviewConfigSnapshot,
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
