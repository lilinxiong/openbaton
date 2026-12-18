import { batch } from "@preact/signals";
import { useCallback, useMemo } from "preact/hooks";
import { cancelMrReview, streamMrReview, type StreamMrReviewRequest } from "../../../api";
import type {
  FileTriageEntry,
  MrConfigResponse,
  MrFileDiff,
  MrReviewEngineKind,
  MrSnapshot,
  ReviewRisk,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { isTrivialMoveFile, parseUnifiedDiffHunks } from "../diffUtils";
import { isFileReviewCovered } from "./helpers";
import { isMrFunnelEnabled, type MrWorkspaceStore } from "./mrSignals";
import {
  summarizeEngineRiskMap,
  syncEngineItemsIntoRiskMap,
  transitionActiveEnginesToError,
} from "./reviewStreamMerge";
import {
  applyMrReviewStreamEvent,
  type ReviewStreamReducerContext,
} from "./reviewStreamReducer";
import type { MrSessionEngineProgress } from "./types";

function createReviewId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `mr-rev-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export interface StartReviewStreamOptions {
  scope: "mr" | "file";
  targetPaths: string[];
  singleFile?: MrFileDiff;
  priorityPath?: string;
  force?: boolean;
  forceSynthesis?: boolean;
  incremental?: boolean;
  resume?: boolean;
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
  } else if (isIncremental) {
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
    store.summaryDismissed.value = false;
    store.infoNotice.value = null;
    if (opts.scope === "mr") {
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
            status: "in_progress",
            totalFiles: initialTotalFiles,
            remainingCount: Math.max(0, initialTotalFiles - prevProgress.reviewedPaths.length),
            updatedAt: new Date().toISOString(),
          };
        } else {
          store.reviewProgress.value = {
            status: "in_progress",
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
      scope: opts.scope,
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

export function useMrReviewStream(store: MrWorkspaceStore, token: string) {
  const stopActiveReviewStream = useCallback(() => {
    store.refs.activeReviewSeq += 1;
    store.refs.activeReviewId = null;
    if (store.refs.activeReviewAbort) {
      store.refs.activeReviewAbort.abort();
      store.refs.activeReviewAbort = null;
    }
    const prev = store.reviewsByPath.peek();
    let changed = false;
    const next: Record<string, FileReviewRuntimeState> = {};
    for (const [p, st] of Object.entries(prev)) {
      if (st.reviewing || st.synthesizing) {
        changed = true;
        next[p] = { ...st, reviewing: false, synthesizing: null };
      } else {
        next[p] = st;
      }
    }
    if (changed) {
      store.reviewsByPath.value = next;
    }
  }, [store]);

  const dispatchMrReviewStream = useCallback(
    (
      ctx: ReviewStreamReducerContext,
      requestBody: StreamMrReviewRequest,
      headSha: string,
    ) => {
      const { seq, controller, targetSet, fallbackPath } = ctx;
      void streamMrReview(token, requestBody, {
        signal: controller.signal,
        onEvent: (ev) => applyMrReviewStreamEvent(store, ctx, ev),
      })
        .catch((err) => {
          if (
            controller.signal.aborted ||
            store.refs.activeReviewSeq !== seq ||
            (err instanceof Error && err.name === "AbortError")
          ) {
            return;
          }
          if (!controller.signal.aborted) {
            controller.abort();
          }
          const msg = err instanceof Error ? err.message : String(err);
          batch(() => {
            const sess = store.mrReviewSession.peek();
            if (sess) {
              store.mrReviewSession.value = {
                ...sess,
                running: false,
                synthesizing: null,
                streamError: msg,
                engines: transitionActiveEnginesToError(sess.engines),
              };
            }
            const currProg = store.reviewProgress.peek();
            if (sess?.scope === "mr" && currProg && currProg.headSha === headSha) {
              store.reviewProgress.value = {
                ...currProg,
                status: "error",
                updatedAt: new Date().toISOString(),
              };
            }
            const prev = store.reviewsByPath.peek();
            let changed = false;
            const next = { ...prev };
            const errorPaths = fallbackPath ? [fallbackPath] : Array.from(targetSet);
            for (const p of errorPaths) {
              const curr = next[p];
              if (curr && (curr.reviewing || curr.synthesizing || p === fallbackPath)) {
                changed = true;
                next[p] = {
                  ...curr,
                  reviewing: false,
                  synthesizing: null,
                  streamError: msg,
                };
              }
            }
            if (changed) {
              store.reviewsByPath.value = next;
            }
          });
        })
        .finally(() => {
          if (store.refs.activeReviewAbort === controller) {
            store.refs.activeReviewAbort = null;
            store.refs.activeReviewId = null;
          }
          if (store.refs.activeReviewSeq !== seq) return;
          batch(() => {
            const sess = store.mrReviewSession.peek();
            if (sess && sess.running) {
              store.mrReviewSession.value = { ...sess, running: false, synthesizing: null };
            }
            const prev = store.reviewsByPath.peek();
            let changed = false;
            const next = { ...prev };
            for (const p of targetSet) {
              const curr = next[p];
              if (curr && (curr.reviewing || curr.synthesizing)) {
                changed = true;
                next[p] = { ...curr, reviewing: false, synthesizing: null };
              }
            }
            if (changed) store.reviewsByPath.value = next;
          });
        });
    },
    [store, token],
  );

  const runReviewStream = useCallback(
    (opts: StartReviewStreamOptions) => {
      const snap = store.snapshot.peek();
      const cfg = store.configData.peek();
      if (!snap || !cfg) return;
      const enabledEngines = cfg.engines.filter((e) => e.enabled);
      const allowPreFilterOnly = opts.scope === "mr" && isMrFunnelEnabled(cfg);
      if (enabledEngines.length === 0 && !allowPreFilterOnly) return;

      const prevSession = store.mrReviewSession.peek();
      const prevReviewId = store.refs.activeReviewId ?? prevSession?.reviewId;
      if (opts.incremental && prevSession?.running && prevReviewId) {
        void cancelMrReview(token, { reviewId: prevReviewId }).catch(() => {});
      }

      stopActiveReviewStream();
      const seq = ++store.refs.activeReviewSeq;
      const reviewId = createReviewId();
      const controller = new AbortController();
      store.refs.activeReviewAbort = controller;
      store.refs.activeReviewId = reviewId;

      const fallbackPath = opts.scope === "file" ? opts.singleFile?.path : undefined;
      const { isLoadBalance, targetSet, seenFindingKeysByEngine } =
        prepareMrReviewStreamStart(store, snap, cfg, opts, reviewId);

      const ctx: ReviewStreamReducerContext = {
        seq,
        controller,
        cfg,
        isLoadBalance,
        targetSet,
        fallbackPath,
        engineNameById: new Map(enabledEngines.map((e) => [e.id, e.name])),
        engineKindById: new Map(enabledEngines.map((e) => [e.id, e.kind])),
        seenFindingKeysByEngine,
        donePathsByEngine: new Map(),
        synthesizedPaths: new Set(),
      };

      const requestBody: StreamMrReviewRequest =
        opts.scope === "file" && opts.singleFile
          ? {
              url: snap.canonicalUrl,
              canonicalUrl: snap.canonicalUrl,
              baseSha: snap.base.sha,
              headSha: snap.head.sha,
              scope: "file" as const,
              path: opts.singleFile.path,
              isLfs: Boolean(
                opts.singleFile.isLfsPointer || opts.singleFile.lfs === "expanded",
              ),
              force: opts.force,
              forceSynthesis: opts.forceSynthesis,
              file: opts.singleFile,
              reviewId,
            }
          : {
              url: snap.canonicalUrl,
              canonicalUrl: snap.canonicalUrl,
              baseSha: snap.base.sha,
              headSha: snap.head.sha,
              scope: "mr" as const,
              priorityPath: opts.priorityPath ?? store.selectedPath.peek() ?? undefined,
              skipTrivialMoves: true,
              force: opts.force,
              reviewId,
              ...(opts.incremental !== undefined ? { incremental: opts.incremental } : {}),
              ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
              ...(opts.targetPaths.length > 0 ? { paths: opts.targetPaths } : {}),
            };

      dispatchMrReviewStream(ctx, requestBody, snap.head.sha);
    },
    [store, token, stopActiveReviewStream, dispatchMrReviewStream],
  );

  const startSynthesisOnly = useCallback(() => {
    const snap = store.snapshot.peek();
    const cfg = store.configData.peek();
    if (!snap || !cfg) return;
    const targetPaths = snap.files.map((f) => f.path);
    if (targetPaths.length === 0) return;

    const prevSession = store.mrReviewSession.peek();
    const prevReviewId = store.refs.activeReviewId ?? prevSession?.reviewId;
    if (prevSession?.running && prevReviewId) {
      void cancelMrReview(token, { reviewId: prevReviewId }).catch(() => {});
    }

    stopActiveReviewStream();
    const seq = ++store.refs.activeReviewSeq;
    const reviewId = createReviewId();
    const controller = new AbortController();
    store.refs.activeReviewAbort = controller;
    store.refs.activeReviewId = reviewId;

    const enabledEngines = cfg.engines.filter((e) => e.enabled);
    const isLoadBalance = cfg.config.mode === "load_balance";
    const targetSet = new Set(targetPaths);
    const pending = prevSession?.synthesisPendingConfirmation;
    const synthEngId =
      pending?.synthesizerEngineId || cfg.config.synthesizer_engine_id || "";
    const synthEngName =
      pending?.synthesizerName ||
      cfg.engines.find((e) => e.id === synthEngId)?.name ||
      synthEngId;

    batch(() => {
      store.summaryDismissed.value = false;
      store.infoNotice.value = null;
      store.activeFunnelStageTab.value = "synthesis";
      store.mrReviewSession.value = {
        reviewId,
        scope: "mr",
        running: true,
        paused: false,
        cancelled: false,
        isIncremental: prevSession?.isIncremental,
        startedWithConfigSnapshot:
          prevSession?.startedWithConfigSnapshot ?? cfg.currentReviewConfigSnapshot ?? null,
        engines: prevSession?.engines ?? {},
        synthesizing: {
          engineId: synthEngId,
          engineName: synthEngName,
          doneFiles: 0,
          totalFiles: pending?.candidateFiles ?? 0,
        },
        synthesisError: null,
        synthesisPendingConfirmation: null,
        summary: prevSession?.summary,
        reviewedFiles: prevSession?.reviewedFiles ?? 0,
        totalFiles: prevSession?.totalFiles ?? targetPaths.length,
        streamError: null,
      };

      const prevReviews = store.reviewsByPath.peek();
      const nextReviews = { ...prevReviews };
      let changed = false;
      for (const p of targetPaths) {
        const curr = nextReviews[p];
        if (curr && (curr.synthesisError || curr.streamError)) {
          changed = true;
          nextReviews[p] = {
            ...curr,
            synthesisError: null,
            streamError: null,
          };
        }
      }
      if (changed) {
        store.reviewsByPath.value = nextReviews;
      }
    });

    const ctx: ReviewStreamReducerContext = {
      seq,
      controller,
      cfg,
      isLoadBalance,
      targetSet,
      fallbackPath: undefined,
      engineNameById: new Map(enabledEngines.map((e) => [e.id, e.name])),
      engineKindById: new Map(enabledEngines.map((e) => [e.id, e.kind])),
      seenFindingKeysByEngine: new Map(),
      donePathsByEngine: new Map(),
      synthesizedPaths: new Set(),
    };

    dispatchMrReviewStream(
      ctx,
      {
        url: snap.canonicalUrl,
        canonicalUrl: snap.canonicalUrl,
        baseSha: snap.base.sha,
        headSha: snap.head.sha,
        scope: "mr",
        synthesisOnly: true,
        reviewId,
        paths: targetPaths,
      },
      snap.head.sha,
    );
  }, [store, token, stopActiveReviewStream, dispatchMrReviewStream]);

  const dismissSynthesisConfirmation = useCallback(() => {
    const sess = store.mrReviewSession.peek();
    if (!sess?.synthesisPendingConfirmation) return;
    batch(() => {
      store.mrReviewSession.value = {
        ...sess,
        synthesisPendingConfirmation: {
          ...sess.synthesisPendingConfirmation!,
          modalDismissed: true,
        },
      };
      store.activeFunnelStageTab.value = "synthesis";
    });
  }, [store]);

  const startHolisticMrReview = useCallback(
    (opts: { force?: boolean; resume?: boolean; incremental?: boolean; priorityPath?: string } = {}) => {
      const snap = store.snapshot.peek();
      const cfg = store.configData.peek();
      if (!snap || !cfg) return;
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0 && !isMrFunnelEnabled(cfg)) return;

      const reviewablePaths = snap.files.map((f) => f.path);
      if (reviewablePaths.length === 0) return;

      runReviewStream({
        scope: "mr",
        targetPaths: reviewablePaths,
        priorityPath: opts.priorityPath ?? store.selectedPath.peek() ?? undefined,
        force: opts.force,
        incremental: opts.incremental,
        resume: opts.resume,
      });
    },
    [store, runReviewStream],
  );

  const cancelActiveReview = useCallback(
    (noticeText?: string) => {
      const sess = store.mrReviewSession.peek();
      const snap = store.snapshot.peek();
      const reviewId = store.refs.activeReviewId ?? sess?.reviewId;
      const hasActive = Boolean(sess?.running || store.refs.activeReviewAbort);
      if (!hasActive) return;

      if (reviewId || snap?.canonicalUrl) {
        void cancelMrReview(token, {
          ...(reviewId ? { reviewId } : {}),
          ...(snap?.canonicalUrl ? { url: snap.canonicalUrl } : {}),
        }).catch(() => {});
      }

      stopActiveReviewStream();

      batch(() => {
        if (sess) {
          const engines: Record<string, MrSessionEngineProgress> = {};
          for (const [id, eng] of Object.entries(sess.engines)) {
            engines[id] =
              eng.status === "running" ? { ...eng, status: "pending" } : eng;
          }
          let nextReviewedFiles = sess.reviewedFiles;

          if (sess.scope === "mr" && snap) {
            const prevProg = store.reviewProgress.peek();
            const mergedSet = new Set<string>(
              prevProg && prevProg.headSha === snap.head.sha ? prevProg.reviewedPaths : [],
            );
            const reviews = store.reviewsByPath.peek();
            const triages = store.triageByPath.peek();
            for (const f of snap.files) {
              if (
                isTrivialMoveFile(f) ||
                parseUnifiedDiffHunks(f.patch).length === 0 ||
                triages.get(f.path)?.skipDeepCr
              ) {
                continue;
              }
              const st = reviews[f.path];
              if (st && st.engineStates.some((e) => e.result && !e.result.error)) {
                mergedSet.add(f.path);
              }
            }
            const reviewedPaths = Array.from(mergedSet);
            const totalFiles = Math.max(
              prevProg && prevProg.headSha === snap.head.sha ? prevProg.totalFiles : 0,
              store.funnelStats.peek().deepCrFiles || sess.totalFiles,
              reviewedPaths.length,
            );
            nextReviewedFiles = reviewedPaths.length;
            store.reviewProgress.value = {
              status: "cancelled",
              headSha: snap.head.sha,
              totalFiles,
              reviewedPaths,
              remainingCount: Math.max(0, totalFiles - reviewedPaths.length),
              updatedAt: new Date().toISOString(),
            };
          }

          store.mrReviewSession.value = {
            ...sess,
            running: false,
            paused: false,
            cancelled: true,
            synthesizing: null,
            streamError: null,
            engines,
            reviewedFiles: nextReviewedFiles,
          };
        }

        if (noticeText) {
          store.infoNotice.value = noticeText;
        }
      });
    },
    [store, token, stopActiveReviewStream],
  );

  const hasUncachedReviewableFiles = useCallback(
    (
      snap: MrSnapshot,
      hydrated: Record<string, FileReviewRuntimeState>,
      cfg: MrConfigResponse,
      triages?: ReadonlyMap<string, FileTriageEntry>,
    ): boolean => {
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0) return false;
      const isLoadBalance = cfg.config.mode === "load_balance";
      for (const file of snap.files) {
        if (isTrivialMoveFile(file)) continue;
        if (parseUnifiedDiffHunks(file.patch).length === 0) continue;
        if (triages?.get(file.path)?.skipDeepCr) continue;
        if (
          !isFileReviewCovered(
            hydrated[file.path],
            enabledIds,
            isLoadBalance,
            cfg.config.synthesizer_enabled,
          )
        ) {
          return true;
        }
      }
      return false;
    },
    [],
  );

  const handleReviewFile = useCallback(
    (filePath: string, opts?: { force?: boolean; forceSynthesis?: boolean }) => {
      const snap = store.snapshot.peek();
      if (!snap) return;
      const targetFile = snap.files.find((f) => f.path === filePath);
      if (!targetFile) return;
      runReviewStream({
        scope: "file",
        targetPaths: [filePath],
        singleFile: targetFile,
        force: opts?.force,
        forceSynthesis: opts?.forceSynthesis,
      });
    },
    [store, runReviewStream],
  );

  const handleTogglePause = useCallback(() => {
    if (store.mrReviewSession.peek()?.running) {
      stopActiveReviewStream();
      const prev = store.mrReviewSession.peek();
      if (prev) {
        store.mrReviewSession.value = { ...prev, running: false, paused: true, synthesizing: null };
      }
    } else {
      startHolisticMrReview({
        force: false,
        priorityPath: store.selectedPath.peek() ?? undefined,
      });
    }
  }, [store, stopActiveReviewStream, startHolisticMrReview]);

  return useMemo(
    () => ({
      stopActiveReviewStream,
      cancelActiveReview,
      runReviewStream,
      startHolisticMrReview,
      startSynthesisOnly,
      dismissSynthesisConfirmation,
      hasUncachedReviewableFiles,
      handleReviewFile,
      handleTogglePause,
    }),
    [
      stopActiveReviewStream,
      cancelActiveReview,
      runReviewStream,
      startHolisticMrReview,
      startSynthesisOnly,
      dismissSynthesisConfirmation,
      hasUncachedReviewableFiles,
      handleReviewFile,
      handleTogglePause,
    ],
  );
}
