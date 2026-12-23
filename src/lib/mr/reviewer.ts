import { canUseRiskReview, markRiskConfig } from "./reviewer/risk-cache.js";
import { finalizeRiskProgress, pendingRiskInput, startRiskDeadline, validateRiskResume } from "./reviewer/risk-budget.js";
import { withReviewActivity, type ReviewReservation } from "./reviewer/activity.js";
import fs from "node:fs";
import path from "node:path";
import { defaultMrConfig, defaultMrFunnelConfig, type Config } from "../config.js";
import { BATON_DIR } from "../paths.js";
import { DEFAULT_ENGINE_TIMEOUT_MS, resolveAvailableEngines, type ResolvedReviewEngine } from "./engines.js";
import { getCachedMrSnapshot } from "./export.js";
import { syncMrReviewMarkdown, type MrMarkdownTarget, type MrReviewMarkdownMeta } from "./markdown.js";
import type { MrSecretsData, MrSecretsTarget } from "./secrets.js";
import { runPlannerStage } from "./reviewer/planner-stage.js";
import { runMrFunnelStage } from "./reviewer/funnel-stage.js";
import {
  buildCurrentMrReviewConfigSnapshot, computeMrCustomPromptHash, engineCacheFields,
  computeMrReviewDrift, isAbortError, isCodeRabbitPluginEngine, isEngineUsableForSynthesis,
  isSynthesizerProviderDisabled, reconcileIncrementalComments, throwIfAborted,
} from "./reviewer/helpers.js";
import { stageHolisticReviewDir } from "./reviewer/holistic.js";
import { runHolisticSynthesisStage } from "./reviewer/holistic-synthesis.js";
import { computeSynthesisInputsHash } from "./reviewer/merge.js";
import {
  countSynthesisCandidateFiles, loadPersistedReviewablesForSynthesis, preloadResumeEngineReviews,
  runMrCrossReviewStage, runMrLoadBalanceStage, summarizeEngineStageResults,
  type MrEngineStageOutcome,
} from "./reviewer/multi-engine.js";
import type { ReviewableMrFile, ReviewMrOptions, ReviewMrOutput, ReviewStreamEvent } from "./reviewer/types.js";
import type {
  EngineReviewResult, MrFunnelConfig, MrReviewComment, MrReviewProgress, MrReviewProgressStatus,
  SynthesizedReviewResult,
} from "./types.js";
import { parseMrUrl } from "./url.js";

export { CONTEXT_CHARS, HOLISTIC_CLUSTER_DIFF_BUDGET, INPUT_BYTES, MAX_HUNKS_PER_BATCH, RISK_ORDER } from "./reviewer/types.js";

export type {
  BuildHunkBatchesOptions, HunkBatchItem, ReviewMrFileOptions, ReviewMrFileOutput, ReviewMrOptions,
  ReviewMrOutput, ReviewStreamEvent,
} from "./reviewer/types.js";

export {
  DEFAULT_MR_CUSTOM_PROMPT, HOLISTIC_REVIEW_SYSTEM_PROMPT, HOLISTIC_SYNTHESIS_SYSTEM_PROMPT,
  REVIEW_SYSTEM_PROMPT, SYNTHESIS_SYSTEM_PROMPT, appendCustomReviewPrompt, resolveMrCustomPrompt,
} from "./reviewer/prompts.js";

export {
  buildCurrentMrReviewConfigSnapshot, buildReviewResponseSchema, computeMrCustomPromptHash,
  computeMrReviewDrift,
} from "./reviewer/helpers.js";

export { buildHunkBatches, computeSynthesisInputsHash, mergePartResults } from "./reviewer/merge.js";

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

function resolveStreamMarkdownMeta(options: ReviewMrOptions): MrReviewMarkdownMeta | null {
  const cached = getCachedMrSnapshot(options.canonicalUrl)?.snapshot;
  if (cached) {
    return {
      canonicalUrl: cached.canonicalUrl, platform: cached.platform, host: cached.host,
      projectPath: cached.projectPath, iid: cached.iid, webUrl: cached.webUrl,
      title: options.title || cached.title,
      baseSha: options.baseSha || cached.base.sha,
      headSha: options.headSha || cached.head.sha,
    };
  }
  const history = options.store?.getHistory(options.canonicalUrl);
  if (history) {
    return {
      canonicalUrl: history.canonicalUrl, platform: history.platform, host: history.host,
      projectPath: history.projectPath, iid: history.iid, webUrl: history.canonicalUrl,
      title: options.title || history.title,
      baseSha: options.baseSha || history.baseSha,
      headSha: options.headSha || history.headSha,
    };
  }
  try {
    const parsed = parseMrUrl(options.canonicalUrl);
    return {
      canonicalUrl: parsed.canonicalUrl, platform: parsed.platform, host: parsed.host,
      projectPath: parsed.projectPath, iid: parsed.iid, webUrl: parsed.webUrl,
      ...(options.title ? { title: options.title } : {}),
      baseSha: options.baseSha, headSha: options.headSha,
    };
  } catch {
    return null;
  }
}

