import { batch } from "@preact/signals";
import type {
  EngineReviewResult,
  MrConfigResponse,
  MrFunnelL1Status,
  MrReviewEngineKind,
  ReviewHunkItem,
  ReviewStreamEvent,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { getReviewFindingKey, upsertReviewItems } from "../diffUtils";
import type { MrWorkspaceStore } from "./mrSignals";
import type { MrSessionEngineProgress } from "./types";

export interface ReviewStreamReducerContext {
  seq: number;
  controller: AbortController;
  cfg: MrConfigResponse;
  isLoadBalance: boolean;
  targetSet: Set<string>;
  fallbackPath?: string;
  engineNameById: Map<string, string>;
  engineKindById: Map<string, MrReviewEngineKind>;
  seenFindingKeysByEngine: Map<string, Set<string>>;
  donePathsByEngine: Map<string, Set<string>>;
  synthesizedPaths: Set<string>;
}

export function transitionActiveEnginesToError(
  engines: Record<string, MrSessionEngineProgress>,
): Record<string, MrSessionEngineProgress> {
  const next: Record<string, MrSessionEngineProgress> = {};
  for (const [id, eng] of Object.entries(engines)) {
    next[id] =
      eng.status === "running" || eng.status === "pending"
        ? { ...eng, status: "error" }
        : eng;
  }
  return next;
}

export function markEngineFileDone(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  engineId: string,
  filePath: string,
  opts?: { currentPath?: string; engineName?: string; model?: string },
) {
  const doneSet = ctx.donePathsByEngine.get(engineId) ?? new Set<string>();
  doneSet.add(filePath);
  ctx.donePathsByEngine.set(engineId, doneSet);

  const sess = store.mrReviewSession.peek();
  if (!sess) return;
  const existing = sess.engines[engineId] ?? {
    engineId,
    engineName: opts?.engineName || ctx.engineNameById.get(engineId) || engineId,
    model: opts?.model,
    status: "running" as const,
    findingsCount: 0,
  };
  store.mrReviewSession.value = {
    ...sess,
    engines: {
      ...sess.engines,
      [engineId]: {
        ...existing,
        ...(opts?.currentPath ? { currentPath: opts.currentPath } : {}),
        doneFiles: Math.max(existing.doneFiles ?? 0, doneSet.size),
      },
    },
  };
}

export function markPathReviewedInProgress(store: MrWorkspaceStore, filePath: string) {
  const sess = store.mrReviewSession.peek();
  const snap = store.snapshot.peek();
  if (!sess || sess.scope !== "mr" || !snap) return;

  const prev = store.reviewProgress.peek();
  const basePaths = prev && prev.headSha === snap.head.sha ? prev.reviewedPaths : [];
  if (basePaths.includes(filePath)) return;

  const reviewedPaths = [...basePaths, filePath];
  const fallbackTotal = store.funnelStats.peek().deepCrFiles || sess.totalFiles;
  const baseTotal = prev && prev.headSha === snap.head.sha ? prev.totalFiles : fallbackTotal;
  const totalFiles = Math.max(baseTotal, reviewedPaths.length);
  store.reviewProgress.value = {
    status: "in_progress",
    headSha: snap.head.sha,
    totalFiles,
    reviewedPaths,
    remainingCount: Math.max(0, totalFiles - reviewedPaths.length),
    updatedAt: new Date().toISOString(),
  };
}

export function defaultFileRuntimeState(reviewing = false): FileReviewRuntimeState {
  return {
    reviewing,
    engineStates: [],
    synthesis: null,
    synthesizing: null,
    synthesisError: null,
    streamError: null,
  };
}

export function mergeEngineItemsForPath(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  filePath: string,
  engineId: string,
  engineName: string | undefined,
  model: string | undefined,
  incomingItems: readonly ReviewHunkItem[],
  status: "running" | "done" | "cached",
  batchDone?: number,
  batchTotal?: number,
) {
  const seen = ctx.seenFindingKeysByEngine.get(engineId) ?? new Set<string>();
  let addedNonNone = 0;
  for (const it of incomingItems) {
    const composite = `${filePath}::${getReviewFindingKey(it)}`;
    if (!seen.has(composite)) {
      seen.add(composite);
      if (it.risk !== "none") addedNonNone += 1;
    }
  }
  ctx.seenFindingKeysByEngine.set(engineId, seen);

  batch(() => {
    const prev = store.reviewsByPath.peek();
    const curr = prev[filePath] ?? defaultFileRuntimeState(true);
    const resolvedName = engineName || ctx.engineNameById.get(engineId) || engineId;
    const idx = curr.engineStates.findIndex((e) => e.engineId === engineId);
    const prevEntry = idx >= 0 ? curr.engineStates[idx] : undefined;
    const mergedItems = upsertReviewItems(prevEntry?.result?.items ?? [], incomingItems);
    const nextResult: EngineReviewResult = {
      engineId,
      engineName: resolvedName,
      engineKind:
        prevEntry?.result?.engineKind ?? ctx.engineKindById.get(engineId) ?? "builtin-cli",
      model: model ?? prevEntry?.model ?? "",
      items: mergedItems,
      updatedAt: Date.now(),
    };
    const updatedEntry = {
      engineId,
      engineName: resolvedName,
      model: model || prevEntry?.model,
      status,
      batchDone: batchDone ?? prevEntry?.batchDone,
      batchTotal: batchTotal ?? prevEntry?.batchTotal,
      result: nextResult,
      error: undefined,
    };
    const nextEngineStates =
      idx >= 0
        ? curr.engineStates.map((e, i) => (i === idx ? updatedEntry : e))
        : [...curr.engineStates, updatedEntry];

    store.reviewsByPath.value = {
      ...prev,
      [filePath]: { ...curr, engineStates: nextEngineStates },
    };

    if (addedNonNone > 0) {
      const sess = store.mrReviewSession.peek();
      if (sess) {
        const prevEng = sess.engines[engineId] ?? {
          engineId,
          engineName: engineName || ctx.engineNameById.get(engineId) || engineId,
          model,
          status: "running" as const,
          findingsCount: 0,
        };
        store.mrReviewSession.value = {
          ...sess,
          engines: {
            ...sess.engines,
            [engineId]: {
              ...prevEng,
              status: prevEng.status === "pending" ? "running" : prevEng.status,
              findingsCount: prevEng.findingsCount + addedNonNone,
            },
          },
        };
      }
    }
  });
}

export function applyFinalEngineResultForPath(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  filePath: string,
  engineId: string,
  result: EngineReviewResult,
  status: "cached" | "done" | "error",
) {
  const seen = ctx.seenFindingKeysByEngine.get(engineId) ?? new Set<string>();
  let addedNonNone = 0;
  for (const it of result.items) {
    const composite = `${filePath}::${getReviewFindingKey(it)}`;
    if (!seen.has(composite)) {
      seen.add(composite);
      if (it.risk !== "none") addedNonNone += 1;
    }
  }
  ctx.seenFindingKeysByEngine.set(engineId, seen);

  batch(() => {
    const prev = store.reviewsByPath.peek();
    const curr = prev[filePath] ?? defaultFileRuntimeState(false);
    const resolvedName = result.engineName || ctx.engineNameById.get(engineId) || engineId;
    const idx = curr.engineStates.findIndex((e) => e.engineId === engineId);
    const updatedEntry = {
      engineId,
      engineName: resolvedName,
      model: result.model || curr.engineStates[idx]?.model,
      status: result.error ? ("error" as const) : status,
      result,
      error: result.error,
    };
    const nextEngineStates =
      idx >= 0
        ? curr.engineStates.map((e, i) => (i === idx ? updatedEntry : e))
        : [...curr.engineStates, updatedEntry];

    const allEnginesFinished = nextEngineStates.every(
      (e) => e.status !== "pending" && e.status !== "running",
    );
    const anyEngineSucceeded = nextEngineStates.some((e) => e.result && !e.result.error);
    const keepReviewing =
      curr.reviewing &&
      (!allEnginesFinished ||
        (anyEngineSucceeded &&
          ctx.cfg.config.synthesizer_enabled &&
          !curr.synthesis &&
          !curr.synthesisError));

    store.reviewsByPath.value = {
      ...prev,
      [filePath]: {
        ...curr,
        reviewing: keepReviewing,
        engineStates: nextEngineStates,
      },
    };

    if (!result.error && (ctx.isLoadBalance || allEnginesFinished)) {
      markPathReviewedInProgress(store, filePath);
    }

    if (addedNonNone > 0) {
      const sess = store.mrReviewSession.peek();
      const prevEng = sess?.engines[engineId];
      if (sess && prevEng) {
        store.mrReviewSession.value = {
          ...sess,
          engines: {
            ...sess.engines,
            [engineId]: {
              ...prevEng,
              findingsCount: prevEng.findingsCount + addedNonNone,
            },
          },
        };
      }
    }
  });
}

export function applyFunnelStageEvent(
  store: MrWorkspaceStore,
  ev: Extract<ReviewStreamEvent, { type: "funnel_stage" }>,
) {
  batch(() => {
    const prev = store.funnelProgress.peek();
    const preservePrev = Boolean(prev && ev.stage !== "l0");
    const inferredL1Status: MrFunnelL1Status | undefined =
      ev.l1Status ??
      (preservePrev ? prev?.l1Status : undefined) ??
      (ev.stage === "l1_start" || ev.stage === "l1_progress"
        ? "running"
        : ev.stage === "l1_done"
          ? "completed"
          : undefined);

    store.funnelProgress.value = {
      stage: ev.stage,
      totalFiles: ev.totalFiles,
      l0Filtered: ev.l0Filtered,
      l1Filtered: ev.l1Filtered,
      deepCrFiles: ev.deepCrFiles,
      message: ev.message ?? (preservePrev ? prev?.message : undefined),
      providerId: ev.providerId ?? (preservePrev ? prev?.providerId : undefined),
      model: ev.model ?? (preservePrev ? prev?.model : undefined),
      l1Status: inferredL1Status,
      l1ProviderName: ev.l1ProviderName ?? (preservePrev ? prev?.l1ProviderName : undefined),
      l1Model: ev.l1Model ?? ev.model ?? (preservePrev ? prev?.l1Model : undefined),
      l1InputCount: ev.l1InputCount ?? (preservePrev ? prev?.l1InputCount : undefined),
      l1CachedCount: ev.l1CachedCount ?? (preservePrev ? prev?.l1CachedCount : undefined),
      l1AnalyzedCount: ev.l1AnalyzedCount ?? (preservePrev ? prev?.l1AnalyzedCount : undefined),
      l1Done: ev.l1Done ?? (preservePrev ? prev?.l1Done : undefined),
      l1Total: ev.l1Total ?? (preservePrev ? prev?.l1Total : undefined),
      l1BatchIndex: ev.l1BatchIndex ?? (preservePrev ? prev?.l1BatchIndex : undefined),
      l1TotalBatches: ev.l1TotalBatches ?? (preservePrev ? prev?.l1TotalBatches : undefined),
      l1Reason: ev.l1Reason ?? (preservePrev ? prev?.l1Reason : undefined),
    };

    const incomingTriages = [
      ...(Array.isArray(ev.triages) ? ev.triages : []),
      ...(Array.isArray(ev.entries) ? ev.entries : []),
    ];
    if (incomingTriages.length > 0) {
      const newlySkipped: string[] = [];
      const nextTriages = new Map(store.triageByPath.peek());
      for (const entry of incomingTriages) {
        nextTriages.set(entry.path, entry);
        if (entry.skipDeepCr) newlySkipped.push(entry.path);
      }
      store.triageByPath.value = nextTriages;

      if (newlySkipped.length > 0) {
        const prevReviews = store.reviewsByPath.peek();
        let changed = false;
        const nextReviews = { ...prevReviews };
        for (const p of newlySkipped) {
          const curr = nextReviews[p];
          if (curr && (curr.reviewing || curr.synthesizing)) {
            changed = true;
            nextReviews[p] = { ...curr, reviewing: false, synthesizing: null };
          }
        }
        if (changed) store.reviewsByPath.value = nextReviews;
      }
    }

    if (ev.stage === "l1_done" || ev.stage === "l2_start") {
      const sess = store.mrReviewSession.peek();
      if (sess) {
        const nextEngines: Record<string, MrSessionEngineProgress> = {};
        for (const [id, eng] of Object.entries(sess.engines)) {
          nextEngines[id] =
            eng.status === "pending"
              ? { ...eng, totalFiles: ev.deepCrFiles }
              : eng;
        }
        store.mrReviewSession.value = {
          ...sess,
          totalFiles: ev.deepCrFiles,
          engines: nextEngines,
        };
      }
      const snap = store.snapshot.peek();
      if (sess?.scope === "mr" && snap) {
        const prevProg = store.reviewProgress.peek();
        const reviewedPaths =
          prevProg && prevProg.headSha === snap.head.sha ? prevProg.reviewedPaths : [];
        const totalFiles = Math.max(ev.deepCrFiles, reviewedPaths.length);
        store.reviewProgress.value = {
          status: "in_progress",
          headSha: snap.head.sha,
          totalFiles,
          reviewedPaths,
          remainingCount: Math.max(0, totalFiles - reviewedPaths.length),
          updatedAt: new Date().toISOString(),
        };
      }
    }
  });
}

function mergeEngineStatesOnDone(
  currStates: FileReviewRuntimeState["engineStates"],
  incomingResults: EngineReviewResult[],
  isLoadBalance: boolean,
  includeNewEngines: boolean,
) {
  const byId = new Map(incomingResults.map((r) => [r.engineId, r]));
  const engineStates = currStates
    .filter((e) => !isLoadBalance || byId.has(e.engineId) || e.status !== "pending")
    .map((e) => {
      const r = byId.get(e.engineId);
      if (!r) return e;
      return {
        ...e,
        engineName: r.engineName || e.engineName,
        model: r.model || e.model,
        status: r.error ? ("error" as const) : ("done" as const),
        result: r,
        error: r.error,
      };
    });

  if (includeNewEngines) {
    for (const r of incomingResults) {
      if (!engineStates.some((e) => e.engineId === r.engineId)) {
        engineStates.push({
          engineId: r.engineId,
          engineName: r.engineName,
          model: r.model,
          status: r.error ? "error" : "done",
          result: r,
          error: r.error,
        });
      }
    }
  }
  return engineStates;
}

function resolveResultPath(res: { path?: string; items?: readonly { path?: string }[] }): string | undefined {
  if (res.path) return res.path;
  return res.items?.find((it) => Boolean(it.path))?.path;
}

export function applyDoneEvent(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  ev: Extract<ReviewStreamEvent, { type: "done" }>,
) {
  batch(() => {
    const next = { ...store.reviewsByPath.peek() };
    const resolvedMrPaths: string[] = [];

    if (ev.byPath) {
      for (const [p, entry] of Object.entries(ev.byPath)) {
        const curr = next[p] ?? defaultFileRuntimeState(false);
        const engineStates = mergeEngineStatesOnDone(
          curr.engineStates,
          entry.engines ?? [],
          ctx.isLoadBalance,
          true,
        );
        next[p] = {
          ...curr,
          reviewing: false,
          synthesizing: null,
          synthesis: entry.synthesis ?? curr.synthesis,
          engineStates,
        };
      }
    } else if (ctx.fallbackPath && ev.engines) {
      const curr = next[ctx.fallbackPath] ?? defaultFileRuntimeState(false);
      const engineStates = mergeEngineStatesOnDone(
        curr.engineStates,
        ev.engines,
        ctx.isLoadBalance,
        false,
      );
      next[ctx.fallbackPath] = {
        ...curr,
        reviewing: false,
        synthesizing: null,
        synthesis: ev.synthesis ?? (curr.synthesisError ? null : curr.synthesis),
        engineStates,
      };
    } else {
      const enginesByPath = new Map<string, EngineReviewResult[]>();
      for (const res of ev.engines ?? []) {
        const p = resolveResultPath(res as EngineReviewResult & { path?: string });
        if (!p) continue;
        const list = enginesByPath.get(p) ?? [];
        list.push(res);
        enginesByPath.set(p, list);
      }
      for (const [p, results] of enginesByPath) {
        resolvedMrPaths.push(p);
        const curr = next[p] ?? defaultFileRuntimeState(false);
        const engineStates = mergeEngineStatesOnDone(
          curr.engineStates,
          results,
          ctx.isLoadBalance,
          true,
        );
        next[p] = {
          ...curr,
          reviewing: false,
          synthesizing: null,
          engineStates,
        };
      }
      for (const syn of ev.syntheses ?? []) {
        const p = resolveResultPath(syn as typeof syn & { path?: string });
        if (!p) continue;
        resolvedMrPaths.push(p);
        const curr = next[p] ?? defaultFileRuntimeState(false);
        next[p] = {
          ...curr,
          reviewing: false,
          synthesizing: null,
          synthesis: syn,
          synthesisError: null,
        };
      }
      for (const skippedPath of ev.skippedFiles ?? []) {
        const curr = next[skippedPath];
        if (curr && (curr.reviewing || curr.synthesizing)) {
          next[skippedPath] = { ...curr, reviewing: false, synthesizing: null };
        }
      }
    }

    for (const p of ctx.targetSet) {
      const st = next[p];
      if (st && (st.reviewing || st.synthesizing)) {
        next[p] = { ...st, reviewing: false, synthesizing: null };
      }
    }
    store.reviewsByPath.value = next;

    const sess = store.mrReviewSession.peek();
    if (sess) {
      const engines: Record<string, MrSessionEngineProgress> = {};
      for (const [id, eng] of Object.entries(sess.engines)) {
        engines[id] =
          eng.status === "pending" || eng.status === "running"
            ? { ...eng, status: "done" }
            : eng;
      }
      store.mrReviewSession.value = {
        ...sess,
        running: false,
        paused: false,
        cancelled: false,
        synthesizing: null,
        engines,
        summary: ev.summary ?? sess.summary,
        reviewedFiles: ev.reviewedFiles ?? sess.totalFiles,
        totalFiles: ev.totalFiles ?? sess.totalFiles,
      };
      const snap = store.snapshot.peek();
      if (sess.scope === "mr" && snap) {
        if (ev.progress) {
          store.reviewProgress.value = ev.progress;
        } else {
          const prevProg = store.reviewProgress.peek();
          const mergedSet = new Set<string>(
            prevProg && prevProg.headSha === snap.head.sha ? prevProg.reviewedPaths : [],
          );
          for (const p of Object.keys(ev.byPath ?? {})) {
            mergedSet.add(p);
          }
          for (const p of resolvedMrPaths) {
            mergedSet.add(p);
          }
          const reviewedPaths = Array.from(mergedSet);
          const totalFiles = ev.totalFiles ?? Math.max(sess.totalFiles, reviewedPaths.length);
          store.reviewProgress.value = {
            status: "completed",
            headSha: snap.head.sha,
            totalFiles,
            reviewedPaths,
            remainingCount: 0,
            updatedAt: new Date().toISOString(),
          };
        }
      }
    }
  });
}
