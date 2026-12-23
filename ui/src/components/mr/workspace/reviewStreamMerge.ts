import { batch } from "@preact/signals";
import type {
  EngineReviewResult,
  MrConfigResponse,
  MrFunnelL1Status,
  MrReviewComment,
  MrReviewEngineKind,
  ReviewHunkItem,
  ReviewRisk,
  ReviewStreamEvent,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { getReviewFindingKey, upsertReviewItems } from "../diffUtils";
import type { MrWorkspaceStore } from "./mrSignals";
import type { MrEngineRiskCounts, MrSessionEngineProgress } from "./types";

export interface ReviewStreamReducerContext {
  seq: number;
  controller: AbortController;
  cfg: MrConfigResponse;
  isLoadBalance: boolean;
  targetSet: Set<string>;
  fallbackPath?: string;
  engineNameById: Map<string, string>;
  engineKindById: Map<string, MrReviewEngineKind>;
  seenFindingKeysByEngine: Map<string, Map<string, ReviewRisk>>;
  donePathsByEngine: Map<string, Set<string>>;
  synthesizedPaths: Set<string>;
}

export function summarizeEngineRiskMap(
  riskMap: ReadonlyMap<string, ReviewRisk> | undefined,
): { findingsCount: number; riskCounts: MrEngineRiskCounts } {
  let findingsCount = 0;
  let high = 0;
  let medium = 0;
  let low = 0;
  let unknown = 0;
  if (riskMap) {
    for (const risk of riskMap.values()) {
      if (risk === "none") continue;
      findingsCount += 1;
      if (risk === "high") high += 1;
      else if (risk === "medium") medium += 1;
      else if (risk === "low") low += 1;
      else unknown += 1;
    }
  }
  return { findingsCount, riskCounts: { high, medium, low, unknown } };
}

export function syncEngineItemsIntoRiskMap(
  seenFindingKeysByEngine: Map<string, Map<string, ReviewRisk>>,
  engineId: string,
  filePath: string,
  items: readonly ReviewHunkItem[],
  replacePath = false,
): void {
  const seen = seenFindingKeysByEngine.get(engineId) ?? new Map<string, ReviewRisk>();
  const prefix = `${filePath}\0`;
  if (replacePath) {
    for (const key of seen.keys()) {
      if (key.startsWith(prefix)) {
        seen.delete(key);
      }
    }
  }
  for (const it of items) {
    seen.set(`${prefix}${getReviewFindingKey(it)}`, it.risk);
  }
  seenFindingKeysByEngine.set(engineId, seen);
}

function hasSameEngineRiskCounts(
  a: MrEngineRiskCounts | undefined,
  b: MrEngineRiskCounts | undefined,
): boolean {
  return (
    (a?.high ?? 0) === (b?.high ?? 0) &&
    (a?.medium ?? 0) === (b?.medium ?? 0) &&
    (a?.low ?? 0) === (b?.low ?? 0) &&
    (a?.unknown ?? 0) === (b?.unknown ?? 0)
  );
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
  opts?: { currentPath?: string; engineName?: string; model?: string; reused?: boolean },
) {
  const doneSet = ctx.donePathsByEngine.get(engineId) ?? new Set<string>();
  const isNew = !doneSet.has(filePath);
  doneSet.add(filePath);
  ctx.donePathsByEngine.set(engineId, doneSet);

  const sess = store.mrReviewSession.peek();
  if (!sess) return;
  const existing: MrSessionEngineProgress = sess.engines[engineId] ?? {
    engineId,
    engineName: opts?.engineName || ctx.engineNameById.get(engineId) || engineId,
    model: opts?.model,
    status: "running" as const,
    findingsCount: 0,
    riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
  };
  store.mrReviewSession.value = {
    ...sess,
    engines: {
      ...sess.engines,
      [engineId]: {
        ...existing,
        ...(opts?.currentPath ? { currentPath: opts.currentPath } : {}),
        doneFiles: Math.max(existing.doneFiles ?? 0, doneSet.size),
        reusedFiles: (existing.reusedFiles ?? 0) + (isNew && opts?.reused ? 1 : 0),
        roundReviewedFiles: (existing.roundReviewedFiles ?? 0) + (isNew && !opts?.reused ? 1 : 0),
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
    riskReview: sess.riskReview,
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
  batch(() => {
    const prev = store.reviewsByPath.peek();
    const curr = prev[filePath] ?? defaultFileRuntimeState(true);
    const resolvedName = engineName || ctx.engineNameById.get(engineId) || engineId;
    const idx = curr.engineStates.findIndex((e) => e.engineId === engineId);
    const prevEntry = idx >= 0 ? curr.engineStates[idx] : undefined;
    const mergedItems = upsertReviewItems(prevEntry?.result?.items ?? [], incomingItems);
    syncEngineItemsIntoRiskMap(ctx.seenFindingKeysByEngine, engineId, filePath, mergedItems, true);
    const summary = summarizeEngineRiskMap(ctx.seenFindingKeysByEngine.get(engineId));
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

    const sess = store.mrReviewSession.peek();
    if (sess) {
      const prevEng = sess.engines[engineId] ?? {
        engineId,
        engineName: resolvedName,
        model,
        status: "running" as const,
        findingsCount: 0,
        riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
      };
      const needsStatusTransition = prevEng.status === "pending";
      const countsChanged =
        prevEng.findingsCount !== summary.findingsCount ||
        !hasSameEngineRiskCounts(prevEng.riskCounts, summary.riskCounts);
      if (needsStatusTransition || countsChanged) {
        store.mrReviewSession.value = {
          ...sess,
          engines: {
            ...sess.engines,
            [engineId]: {
              ...prevEng,
              status: needsStatusTransition ? "running" : prevEng.status,
              findingsCount: summary.findingsCount,
              riskCounts: summary.riskCounts,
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
  if (!result.error || result.items.length > 0) {
    syncEngineItemsIntoRiskMap(ctx.seenFindingKeysByEngine, engineId, filePath, result.items, true);
  }
  const summary = summarizeEngineRiskMap(ctx.seenFindingKeysByEngine.get(engineId));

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

    const sess = store.mrReviewSession.peek();
    if (sess) {
      const prevEng = sess.engines[engineId] ?? {
        engineId,
        engineName: resolvedName,
        model: result.model,
        status: result.error ? ("error" as const) : ("running" as const),
        findingsCount: 0,
        riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
      };
      const countsChanged =
        !sess.engines[engineId] ||
        prevEng.findingsCount !== summary.findingsCount ||
        !hasSameEngineRiskCounts(prevEng.riskCounts, summary.riskCounts);
      if (countsChanged) {
        store.mrReviewSession.value = {
          ...sess,
          engines: {
            ...sess.engines,
            [engineId]: {
              ...prevEng,
              findingsCount: summary.findingsCount,
              riskCounts: summary.riskCounts,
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
      l1RequestsDone: ev.l1RequestsDone ?? (preservePrev ? prev?.l1RequestsDone : undefined),
      l1RequestsTotal: ev.l1RequestsTotal ?? (preservePrev ? prev?.l1RequestsTotal : undefined),
      l1InFlight: ev.l1InFlight ?? (preservePrev ? prev?.l1InFlight : undefined),
      l1Concurrency: ev.l1Concurrency ?? (preservePrev ? prev?.l1Concurrency : undefined),
      l1EtaSeconds: ev.l1EtaSeconds ?? (preservePrev ? prev?.l1EtaSeconds : undefined),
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
          riskReview: sess.riskReview,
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

export function applyReviewsPrunedEvent(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  ev: Extract<ReviewStreamEvent, { type: "reviews_pruned" }>,
) {
  const removedPathSet = new Set(ev.removedPaths);
  const removedEngineSet = new Set(ev.removedEngineIds);

  batch(() => {
    for (const engineId of removedEngineSet) {
      ctx.seenFindingKeysByEngine.delete(engineId);
      ctx.donePathsByEngine.delete(engineId);
    }
    if (removedPathSet.size > 0) {
      for (const riskMap of ctx.seenFindingKeysByEngine.values()) {
        for (const key of Array.from(riskMap.keys())) {
          const sepIdx = key.indexOf("\0");
          const filePath = sepIdx >= 0 ? key.slice(0, sepIdx) : "";
          if (removedPathSet.has(filePath)) {
            riskMap.delete(key);
          }
        }
      }
      for (const doneSet of ctx.donePathsByEngine.values()) {
        for (const p of removedPathSet) {
          doneSet.delete(p);
        }
      }
    }

    const prev = store.reviewsByPath.peek();
    const next: Record<string, FileReviewRuntimeState> = {};
    for (const [filePath, state] of Object.entries(prev)) {
      if (removedPathSet.has(filePath)) {
        continue;
      }
      const nextEngineStates =
        removedEngineSet.size > 0
          ? state.engineStates.filter((e) => !removedEngineSet.has(e.engineId))
          : state.engineStates;
      const nextSynthesis = ev.clearedSynthesis ? null : state.synthesis;
      const nextSynthesizing = ev.clearedSynthesis ? null : state.synthesizing;
      const nextSynthesisError = ev.clearedSynthesis ? null : state.synthesisError;
      if (
        !state.reviewing &&
        !nextSynthesizing &&
        !state.streamError &&
        nextEngineStates.length === 0 &&
        nextSynthesis === null
      ) {
        continue;
      }
      next[filePath] = {
        ...state,
        engineStates: nextEngineStates,
        synthesis: nextSynthesis,
        synthesizing: nextSynthesizing,
        synthesisError: nextSynthesisError,
      };
    }
    store.reviewsByPath.value = next;

    const sess = store.mrReviewSession.peek();
    if (sess) {
      const nextEngines: Record<string, MrSessionEngineProgress> = {};
      for (const [id, eng] of Object.entries(sess.engines)) {
        if (removedEngineSet.has(id)) continue;
        const summary = summarizeEngineRiskMap(ctx.seenFindingKeysByEngine.get(id));
        nextEngines[id] = {
          ...eng,
          findingsCount: summary.findingsCount,
          riskCounts: summary.riskCounts,
        };
      }
      store.mrReviewSession.value = {
        ...sess,
        ...(ev.clearedSynthesis ? { synthesizing: null, synthesisError: null } : {}),
        engines: nextEngines,
      };
    }
  });
}

export function applyCommentsSyncedEvent(
  store: MrWorkspaceStore,
  ev: {
    comments: MrReviewComment[];
    markdownPath?: string;
    prunedCommentIds?: string[];
  },
) {
  batch(() => {
    store.comments.value = ev.comments;
    if (ev.markdownPath !== undefined) {
      store.markdownPath.value = ev.markdownPath;
    }
    const prevFocused = store.focusedCommentId.peek();
    if (
      prevFocused &&
      (ev.prunedCommentIds?.includes(prevFocused) ||
        !ev.comments.some((c) => c.id === prevFocused))
    ) {
      store.focusedCommentId.value = null;
    }
  });
}

export function applyDoneEvent(
  store: MrWorkspaceStore,
  ctx: ReviewStreamReducerContext,
  ev: Extract<ReviewStreamEvent, { type: "done" }>,
) {
  batch(() => {
    const next = { ...store.reviewsByPath.peek() };
    const resolvedMrPaths: string[] = [];
    const touchedEngines = new Set<string>();
    const recordDoneEngineResults = (filePath: string, results: readonly EngineReviewResult[]) => {
      for (const r of results) {
        if (!r.error || r.items.length > 0) {
          syncEngineItemsIntoRiskMap(ctx.seenFindingKeysByEngine, r.engineId, filePath, r.items, true);
          touchedEngines.add(r.engineId);
        }
      }
    };

    if (ev.byPath) {
      for (const [p, entry] of Object.entries(ev.byPath)) {
        const curr = next[p] ?? defaultFileRuntimeState(false);
        const entryEngines = entry.engines ?? [];
        recordDoneEngineResults(p, entryEngines);
        const engineStates = mergeEngineStatesOnDone(
          curr.engineStates,
          entryEngines,
          ctx.isLoadBalance,
          true,
        );
        next[p] = {
          ...curr,
          reviewing: false,
          synthesizing: null,
          synthesis: entry.synthesis !== undefined ? entry.synthesis : curr.synthesis,
          engineStates,
        };
      }
    } else if (ctx.fallbackPath && ev.engines) {
      const curr = next[ctx.fallbackPath] ?? defaultFileRuntimeState(false);
      recordDoneEngineResults(ctx.fallbackPath, ev.engines);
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
        synthesis:
          ev.synthesis !== undefined
            ? ev.synthesis
            : curr.synthesisError
              ? null
              : curr.synthesis,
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
        recordDoneEngineResults(p, results);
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

    if (ev.comments !== undefined) {
      applyCommentsSyncedEvent(store, {
        comments: ev.comments,
        markdownPath: ev.markdownPath,
        prunedCommentIds: ev.prunedCommentIds,
      });
    } else if (ev.markdownPath !== undefined) {
      store.markdownPath.value = ev.markdownPath;
    }

    if (ev.reviewConfigSnapshot !== undefined) {
      store.lastReviewConfigSnapshot.value = ev.reviewConfigSnapshot;
    }

    const sess = store.mrReviewSession.peek();
    if (sess) {
      const engines: Record<string, MrSessionEngineProgress> = {};
      for (const [id, eng] of Object.entries(sess.engines)) {
        const summary = summarizeEngineRiskMap(ctx.seenFindingKeysByEngine.get(id));
        const hasSeenRisk = touchedEngines.has(id) || ctx.seenFindingKeysByEngine.has(id);
        const nextFindingsCount = touchedEngines.has(id)
          ? summary.findingsCount
          : Math.max(eng.findingsCount, summary.findingsCount);
        const nextRiskCounts = hasSeenRisk
          ? summary.riskCounts
          : (eng.riskCounts ?? summary.riskCounts);
        engines[id] = {
          ...eng,
          status:
            eng.status === "pending" || eng.status === "running"
              ? "done"
              : eng.status,
          findingsCount: nextFindingsCount,
          riskCounts: nextRiskCounts,
        };
      }
      store.mrReviewSession.value = {
        ...sess,
        running: false,
        paused: false,
        cancelled: false,
        synthesizing: null,
        engines,
        summary: ev.summary ?? sess.summary,
        reviewedFiles: ev.progress?.riskReview ? ev.progress.reviewedPaths.length : ev.reviewedFiles ?? sess.totalFiles,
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
            riskReview: sess.riskReview,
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
