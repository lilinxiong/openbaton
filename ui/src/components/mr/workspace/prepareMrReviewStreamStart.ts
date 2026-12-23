import { batch } from "@preact/signals";
import type { FileTriageEntry, MrConfigResponse, MrFileDiff, MrSnapshot, ReviewRisk } from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { isTrivialMoveFile, parseUnifiedDiffHunks } from "../diffUtils";
import { isFileReviewCovered } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";
import { summarizeEngineRiskMap, syncEngineItemsIntoRiskMap } from "./reviewStreamMerge";
import type { MrSessionEngineProgress } from "./types";

export interface StartReviewStreamOptions {
  riskReview?: true;
  scope: "mr" | "file";
  targetPaths: string[];
  singleFile?: MrFileDiff;
  priorityPath?: string;
  force?: boolean;
  forceSynthesis?: boolean;
  incremental?: boolean;
  resume?: boolean;
  retryPlanner?: boolean;
  retryEngineId?: string;
}

/** Resets or initializes MR workspace signals before starting a review stream. */
export function prepareMrReviewStreamStart(
  store: MrWorkspaceStore,
  snap: MrSnapshot,
  cfg: MrConfigResponse,
  opts: StartReviewStreamOptions,
  reviewId: string,
): {
  isLoadBalance: boolean;
  targetSet: Set<string>;
  seenFindingKeysByEngine: Map<string, Map<string, ReviewRisk>>;
} {
  const enabledEngines = cfg.engines.filter((e) => e.enabled);
  const previousSession = store.mrReviewSession.peek();
  const enabledIdSet = new Set(enabledEngines.map((e) => e.id));
  const isIncremental = opts.scope === "mr" && Boolean(opts.incremental);
  const isFullForceReset =
    opts.scope === "mr" && Boolean(opts.force) && !opts.resume && !isIncremental;
  const drift = isIncremental ? store.reviewDrift.peek() : null;
  const shouldClearTriageOnIncremental = Boolean(
    isIncremental &&
      drift &&
      (drift.willRerunL0 || drift.willRerunL1 || drift.changes.includes("l1_toggled")),
  );
  const resetTriages = isFullForceReset || shouldClearTriageOnIncremental;
  const isLoadBalance = cfg.config.mode === "load_balance";
  const targetSet = new Set(opts.targetPaths);
  const skippedByTriage = new Set<string>();
  const triages = resetTriages
    ? new Map<string, FileTriageEntry>()
    : store.triageByPath.peek();
  if (opts.scope === "mr") {
    for (const f of snap.files) {
      if (
        isTrivialMoveFile(f) ||
        parseUnifiedDiffHunks(f.patch).length === 0 ||
        triages.get(f.path)?.skipDeepCr
      ) {
        skippedByTriage.add(f.path);
      }
    }
  }

  const isEngineInvalidated = (engineId: string): boolean => {
    if (opts.force) return true;
    if (!isIncremental || !drift) return false;
    if (drift.changes.includes("custom_prompt_changed")) return true;
    if (drift.changedModelEngineIds.includes(engineId)) return true;
    return false;
  };
  const clearAllSynthesis = Boolean(
    isFullForceReset ||
      (isIncremental &&
        (!cfg.config.synthesizer_enabled ||
          isLoadBalance ||
          drift?.willRerunSynthesis ||
          drift?.changes.includes("synthesis_changed"))),
  );

  const prevProgress = store.reviewProgress.peek();
  const hasMatchingProgress = Boolean(
    opts.scope === "mr" &&
      opts.resume &&
      prevProgress &&
      prevProgress.headSha === snap.head.sha,
  );
  const pendingPaths = new Set(opts.riskReview && hasMatchingProgress ? prevProgress?.pendingPaths : []);
  const resumedPathSet = new Set<string>(
    hasMatchingProgress && prevProgress ? prevProgress.reviewedPaths : [],
  );

  const seenFindingKeysByEngine = new Map<string, Map<string, ReviewRisk>>();
  if (opts.scope === "mr" && opts.resume && hasMatchingProgress) {
    const currentReviews = store.reviewsByPath.peek();
    for (const p of resumedPathSet) {
      const st = currentReviews[p];
      if (!st) continue;
      for (const es of st.engineStates) {
        if (!es.result || es.result.error) continue;
        syncEngineItemsIntoRiskMap(seenFindingKeysByEngine, es.engineId, p, es.result.items, true);
      }
    }
  } else if (isIncremental || opts.retryEngineId) {
    const currentReviews = store.reviewsByPath.peek();
    for (const f of snap.files) {
      if (skippedByTriage.has(f.path)) continue;
      const st = currentReviews[f.path];
      if (!st) continue;
      for (const es of st.engineStates) {
        if (!es.result || es.result.error) continue;
        if (!enabledIdSet.has(es.engineId) || isEngineInvalidated(es.engineId)) continue;
        syncEngineItemsIntoRiskMap(
          seenFindingKeysByEngine,
          es.engineId,
          f.path,
          es.result.items,
          true,
        );
      }
    }
  }

  const initialEngineMap: Record<string, MrSessionEngineProgress> = {};
  for (const eng of enabledEngines) {
    const previousEngine = previousSession?.engines[eng.id];
    if (opts.retryEngineId && eng.id !== opts.retryEngineId && previousEngine) {
      initialEngineMap[eng.id] = previousEngine;
      continue;
    }
    const summary = summarizeEngineRiskMap(seenFindingKeysByEngine.get(eng.id));
    initialEngineMap[eng.id] = {
      engineId: eng.id,
      engineName: eng.name,
      model: eng.model,
      status: "pending",
      findingsCount: summary.findingsCount,
      riskCounts: summary.riskCounts,
      totalFiles: opts.targetPaths.length,
    };
  }
  const initialTotalFiles =
    opts.scope === "mr"
      ? Math.max(
          hasMatchingProgress && prevProgress ? prevProgress.totalFiles : 0,
          opts.targetPaths.filter((p) => !skippedByTriage.has(p)).length,
        )
      : opts.targetPaths.length;

  batch(() => {
    store.tokenSpeeds.value = [];
    store.summaryDismissed.value = false;
    store.infoNotice.value = null;
    if (opts.scope === "mr") {
      store.interruptedTraceId.value = undefined;
      store.reviewPlan.value = null;
      store.funnelProgress.value = null;
      if (isFullForceReset) {
        store.triageByPath.value = new Map();
        store.reviewProgress.value = null;
        store.comments.value = [];
        store.focusedCommentId.value = null;
      } else {
        if (shouldClearTriageOnIncremental) {
          store.triageByPath.value = new Map();
        }
        if (hasMatchingProgress && prevProgress) {
          store.reviewProgress.value = {
            ...prevProgress,
            reason: undefined,
            pendingPaths: undefined,
            status: "in_progress",
            totalFiles: initialTotalFiles,
            remainingCount: Math.max(0, initialTotalFiles - prevProgress.reviewedPaths.length),
            updatedAt: new Date().toISOString(),
          };
        } else {
          store.reviewProgress.value = {
            status: "in_progress",
            riskReview: opts.riskReview,
            headSha: snap.head.sha,
            totalFiles: initialTotalFiles,
            reviewedPaths: [],
            remainingCount: initialTotalFiles,
            updatedAt: new Date().toISOString(),
          };
        }
      }
    }
    store.mrReviewSession.value = {
      reviewId,
      headSha: snap.head.sha,
      scope: opts.scope,
      riskReview: opts.riskReview,
      currentFilePath: opts.singleFile?.path,
      running: true,
      paused: false,
      cancelled: false,
      isIncremental,
      startedWithConfigSnapshot: cfg.currentReviewConfigSnapshot ?? null,
      engines: initialEngineMap,
      synthesizing: null,
      synthesisError: null,
      synthesisPendingConfirmation: null,
      summary: undefined,
      reviewedFiles: resumedPathSet.size,
      totalFiles: initialTotalFiles,
      streamError: null,
    };

    const prev = store.reviewsByPath.peek();
    if (enabledEngines.length === 0) {
      if (isFullForceReset) {
        store.reviewsByPath.value = {};
      }
    } else {
      const next: Record<string, FileReviewRuntimeState> = isFullForceReset ? {} : { ...prev };
      for (const p of targetSet) {
        if (skippedByTriage.has(p)) continue;
        if (opts.resume && resumedPathSet.has(p)) continue;
        const existing = isFullForceReset ? undefined : prev[p];
        const hasInvalidatedEngine = Boolean(
          isIncremental &&
            enabledEngines.some((eng) => isEngineInvalidated(eng.id)),
        );
        const synthesisInvalidated = Boolean(
          clearAllSynthesis && existing?.synthesis !== null && existing?.synthesis !== undefined,
        );
        const covered =
          !pendingPaths.has(p) &&
          !opts.force &&
          !opts.forceSynthesis &&
          !hasInvalidatedEngine &&
          !synthesisInvalidated &&
          isFileReviewCovered(
            existing,
            enabledEngines.map((e) => e.id),
            isLoadBalance,
            cfg.config.synthesizer_enabled,
          );
        if (covered && existing) continue;
        const engineStates = enabledEngines.map((eng) => {
          const prevEng = existing?.engineStates.find((e) => e.engineId === eng.id);
          if (opts.retryEngineId && eng.id !== opts.retryEngineId && prevEng) return prevEng;
          const keepCached =
            !opts.force &&
            !isEngineInvalidated(eng.id) &&
            Boolean(prevEng?.result && !prevEng.result.error);
          if (keepCached && prevEng) {
            return prevEng;
          }
          return {
            engineId: eng.id,
            engineName: eng.name,
            model: eng.model,
            status: "pending" as const,
            result: undefined,
          };
        });
        next[p] = {
          reviewing: true,
          engineStates,
          synthesis:
            opts.force || opts.forceSynthesis || clearAllSynthesis
              ? null
              : (existing?.synthesis ?? null),
          synthesizing: null,
          synthesisError: null,
          streamError: null,
        };
      }
      store.reviewsByPath.value = next;
    }
  });

  return { isLoadBalance, targetSet, seenFindingKeysByEngine };
}
