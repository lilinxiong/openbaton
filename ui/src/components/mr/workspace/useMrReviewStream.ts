import { riskRequest, supportsRiskReview } from "./RiskReview.js";
import { finishReviewPlan } from "./ReviewPlanPanel";
import { finishTokenSpeeds } from "./TokenSpeedPanel";
import { batch } from "@preact/signals";
import { useCallback, useMemo } from "preact/hooks";
import { cancelMrReview, streamMrReview, type StreamMrReviewRequest } from "../../../api";
import type {
  FileTriageEntry,
  MrConfigResponse,
  MrSnapshot,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { isTrivialMoveFile, parseUnifiedDiffHunks } from "../diffUtils";
import { isFileReviewCovered } from "./helpers";
import { isMrFunnelEnabled, type MrWorkspaceStore } from "./mrSignals";
import {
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

import { prepareMrReviewStreamStart, type StartReviewStreamOptions } from "./prepareMrReviewStreamStart";
export { prepareMrReviewStreamStart } from "./prepareMrReviewStreamStart";
export type { StartReviewStreamOptions } from "./prepareMrReviewStreamStart";

export function useMrReviewStream(store: MrWorkspaceStore, token: string) {
  const stopActiveReviewStream = useCallback(() => {
    store.reviewPlan.value = finishReviewPlan(store.reviewPlan.peek());
    store.tokenSpeeds.value = finishTokenSpeeds(store.tokenSpeeds.peek());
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
                engines: store.reviewPlan.peek()?.type === "planner_error" ? sess.engines : transitionActiveEnginesToError(sess.engines),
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
          store.reviewPlan.value = finishReviewPlan(store.reviewPlan.peek());
          store.tokenSpeeds.value = finishTokenSpeeds(store.tokenSpeeds.peek());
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
      if (!snap || !cfg || store.externalReview.peek()) return;
      const enabledEngines = cfg.engines.filter((e) => e.enabled);
      const allowPreFilterOnly = opts.scope === "mr" && isMrFunnelEnabled(cfg);
      if (enabledEngines.length === 0 && !allowPreFilterOnly) return;

      const prevSession = store.mrReviewSession.peek();
      const mode = riskRequest(opts, cfg, store.riskReviewEnabled.peek(),
        store.reviewProgress.peek(), prevSession);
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
        prepareMrReviewStreamStart(store, snap, cfg, { ...opts, ...mode }, reviewId);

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
              ...mode,
              priorityPath: opts.priorityPath ?? store.selectedPath.peek() ?? undefined,
              skipTrivialMoves: true,
              force: opts.force,
              reviewId,
              ...(opts.retryEngineId ? { retryEngineId: opts.retryEngineId } : {}),
              ...(opts.incremental !== undefined ? { incremental: opts.incremental } : {}),
              ...(opts.resume !== undefined ? { resume: opts.resume } : {}),
              ...(opts.retryPlanner ? { retryPlanner: true } : opts.targetPaths.length > 0 ? { paths: opts.targetPaths } : {}),
            };

      dispatchMrReviewStream(ctx, requestBody, snap.head.sha);
    },
    [store, token, stopActiveReviewStream, dispatchMrReviewStream],
  );

  const startSynthesisOnly = useCallback(() => {
    const snap = store.snapshot.peek();
    const cfg = store.configData.peek();
    if (!snap || !cfg || store.externalReview.peek()) return;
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
    const riskReview = supportsRiskReview(cfg) && (prevSession?.riskReview ?? store.reviewProgress.peek()?.riskReview);
    const pending = prevSession?.synthesisPendingConfirmation;
    const synthEngId =
      pending?.synthesizerEngineId || cfg.config.synthesizer_engine_id || "";
    const synthEngName =
      pending?.synthesizerName ||
      cfg.engines.find((e) => e.id === synthEngId)?.name ||
      synthEngId;

    batch(() => {
      store.tokenSpeeds.value = [];
      store.summaryDismissed.value = false;
      store.infoNotice.value = null;
      store.mrReviewSession.value = {
        reviewId,
        headSha: snap.head.sha,
        scope: "mr",
        running: true,
        paused: false,
        cancelled: false,
        riskReview: riskReview || undefined,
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
        ...(riskReview ? { riskReview: true } : {}),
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
    });
  }, [store]);

  const startHolisticMrReview = useCallback(
    (opts: { retryPlanner?: boolean; force?: boolean; resume?: boolean; incremental?: boolean; priorityPath?: string } = {}) => {
      const snap = store.snapshot.peek();
      const cfg = store.configData.peek();
      if (!snap || !cfg || store.externalReview.peek()) return;
      const enabledIds = cfg.engines.filter((e) => e.enabled).map((e) => e.id);
      if (enabledIds.length === 0 && !isMrFunnelEnabled(cfg)) return;

      const reviewablePaths = snap.files.map((f) => f.path);
      if (reviewablePaths.length === 0) return;

      runReviewStream({
        scope: "mr",
        targetPaths: reviewablePaths,
        priorityPath: opts.priorityPath ?? store.selectedPath.peek() ?? undefined,
        force: opts.force,
        retryPlanner: opts.retryPlanner,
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
              riskReview: sess.riskReview,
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
        resume: true,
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
