import { batch } from "@preact/signals";
import type {
  ReviewHunkItem,
  ReviewStreamEvent,
  SynthesizedReviewResult,
} from "../../../types";
import type { MrWorkspaceStore } from "./mrSignals";
import {
  applyDoneEvent,
  applyFinalEngineResultForPath,
  applyFunnelStageEvent,
  defaultFileRuntimeState,
  mergeEngineItemsForPath,
  type ReviewStreamReducerContext,
} from "./reviewStreamMerge";

export type { ReviewStreamReducerContext };

export function applyMrReviewStreamEvent(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  ev: ReviewStreamEvent,
) {
  if (store.refs.activeReviewSeq !== ctx.seq || ctx.controller.signal.aborted) return;

  switch (ev.type) {
    case "funnel_stage":
      applyFunnelStageEvent(store, ev);
      return;

    case "engine_start": {
      const sess = store.mrReviewSession.peek();
      if (!sess) return;
      const existing = sess.engines[ev.engineId];
      store.mrReviewSession.value = {
        ...sess,
        totalFiles: ev.totalFiles ?? ev.fileCount ?? sess.totalFiles,
        engines: {
          ...sess.engines,
          [ev.engineId]: {
            engineId: ev.engineId,
            engineName: ev.engineName || existing?.engineName || ev.engineId,
            model: ev.model || existing?.model,
            status: "running",
            findingsCount: existing?.findingsCount ?? 0,
            totalFiles: ev.totalFiles ?? ev.fileCount ?? existing?.totalFiles,
            doneFiles: existing?.doneFiles ?? 0,
          },
        },
      };
      return;
    }

    case "engine_progress": {
      const sess = store.mrReviewSession.peek();
      if (!sess) return;
      const existing = sess.engines[ev.engineId] ?? {
        engineId: ev.engineId,
        engineName: ev.engineName || ctx.engineNameById.get(ev.engineId) || ev.engineId,
        model: ev.model,
        status: "running" as const,
        findingsCount: 0,
      };
      store.mrReviewSession.value = {
        ...sess,
        engines: {
          ...sess.engines,
          [ev.engineId]: {
            ...existing,
            engineName: ev.engineName || existing.engineName,
            model: ev.model || existing.model,
            status: "running",
            currentPath: ev.path ?? ev.currentPath ?? existing.currentPath,
            doneFiles: ev.done ?? existing.doneFiles,
            totalFiles: ev.total ?? existing.totalFiles,
            findingsCount: ev.findingsCount ?? existing.findingsCount,
            message: ev.message ?? existing.message,
          },
        },
      };
      return;
    }

    case "engine_finding": {
      const targetPath = ev.path || ev.item.path || ctx.fallbackPath;
      if (!targetPath) return;
      mergeEngineItemsForPath(
        store,
        ctx,
        targetPath,
        ev.engineId,
        ev.engineName,
        ev.model,
        [ev.item],
        "running",
      );
      return;
    }

    case "engine_batch": {
      const grouped = new Map<string, ReviewHunkItem[]>();
      for (const item of ev.items) {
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
      applyFinalEngineResultForPath(
        store,
        ctx,
        targetPath,
        ev.engineId,
        ev.result,
        ev.result.error ? "error" : "cached",
      );
      return;
    }

    case "engine_file_done": {
      const targetPath = ev.path || ctx.fallbackPath;
      if (!targetPath) return;
      applyFinalEngineResultForPath(
        store,
        ctx,
        targetPath,
        ev.engineId,
        ev.result,
        ev.result.error ? "error" : "done",
      );
      const sess = store.mrReviewSession.peek();
      const existing = sess?.engines[ev.engineId];
      if (sess && existing) {
        store.mrReviewSession.value = {
          ...sess,
          engines: { ...sess.engines, [ev.engineId]: { ...existing, currentPath: targetPath } },
        };
      }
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
        if (targetPath) {
          const prev = store.reviewsByPath.peek();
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
        }
        const sess = store.mrReviewSession.peek();
        if (sess) {
          const existing = sess.engines[ev.engineId] ?? {
            engineId: ev.engineId,
            engineName: ev.engineName || ev.engineId,
            status: "error" as const,
            findingsCount: 0,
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
              },
            },
          };
        }
      });
      return;
    }

    case "synthesis_start": {
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          store.mrReviewSession.value = {
            ...sess,
            synthesizing: {
              engineId: ev.synthesizerEngineId,
              engineName: ev.synthesizerName,
              currentPath: ev.path,
            },
            synthesisError: null,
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

    case "done":
      applyDoneEvent(store, ctx, ev);
      return;

    case "error": {
      batch(() => {
        const sess = store.mrReviewSession.peek();
        if (sess) {
          store.mrReviewSession.value = {
            ...sess,
            running: false,
            synthesizing: null,
            streamError: ev.error,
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