function resolveStreamMarkdownTarget(options: ReviewMrOptions): MrMarkdownTarget | null {
  if (options.env) return { env: options.env };
  const dbPath = options.store?.dbPath;
  if (!dbPath) return null;
  const dbDir = path.dirname(dbPath);
  return path.basename(dbDir) === BATON_DIR ? { homeDir: path.dirname(dbDir) } : null;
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
const runWithActivity = withReviewActivity(streamReviewMrUnlocked);
export async function* streamReviewMr(options: ReviewMrOptions, reservation?: ReviewReservation) {
  if (options.riskReview !== true) return yield* runWithActivity(options, reservation);
  const deadline = startRiskDeadline(options);
  try {
    const run = withReviewActivity(opts => streamReviewMrUnlocked(opts, deadline));
    return yield* run(deadline.options, reservation);
  } finally {
    deadline.close();
  }
}
async function* streamReviewMrUnlocked(
  options: ReviewMrOptions, deadline?: ReturnType<typeof startRiskDeadline>,
): AsyncGenerator<ReviewStreamEvent, ReviewMrOutput, void> {
  const mrConfig = options.config.mr ?? defaultMrConfig();
  const { byId, targetEngines } = resolveTargetReviewEngines(options.config, options.secrets, options.engineIds);
  if (options.riskReview === true) {
    const synthesis = (options.synthesisOnly || mrConfig.mode === "cross_review") && mrConfig.synthesizer_enabled
      ? byId.get(mrConfig.synthesizer_engine_id) : undefined;
    options = canUseRiskReview(synthesis ? [...targetEngines, synthesis] : targetEngines)
      ? { ...options, config: markRiskConfig(options.config) }
      : { ...options, riskReview: false };
  }
  const timeoutMs = mrConfig.timeout_sec * 1000 || DEFAULT_ENGINE_TIMEOUT_MS;
  const idleTimeoutMs =
    timeoutMs < 10_000 ? timeoutMs : Math.max(timeoutMs, 600_000);
  const totalTimeoutMs =
    timeoutMs < 10_000 ? timeoutMs : Math.max(timeoutMs * 4, 1_200_000);

  let incomplete = false;
  const incompleteEngines = new Set<string>();
  const emitEvent = async (event: ReviewStreamEvent) => {
    if (event.type === "synthesis_awaiting_confirmation" || event.type === "synthesis_error") incomplete = true;
    if (event.type === "engine_error" || event.type === "engine_skipped") incompleteEngines.add(event.engineId);
    if (event.type === "engine_retry") incompleteEngines.delete(event.engineId);
    await options.onEvent?.(event);
    if (event.type !== "cancelled" && event.type !== "done") deadline?.check();
  };

  const { canonicalUrl: mrKey, headSha } = options;
  const isSynthesisOnly = options.synthesisOnly === true;
  const isResume = !isSynthesisOnly && options.resume === true;
  const isIncremental = !isSynthesisOnly && options.incremental === true && !isResume;
  const isFullForce =
    !isSynthesisOnly && options.forceRefresh === true && !isResume && !isIncremental;
  let stageOptions: ReviewMrOptions =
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
  if (options.store && !isSynthesisOnly) {
    if (isResume) {
      priorReviewedPaths =
        options.store.getMrReviewProgress(mrKey, headSha)?.reviewedPaths ?? [];
    } else if (!options.signal?.aborted) {
      options.store.clearMrReviewProgress(mrKey);
      if (isFullForce) {
        options.store.clearSuccessfulReview(mrKey);
        options.store.deleteEngineReviews({ canonicalUrl: mrKey });
        options.store.deleteSyntheses({ canonicalUrl: mrKey });
        options.store.retainTriagesByFingerprint(mrKey, []);
      }
    }
  }
  let reviewedPathSet = new Set(priorReviewedPaths);
  let progressStarted = false;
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
      ...(options.riskReview === true ? { riskReview: true } : {}),
      ...(status === "cancelled" && deadline?.expired() ? { reason: "deadline" } : {}),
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
  if (!isSynthesisOnly && targetEngines.length === 0 && !isFunnelEnabled(funnelConfig)) {
    throw new Error("No review engines enabled");
  }

  try {
    deadline?.check();
    throwIfAborted(options.signal);
    if (options.riskReview && !isSynthesisOnly) {
      const event: ReviewStreamEvent = { ...options.riskBudget!, type: "risk_progress", phase: "initial", completed: 0, total: totalL2Files };
      await emitEvent(event);
      yield event;
      deadline?.check();
    }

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

    const currentCustomPromptHash = computeMrCustomPromptHash(mrConfig.custom_prompt);
    const synthesisEnabledForRun =
      (isSynthesisOnly || mrConfig.mode === "cross_review") &&
      mrConfig.synthesizer_enabled &&
      !isSynthesizerProviderDisabled(
        options.config,
        mrConfig.synthesizer_engine_id,
        byId,
      );

    let reviewables: ReviewableMrFile[];
    let skippedFiles: string[];
    const resultsByPath = new Map<string, Map<string, EngineReviewResult>>();
    const resultsByEngineId = new Map<string, EngineReviewResult[]>();
    const synthesesByPath = new Map<string, SynthesizedReviewResult>();
    let syntheses: SynthesizedReviewResult[] = [];
    let l2Reviewables: ReviewableMrFile[] = [];
    const erroredEngineIds = new Set<string>();
    let hasUnfinishedEngineError = false;
    let finalProgress: MrReviewProgress | undefined;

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

    const runSynthesis = () =>
      runHolisticSynthesisStage({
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
    let skippedPathSet = new Set<string>();

    if (isSynthesisOnly) {
      const loaded = loadPersistedReviewablesForSynthesis({
        options: stageOptions,
        candidateFiles,
        byId,
        targetEngines,
      });
      reviewables = loaded.reviewables;
      skippedFiles = loaded.skippedFiles;
      skippedPathSet = new Set(skippedFiles);
      for (const [p, map] of loaded.resultsByPath) resultsByPath.set(p, map);
      for (const [engId, list] of loaded.resultsByEngineId) resultsByEngineId.set(engId, list);
      totalL2Files = reviewables.length;
      if (!options.riskReview) stageOptions = { ...stageOptions, reviewPlan: yield* runPlannerStage({ options: stageOptions, funnelConfig, reviewables, emitEvent }) };
      if (reviewables.length > 0 && synthesisEnabledForRun) {
        syntheses = yield* runSynthesis();
      }
      finalProgress = options.store?.getMrReviewProgress(mrKey, headSha) ?? undefined;
    } else {
      const funnelOut = yield* runMrFunnelStage({
        options: stageOptions,
        funnelConfig,
        timeoutMs,
        emitEvent,
        onReviewables(files) {
          const paths = new Set(files.map(item => item.file.path));
          totalL2Files = files.length;
          reviewedPathSet = new Set(priorReviewedPaths.filter(path => paths.has(path)));
          progressStarted = files.length > 0 && targetEngines.length > 0;
          if (progressStarted) persistProgress("in_progress");
        },
      });
      reviewables = funnelOut.reviewables;
      skippedFiles = funnelOut.skippedFiles;
      skippedPathSet = new Set(skippedFiles);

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

        const delReview = (row: (typeof existingReviews)[number]) =>
          options.store!.deleteEngineReviews({
            canonicalUrl: mrKey,
            path: row.path,
            fingerprint: row.fingerprint,
            isLfs: row.isLfs,
            engineId: row.engineId,
          });
        const delSynth = (row: (typeof existingSyntheses)[number]) =>
          options.store!.deleteSyntheses({
            canonicalUrl: mrKey,
            path: row.path,
            fingerprint: row.fingerprint,
            isLfs: row.isLfs,
          });

        for (const row of existingReviews) {
          if (skippedPathSet.has(row.path)) {
            delReview(row);
            removedPathSet.add(row.path);
            continue;
          }
          const activeEngine = activeEngineById.get(row.engineId);
          if (!activeEngine) {
            delReview(row);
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
            (row.promptHash ?? "") !== engineCacheFields(options.config, activeEngine, currentCustomPromptHash).promptHash;

          if (fpMismatch || modelMismatch || promptMismatch) {
            delReview(row);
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
              delSynth(row);
              removedPathSet.add(row.path);
              continue;
            }
            const keptForPath = keptReviewsByPath.get(row.path) ?? [];
            const expectedInputsHash = synthesizer
              ? computeSynthesisInputsHash(synthesizer.id, keptForPath, {
                  synthesizerModel: expectedSynthModel,
                  customPromptHash: engineCacheFields(options.config, synthesizer, currentCustomPromptHash).promptHash,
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
              delSynth(row);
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

      stageOptions = { ...stageOptions, reviewPlan: funnelOut.plan };
      deadline?.check();
      l2Reviewables = reviewables;

      for (const item of reviewables) {
        resultsByPath.set(item.file.path, new Map());
      }
      const usableEngines = targetEngines.filter((e) => e.available);
      const errorByEngineId = new Map<string, string>();
      const skippedEngineIds = new Set<string>();
      let stageOutcome: MrEngineStageOutcome | undefined;

      if (reviewables.length > 0 && targetEngines.length > 0) {
        if (isResume) {
          preloadResumeEngineReviews({
            options: stageOptions,
            reviewables,
            reviewedPathSet,
            targetEngines,
            customPromptHash: currentCustomPromptHash,
            resultsByPath,
            resultsByEngineId,
          });
        }

        const isFileComplete = (filePath: string): boolean => {
          const perEngine = resultsByPath.get(filePath);
          if (!perEngine || perEngine.size === 0) return false;
          if (options.riskReview && [...perEngine.values()].some(pendingRiskInput)) return false;
          if (mrConfig.mode === "load_balance") {
            for (const res of perEngine.values()) {
              if (!res.error) return true;
            }
            return false;
          }
          if (options.riskReview) return targetEngines.every(e => {
            const result = perEngine.get(e.id);
            return result && !result.error;
          });
          const activeRequired = usableEngines.filter(
            (e) => !erroredEngineIds.has(e.id) && !skippedEngineIds.has(e.id),
          );
          if (activeRequired.length === 0) return false;
          return activeRequired.every((e) => {
            const res = perEngine.get(e.id);
            return Boolean(res && !res.error);
          });
        };

        if (isResume) {
          if (options.riskReview) {
            validateRiskResume(reviewedPathSet, isFileComplete, resultsByPath, resultsByEngineId);
            persistProgress("in_progress");
          }
          l2Reviewables = reviewables.filter(item => !reviewedPathSet.has(item.file.path));
        }
        syncCompletedPaths = () => {
          for (const item of l2Reviewables) {
            const p = item.file.path;
            if (!reviewedPathSet.has(p) && isFileComplete(p)) {
              reviewedPathSet.add(p);
            }
          }
        };

        const trackAndEmitEvent = async (event: ReviewStreamEvent) => {
          if (event.type === "engine_retry") {
            erroredEngineIds.delete(event.engineId);
            errorByEngineId.delete(event.engineId);
            skippedEngineIds.delete(event.engineId);
          } else if (event.type === "engine_error") {
            erroredEngineIds.add(event.engineId);
            errorByEngineId.set(event.engineId, event.error);
            skippedEngineIds.delete(event.engineId);
          } else if (event.type === "engine_skipped") {
            if (!erroredEngineIds.has(event.engineId)) {
              skippedEngineIds.add(event.engineId);
            }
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
          const l2StageParams = {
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
          };
          stageOutcome =
            mrConfig.mode === "load_balance"
              ? yield* runMrLoadBalanceStage(l2StageParams)
              : yield* runMrCrossReviewStage(l2StageParams);
        }

        deadline?.check();
        throwIfAborted(options.signal);

        const { failedEngines, succeededEngines } = summarizeEngineStageResults({
          targetEngines,
          reviewables,
          resultsByPath,
          stageOutcome,
          errorByEngineId,
          skippedEngineIds,
          treatUnstartedAsSucceeded: l2Reviewables.length === 0,
        });

        if (synthesisEnabledForRun) {
          const synthesizer = byId.get(mrConfig.synthesizer_engine_id);
          const candidateFilesCount =
            failedEngines.length > 0 &&
            !(options.riskReview && failedEngines.every(e => e.error.startsWith("初审未返回 "))) &&
            synthesizer &&
            isEngineUsableForSynthesis(synthesizer)
              ? countSynthesisCandidateFiles({
                  options: stageOptions,
                  synthesizer,
                  reviewables,
                  resultsByPath,
                  customPromptHash: currentCustomPromptHash,
                })
              : 0;
          if (candidateFilesCount > 0 && synthesizer) {
            const confirmEv: ReviewStreamEvent = {
              type: "synthesis_awaiting_confirmation",
              synthesizerEngineId: synthesizer.id,
              synthesizerName: synthesizer.name,
              candidateFiles: candidateFilesCount,
              failedEngines,
              succeededEngines,
            };
            await emitEvent(confirmEv);
            yield confirmEv;
          } else {
            syntheses = yield* runSynthesis();
          }
        }

        syncCompletedPaths();
      }

      hasUnfinishedEngineError =
        reviewables.length > 0 &&
        targetEngines.length > 0 &&
        l2Reviewables.length > 0 &&
        (erroredEngineIds.size > 0 || skippedEngineIds.size > 0) &&
        (options.retryEngineId !== undefined || reviewedPathSet.size < totalL2Files);
      deadline?.check(reviewedPathSet.size < totalL2Files);
      if (!options.riskReview && (reviewables.length === 0 || targetEngines.length > 0)) {
        finalProgress = persistProgress(hasUnfinishedEngineError ? "error" : "completed");
      }
    }
    if (options.riskReview) {
      deadline?.check();
      finalProgress = finalizeRiskProgress({
        options, files: reviewables, engineIds: targetEngines.map(e => e.id), results: resultsByPath,
        syntheses: synthesesByPath, synthesisEnabled: synthesisEnabledForRun, previous: finalProgress,
        synthesisFailed: incomplete, engineFailed: incompleteEngines.size > 0 || hasUnfinishedEngineError,
      });
      hasUnfinishedEngineError = finalProgress.status !== "completed";
      if (headSha) options.store?.upsertMrReviewProgress(mrKey, finalProgress);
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
    deadline?.check();
    const currentSnapshot = buildCurrentMrReviewConfigSnapshot(
      options.config, options.secrets ?? (options.env ? { env: options.env } : undefined),
    );
    const coversAllFiles =
      !targetPathSet || options.files.every((f) => targetPathSet.has(f.path));
    const reviewConfigSnapshot =
      !isSynthesisOnly && options.store && !hasUnfinishedEngineError && coversAllFiles
        ? options.store.saveMrReviewConfigSnapshot(mrKey, currentSnapshot)
        : currentSnapshot;

    const enginesObj: Record<string, EngineReviewResult[]> = {};
    const flatEngines: EngineReviewResult[] = [];
    for (const [engId, list] of resultsByEngineId.entries()) {
      enginesObj[engId] = list;
      flatEngines.push(...list);
    }

    deadline?.check();
    if (coversAllFiles && !isSynthesisOnly && !incomplete && incompleteEngines.size === 0 && !options.signal?.aborted &&
        finalProgress?.status === "completed" && !options.engineIds?.length) {
      options.store?.saveSuccessfulReview(mrKey, headSha);
    }
    const doneEvent: ReviewStreamEvent = {
      type: "done",
      scope: "mr",
      engines: flatEngines,
      synthesis: null,
      syntheses,
      skippedFiles,
      ...(syncedComments !== undefined ? { comments: syncedComments, prunedCommentIds: syncedPrunedCommentIds } : {}),
      ...(syncedMarkdownPath ? { markdownPath: syncedMarkdownPath } : {}),
      ...(finalProgress ? { progress: finalProgress } : {}),
      reviewConfigSnapshot,
    };
    await emitEvent(doneEvent);
    yield doneEvent;

    return { engines: enginesObj, syntheses, skippedFiles };
  } catch (error) {
    syncCompletedPaths?.();
    if (isAbortError(error) || (deadline && options.signal?.aborted)) {
      const progress = isSynthesisOnly
        ? (options.store?.getMrReviewProgress(mrKey, headSha) ??
          buildProgress("cancelled"))
        : persistProgress("cancelled");
      const cancelEvent: ReviewStreamEvent = {
        type: "cancelled",
        ...(deadline?.expired() ? { reason: "deadline" } : {}),
        reviewedCount: progress.reviewedPaths.length,
        totalFiles: progress.totalFiles,
        remainingCount: progress.remainingCount,
        progress,
      };
      await emitEvent(cancelEvent);
      yield cancelEvent;
      if (deadline) throwIfAborted(options.signal);
      throw error;
    }
    if (reviewedPathSet.size > 0 || (progressStarted && options.store && headSha)) {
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
export async function reviewMr(options: ReviewMrOptions, reservation?: ReviewReservation): Promise<ReviewMrOutput> {
  const iter = streamReviewMr(options, reservation);
  for (;;) {
    const next = await iter.next();
    if (next.done) return next.value;
  }
}
