import { nextTokenSpeeds, finishTokenSpeeds } from "./TokenSpeedPanel";
import { nextReviewPlan } from "./ReviewPlanPanel";
import { batch } from "@preact/signals";
import type {
  ReviewHunkItem,
  ReviewStreamEvent,
  SynthesizedReviewResult,
} from "../../../types";
import type { MrWorkspaceStore } from "./mrSignals";
import type { MrSessionEngineProgress } from "./types";
import {
  applyCommentsSyncedEvent,
  applyDoneEvent,
  applyFinalEngineResultForPath,
  applyFunnelStageEvent,
  applyReviewsPrunedEvent,
  defaultFileRuntimeState,
  markEngineFileDone,
  markPathReviewedInProgress,
  mergeEngineItemsForPath,
  transitionActiveEnginesToError,
  type ReviewStreamReducerContext,
} from "./reviewStreamMerge";

export type { ReviewStreamReducerContext };

export function applyMrReviewStreamEvent(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  ev: ReviewStreamEvent,
) {
  if (store.refs.activeReviewSeq !== ctx.seq || ctx.controller.signal.aborted) return;

  store.reviewPlan.value = nextReviewPlan(store.reviewPlan.peek(), ev);
  if (ev.type === "token_speed") {
    store.tokenSpeeds.value = nextTokenSpeeds(store.tokenSpeeds.peek(), ev);
    return;
  }
  if (ev.type === "engine_retry" || ev.type === "engine_done" || ev.type === "engine_error" || ev.type === "engine_skipped") {
    store.tokenSpeeds.value = finishTokenSpeeds(store.tokenSpeeds.peek(), "review", ev.engineId);
  }
  if (ev.type === "done" || ev.type === "error" || ev.type === "cancelled") {
    store.tokenSpeeds.value = finishTokenSpeeds(store.tokenSpeeds.peek());
  }
  switch (ev.type) {
    case "risk_progress": {
      const session = store.mrReviewSession.peek();
      if (session?.scope === "mr" && session.running) {
        store.mrReviewSession.value = { ...session, riskReview: true, riskProgress: ev };
      }
      return;
    }

    case "funnel_stage":
      applyFunnelStageEvent(store, ev);
      return;

    case "engine_retry": {
      const sess = store.mrReviewSession.peek();
      const existing = sess?.engines[ev.engineId];
      if (!sess || !existing) return;
      batch(() => {
        store.mrReviewSession.value = {
          ...sess,
          engines: {
            ...sess.engines,
            [ev.engineId]: { ...existing, status: "pending", currentPath: undefined, clusterIndex: undefined, error: undefined, retryPending: false, retryError: undefined },
          },
        };
        const next = { ...store.reviewsByPath.peek() };
        for (const [path, state] of Object.entries(next)) {
          if (!state.engineStates.some((engine) => engine.engineId === ev.engineId && engine.status === "error")) continue;
          next[path] = {
            ...state,
            reviewing: true,
            engineStates: state.engineStates.map((engine) =>
              engine.engineId === ev.engineId && engine.status === "error"
                ? { ...engine, status: "pending", error: undefined }
                : engine),
          };
        }
        store.reviewsByPath.value = next;
      });
      return;
    }

    case "l2_plan": {
      const sess = store.mrReviewSession.peek();
      if (!sess) return;
      const engines = { ...sess.engines };
      for (const [id, counts] of Object.entries(ev.engines)) {
        const existing = engines[id];
        engines[id] = {
          ...existing,
          engineId: id,
          engineName: existing?.engineName ?? ctx.engineNameById.get(id) ?? id,
          findingsCount: existing?.findingsCount ?? 0,
          status: existing?.status === "error" || existing?.status === "skipped" || existing?.status === "done"
            ? existing.status
            : counts.reviewFiles === 0 && !ctx.isLoadBalance ? "done" : "pending",
          roundTotalFiles: counts.reviewFiles,
          reusedFiles: counts.reusedFiles,
          totalFiles: counts.reviewFiles + counts.reusedFiles,
          doneFiles: counts.reusedFiles,
        };
      }
      store.mrReviewSession.value = {
        ...sess,
        engines,
        l2Plan: { totalFiles: ev.totalFiles, reusedFiles: ev.reusedFiles, reviewFiles: ev.reviewFiles },
      };
      return;
    }

    case "engine_start": {
      const sess = store.mrReviewSession.peek();
      if (!sess) return;
      const existing = sess.engines[ev.engineId];
      const cachedSoFar = ctx.donePathsByEngine.get(ev.engineId)?.size ?? 0;
      const reportedTotal = ev.totalFiles ?? ev.fileCount;
      const totalFiles =
        reportedTotal !== undefined
          ? reportedTotal + cachedSoFar
          : (existing?.totalFiles ?? sess.totalFiles);
      store.mrReviewSession.value = {
        ...sess,
        totalFiles: reportedTotal !== undefined && sess.totalFiles === 0 ? totalFiles : sess.totalFiles,
        engines: {
          ...sess.engines,
          [ev.engineId]: {
            ...existing,
            engineId: ev.engineId,
            engineName: ev.engineName || existing?.engineName || ev.engineId,
            model: ev.model || existing?.model,
            status: "running",
            findingsCount: existing?.findingsCount ?? 0,
            riskCounts: existing?.riskCounts ?? { high: 0, medium: 0, low: 0, unknown: 0 },
            totalFiles,
            roundTotalFiles: reportedTotal === undefined ? existing?.roundTotalFiles : reportedTotal + (existing?.roundReviewedFiles ?? 0),
            doneFiles: Math.max(existing?.doneFiles ?? 0, cachedSoFar),
          },
        },
      };
      return;
    }

    case "engine_progress": {
      const sess = store.mrReviewSession.peek();
      if (!sess) return;
      const existing: MrSessionEngineProgress = sess.engines[ev.engineId] ?? {
        engineId: ev.engineId,
        engineName: ev.engineName || ctx.engineNameById.get(ev.engineId) || ev.engineId,
        model: ev.model,
        status: "running" as const,
        findingsCount: 0,
        riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
      };
      const firstClusterPath =
        Array.isArray(ev.paths) && ev.paths.length > 0 ? ev.paths[0] : undefined;
      store.mrReviewSession.value = {
        ...sess,
        engines: {
          ...sess.engines,
          [ev.engineId]: {
            ...existing,
            engineName: ev.engineName || existing.engineName,
            model: ev.model || existing.model,
            status: "running",
            currentPath:
              ev.path ?? ev.currentPath ?? firstClusterPath ?? existing.currentPath,
            clusterIndex: ev.clusterIndex === undefined ? existing.clusterIndex : Math.max(existing.clusterIndex ?? 0, ev.clusterIndex),
            totalClusters: ev.totalClusters ?? existing.totalClusters,
            doneFiles: existing.roundTotalFiles !== undefined || ev.done === undefined
              ? existing.doneFiles : Math.max(existing.doneFiles ?? 0, ev.done),
            totalFiles: existing.roundTotalFiles !== undefined ? existing.totalFiles : ev.total ?? existing.totalFiles,
            findingsCount: ev.findingsCount ?? existing.findingsCount,
            message: ev.message ?? existing.message,
          },
        },
      };
      return;
    }

    case "engine_task_done": {
      const sess = store.mrReviewSession.peek();
      const engine = sess?.engines[ev.engineId];
      const planner = store.reviewPlan.peek();
      if (!sess || !engine || planner?.type !== "planner_done") return;
      const remaining = planner.active[ev.engineId]?.[0];
      const currentPath = remaining && planner.plan.tasks.find(task => task.id === remaining)?.primaryPaths[0];
      store.mrReviewSession.value = {
        ...sess,
        engines: { ...sess.engines, [ev.engineId]: { ...engine, currentPath } },
      };
      return;
    }

    case "engine_finding": {
      const finding = ev.finding ?? ev.item;
      if (!finding) return;
      const targetPath = ev.path || finding.path || ctx.fallbackPath;
      if (!targetPath) return;
      mergeEngineItemsForPath(
        store,
        ctx,
        targetPath,
        ev.engineId,
        ev.engineName,
        ev.model,
        [finding],
        "running",
      );
      return;
    }

    case "engine_batch": {
      if (!Array.isArray(ev.items)) return;
      const grouped = new Map<string, ReviewHunkItem[]>();
      for (const item of ev.items) {
        if (!item) continue;
        const p = item.path || ev.path || ctx.fallbackPath;
        if (!p) continue;
        const list = grouped.get(p) ?? [];
        list.push(item);
        grouped.set(p, list);
      }
      for (const [p, items] of grouped) {
        mergeEngineItemsForPath(
          store,
          ctx,
          p,
          ev.engineId,
          ev.engineName,
          ev.model,
          items,
          "running",
          ev.done,
          ev.total,
        );
      }
      return;
    }

    case "engine_cached": {
      const targetPath = ev.path || ctx.fallbackPath;
      if (!targetPath) return;
      batch(() => {
        applyFinalEngineResultForPath(
          store,
          ctx,
          targetPath,
          ev.engineId,
          ev.result,
          ev.result.error ? "error" : "cached",
        );
        if (!ev.result.error) {
          markEngineFileDone(store, ctx, ev.engineId, targetPath, {
            engineName: ev.result.engineName,
            model: ev.result.model,
            reused: true,
          });
        }
      });
      return;
    }

    case "engine_file_done": {
      const targetPath = ev.path || ctx.fallbackPath;
      if (!targetPath) return;
      batch(() => {
        applyFinalEngineResultForPath(
          store,
          ctx,
          targetPath,
          ev.engineId,
          ev.result,
          ev.result.error ? "error" : "done",
        );
        if (!ev.result.error) markEngineFileDone(store, ctx, ev.engineId, targetPath, {
          currentPath: targetPath,
          engineName: ev.engineName ?? ev.result.engineName,
          model: ev.model ?? ev.result.model,
        });
      });
      return;
    }

    case "engine_done": {
      const targetPath = ev.path || ctx.fallbackPath;
      if (targetPath && ev.result) {
        applyFinalEngineResultForPath(
          store,
          ctx,
          targetPath,
          ev.engineId,
          ev.result,
          ev.result.error ? "error" : "done",
        );
      }
      const sess = store.mrReviewSession.peek();
      const existing = sess?.engines[ev.engineId];
      if (sess && existing) {
        store.mrReviewSession.value = {
          ...sess,
          engines: {
            ...sess.engines,
            [ev.engineId]: {
              ...existing,
              status: "done",
              findingsCount: ev.findingsCount ?? existing.findingsCount,
            },
          },
        };
      }
      return;
    }

    case "engine_error": {
      batch(() => {
        const targetPath = ev.path || ctx.fallbackPath;
        const prev = store.reviewsByPath.peek();
        if (targetPath) {
          const curr = prev[targetPath];
          if (curr) {
            const engineStates = curr.engineStates.map((e) =>
              e.engineId === ev.engineId
                ? {
                    ...e,
                    engineName: ev.engineName || e.engineName,
                    status: "error" as const,
                    error: ev.error,
                  }
                : e,
            );
            store.reviewsByPath.value = { ...prev, [targetPath]: { ...curr, engineStates } };
          }
        } else {
          let changed = false;
          const next = { ...prev };
          for (const p of ctx.targetSet) {
            const curr = next[p];
            if (!curr) continue;
            const hasPendingOrRunning = curr.engineStates.some(
              (e) =>
                e.engineId === ev.engineId &&
                (e.status === "pending" || e.status === "running"),
            );
            if (!hasPendingOrRunning) continue;
            changed = true;
            next[p] = {
              ...curr,
              engineStates: curr.engineStates.map((e) =>
                e.engineId === ev.engineId &&
                (e.status === "pending" || e.status === "running")
                  ? {
                      ...e,
                      engineName: ev.engineName || e.engineName,
                      status: "error" as const,
                      error: ev.error,
                    }
                  : e,
              ),
            };
          }
          if (changed) store.reviewsByPath.value = next;
        }
        const sess = store.mrReviewSession.peek();
        if (sess) {
          const existing = sess.engines[ev.engineId] ?? {
            engineId: ev.engineId,
            engineName: ev.engineName || ev.engineId,
            status: "error" as const,
            findingsCount: 0,
            riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
          };
          store.mrReviewSession.value = {
            ...sess,
            engines: {
              ...sess.engines,
              [ev.engineId]: {
                ...existing,
                engineName: ev.engineName || existing.engineName,
                status: "error",
                error: ev.error,
                retryPending: false,
              },
            },
          };
        }
      });
      return;
    }

    case "engine_skipped": {
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          const existing = sess.engines[ev.engineId] ?? {
            engineId: ev.engineId,
            engineName: ev.engineName || ctx.engineNameById.get(ev.engineId) || ev.engineId,
            status: "skipped" as const,
            findingsCount: 0,
            riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
          };
          store.mrReviewSession.value = {
            ...sess,
            engines: {
              ...sess.engines,
              [ev.engineId]: {
                ...existing,
                engineName: ev.engineName || existing.engineName,
                status: "skipped",
                doneFiles: ev.doneFiles ?? existing.doneFiles,
                totalFiles: ev.totalFiles ?? existing.totalFiles,
                message: ev.reason,
                error: undefined,
              },
            },
          };
        }
        const prev = store.reviewsByPath.peek();
        let changed = false;
        const next = { ...prev };
        for (const p of ctx.targetSet) {
          const curr = next[p];
          if (!curr) continue;
          const filtered = curr.engineStates.filter(
            (e) =>
              !(
                e.engineId === ev.engineId &&
                !e.result &&
                (e.status === "pending" || e.status === "running")
              ),
          );
          if (filtered.length !== curr.engineStates.length) {
            changed = true;
            next[p] = { ...curr, engineStates: filtered };
          }
        }
        if (changed) store.reviewsByPath.value = next;
      });
      return;
    }

    case "synthesis_awaiting_confirmation": {
      const sess = store.mrReviewSession.peek();
      if (sess) {
        store.mrReviewSession.value = {
          ...sess,
          synthesizing: null,
          synthesisPendingConfirmation: {
            synthesizerEngineId: ev.synthesizerEngineId,
            synthesizerName: ev.synthesizerName,
            candidateFiles: ev.candidateFiles,
            failedEngines: ev.failedEngines,
            succeededEngines: ev.succeededEngines,
            modalDismissed: false,
          },
        };
      }
      return;
    }

    case "synthesis_start": {
      ctx.synthesizedPaths.clear();
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          store.mrReviewSession.value = {
            ...sess,
            synthesizing: {
              engineId: ev.synthesizerEngineId,
              engineName: ev.synthesizerName,
              currentPath: ev.path,
              doneFiles: 0,
              totalFiles: ev.totalFiles ?? (ev.path ? 1 : sess.totalFiles),
              cachedFiles: ev.cachedFiles,
              cleanFiles: ev.cleanFiles,
            },
            synthesisError: null,
            synthesisPendingConfirmation: null,
          };
        }
        const targetPath = ev.path || ctx.fallbackPath;
        if (targetPath) {
          const prev = store.reviewsByPath.peek();
          const curr = prev[targetPath];
          if (curr) {
            store.reviewsByPath.value = {
              ...prev,
              [targetPath]: {
                ...curr,
                synthesizing: {
                  engineId: ev.synthesizerEngineId,
                  engineName: ev.synthesizerName,
                },
                synthesisError: null,
              },
            };
          }
        }
      });
      return;
    }

    case "synthesis_file_done":
    case "synthesis_cached": {
      const targetPath = ev.path || ctx.fallbackPath;
      if (!targetPath) return;
      const synResult: SynthesizedReviewResult = ev.result;
      const prev = store.reviewsByPath.peek();
      const curr = prev[targetPath] ?? defaultFileRuntimeState(false);
      batch(() => {
        store.reviewsByPath.value = {
          ...prev,
          [targetPath]: {
            ...curr,
            reviewing: false,
            synthesis: synResult,
            synthesizing: null,
            synthesisError: null,
          },
        };
        markPathReviewedInProgress(store, targetPath);
        const session = store.mrReviewSession.peek();
        if (session) {
          store.mrReviewSession.value = {
            ...session,
            synthesisReuseCount: (session.synthesisReuseCount ?? 0) + (ev.type === "synthesis_cached" ? 1 : 0),
            synthesisNewCount: (session.synthesisNewCount ?? 0) + (ev.type === "synthesis_file_done" ? 1 : 0),
          };
        }
        if (ev.type === "synthesis_file_done") {
          const sess = store.mrReviewSession.peek();
          if (sess?.synthesizing) {
            ctx.synthesizedPaths.add(targetPath);
            const doneFiles = ctx.synthesizedPaths.size;
            store.mrReviewSession.value = {
              ...sess,
              synthesizing: {
                ...sess.synthesizing,
                currentPath: targetPath,
                doneFiles,
                totalFiles: Math.max(sess.synthesizing.totalFiles ?? 0, doneFiles),
              },
            };
          }
        }
      });
      return;
    }

    case "synthesis_done": {
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          store.mrReviewSession.value = {
            ...sess,
            synthesizing: null,
            synthesisError: null,
            synthesisPendingConfirmation: null,
            summary: ev.summary ?? sess.summary,
          };
        }
        const targetPath = ev.path || ctx.fallbackPath;
        if (targetPath && ev.result) {
          const prev = store.reviewsByPath.peek();
          const curr = prev[targetPath];
          if (curr) {
            store.reviewsByPath.value = {
              ...prev,
              [targetPath]: {
                ...curr,
                reviewing: false,
                synthesis: ev.result,
                synthesizing: null,
                synthesisError: null,
              },
            };
          }
          markPathReviewedInProgress(store, targetPath);
        }
      });
      return;
    }

    case "synthesis_error": {
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          store.mrReviewSession.value = {
            ...sess,
            synthesizing: null,
            synthesisError: ev.error,
          };
        }
        const targetPath = ev.path || ctx.fallbackPath;
        if (targetPath) {
          const prev = store.reviewsByPath.peek();
          const curr = prev[targetPath];
          if (curr) {
            store.reviewsByPath.value = {
              ...prev,
              [targetPath]: {
                ...curr,
                synthesizing: null,
                synthesisError: ev.error,
              },
            };
          }
        }
      });
      return;
    }

    case "reviews_pruned":
      applyReviewsPrunedEvent(store, ctx, ev);
      return;

    case "comments_synced":
      applyCommentsSyncedEvent(store, ev);
      return;

    case "done":
      applyDoneEvent(store, ctx, ev);
      return;

    case "cancelled": {
      batch(() => {
        const snap = store.snapshot.peek();
        const sess = store.mrReviewSession.peek();
        if (sess) {
          const engines: typeof sess.engines = {};
          for (const [id, eng] of Object.entries(sess.engines)) {
            engines[id] =
              eng.status === "running" ? { ...eng, status: "pending" } : eng;
          }
          store.mrReviewSession.value = {
            ...sess,
            running: false,
            paused: false,
            cancelled: true,
            synthesizing: null,
            streamError: null,
            engines,
            reviewedFiles: ev.reviewedCount ?? sess.reviewedFiles,
            totalFiles: ev.totalFiles ?? sess.totalFiles,
          };
        }
        const prev = store.reviewsByPath.peek();
        let changed = false;
        const next = { ...prev };
        for (const p of ctx.targetSet) {
          const curr = next[p];
          if (curr && (curr.reviewing || curr.synthesizing)) {
            changed = true;
            next[p] = { ...curr, reviewing: false, synthesizing: null };
          }
        }
        if (changed) store.reviewsByPath.value = next;

        if (sess?.scope === "mr" && snap) {
          if (ev.progress) {
            store.reviewProgress.value = {
              ...ev.progress,
              riskReview: ev.progress.riskReview ?? sess.riskReview,
              reason: ev.reason ?? ev.progress.reason,
            };
          } else {
            const prevProg = store.reviewProgress.peek();
            const reviewedPaths =
              prevProg && prevProg.headSha === snap.head.sha ? prevProg.reviewedPaths : [];
            const totalFiles =
              ev.totalFiles ?? prevProg?.totalFiles ?? sess.totalFiles;
            store.reviewProgress.value = {
              status: "cancelled",
              riskReview: sess.riskReview,
              reason: ev.reason,
              headSha: snap.head.sha,
              totalFiles,
              reviewedPaths,
              remainingCount:
                ev.remainingCount ?? Math.max(0, totalFiles - reviewedPaths.length),
              updatedAt: new Date().toISOString(),
            };
          }
        }
      });
      return;
    }

    case "error": {
      if (!ctx.controller.signal.aborted) {
        ctx.controller.abort();
      }
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          store.mrReviewSession.value = {
            ...sess,
            running: false,
            synthesizing: null,
            streamError: ev.error,
            engines: store.reviewPlan.peek()?.type === "planner_error" ? sess.engines : transitionActiveEnginesToError(sess.engines),
          };
        }
        const snap = store.snapshot.peek();
        const prevProg = store.reviewProgress.peek();
        if (sess?.scope === "mr" && snap && prevProg && prevProg.headSha === snap.head.sha) {
          store.reviewProgress.value = {
            ...prevProg,
            status: "error",
            updatedAt: new Date().toISOString(),
          };
        }
        const prev = store.reviewsByPath.peek();
        const next = { ...prev };
        for (const p of ctx.targetSet) {
          const curr = next[p];
          if (curr) {
            next[p] = {
              ...curr,
              reviewing: false,
              synthesizing: null,
              streamError: ev.error,
            };
          }
        }
        store.reviewsByPath.value = next;
      });
    }
  }
}
