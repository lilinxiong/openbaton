import fs from "node:fs";
import path from "node:path";
import { readDispatches } from "./dispatch-log.js";
import {
  DAY_MS,
  EMPTY_SAVING,
  aggregateInsightsReport,
  modelsMatch,
  normalizeHostFilter,
  normalizeRange,
  resolveStatusFromResults,
  sumUsage,
} from "./insights-aggregation.js";
import {
  scanAntigravitySessions,
  scanCodexSessions,
  type HostSessionRecord,
} from "./insights-scanners.js";
import type {
  BuildInsightsOptions,
  DispatchRecord,
  InsightRun,
  InsightTask,
  InsightsHostFilter,
  InsightsReport,
} from "./insights-types.js";
import { NATIVE_RESULT_STATUSES, resultsPath, type NativeResultRecord } from "./native.js";
import {
  calculateTasksEquivalentSaving,
  classifyModelTier,
  defaultFlagshipModel,
} from "./pricing.js";

const DEFAULT_MAX_RUNS = 50;
const CORRELATION_LOOKBACK_MS = 60_000;
const CORRELATION_WINDOW_MS = 30 * 60_000;
const RESULT_WINDOW_MS = 4 * 3_600_000;

function readAllNativeResults(
  env: NodeJS.ProcessEnv,
  hostFilter: InsightsHostFilter,
  cutoffMs: number | null,
): NativeResultRecord[] {
  const file = resultsPath(env);
  let raw: string;
  try {
    if (!fs.existsSync(file)) return [];
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }

  const out: NativeResultRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed) as NativeResultRecord;
      if (
        !item ||
        typeof item.cwd !== "string" ||
        typeof item.host !== "string" ||
        typeof item.model !== "string" ||
        typeof item.timestamp !== "string" ||
        !(NATIVE_RESULT_STATUSES as readonly string[]).includes(item.status)
      ) {
        continue;
      }
      if (hostFilter !== "all" && item.host.toLowerCase() !== hostFilter) continue;
      const ts = Date.parse(item.timestamp);
      if (Number.isNaN(ts)) continue;
      if (cutoffMs !== null && ts < cutoffMs) continue;
      out.push(item);
    } catch {
      // Ignore malformed lines.
    }
  }
  return out;
}

function correlateDispatchResults(
  dispatches: readonly DispatchRecord[],
  results: readonly NativeResultRecord[],
): Map<string, NativeResultRecord[]> {
  const dispatchResults = new Map<string, NativeResultRecord[]>();
  const closedDispatches = new Set<string>();
  const chronoDispatches = [...dispatches].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );
  const chronoResults = [...results].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );

  for (const res of chronoResults) {
    const resMs = Date.parse(res.timestamp);
    const resCwd = path.resolve(res.cwd);
    const eligible = chronoDispatches.filter((dispatch) => {
      if (closedDispatches.has(dispatch.id)) return false;
      if (dispatch.host !== res.host) return false;
      if (path.resolve(dispatch.cwd) !== resCwd) return false;
      if (!modelsMatch(res.model, dispatch.model_id)) return false;
      const dispatchMs = Date.parse(dispatch.timestamp);
      return resMs >= dispatchMs - 5_000 && resMs <= dispatchMs + RESULT_WINDOW_MS;
    });
    if (eligible.length === 0) continue;

    // Prefer an open dispatch with no results yet (oldest first), else latest open retry dispatch
    const target =
      eligible.find((dispatch) => (dispatchResults.get(dispatch.id)?.length ?? 0) === 0) ||
      eligible[eligible.length - 1];
    const list = dispatchResults.get(target.id) || [];
    list.push(res);
    dispatchResults.set(target.id, list);
    if (res.status === "completed") {
      closedDispatches.add(target.id);
    }
  }

  return dispatchResults;
}

function correlateDispatchSessions(
  dispatches: readonly DispatchRecord[],
  childrenByParent: ReadonlyMap<string, HostSessionRecord[]>,
  standaloneSessions: readonly HostSessionRecord[],
): {
  matchedDispatchesByParent: Map<string, DispatchRecord[]>;
  standaloneMatchedRuns: Array<{ dispatch: DispatchRecord; session: HostSessionRecord }>;
  unmatchedDispatches: DispatchRecord[];
} {
  const usedSessionIds = new Set<string>();
  const matchedDispatchesByParent = new Map<string, DispatchRecord[]>();
  const standaloneMatchedRuns: Array<{
    dispatch: DispatchRecord;
    session: HostSessionRecord;
  }> = [];
  const unmatchedDispatches: DispatchRecord[] = [];
  const allWorkers = [...childrenByParent.values()].flat();

  for (const dispatch of dispatches) {
    const dispatchMs = Date.parse(dispatch.timestamp);
    const dispatchCwd = path.resolve(dispatch.cwd);

    const findBestCandidate = (pool: readonly HostSessionRecord[]): HostSessionRecord | null => {
      let best: HostSessionRecord | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const candidate of pool) {
        if (usedSessionIds.has(candidate.id)) continue;
        if (candidate.host !== dispatch.host) continue;
        if (candidate.cwd && path.resolve(candidate.cwd) !== dispatchCwd) continue;
        const candMs = Date.parse(candidate.timestamp);
        if (
          candMs < dispatchMs - CORRELATION_LOOKBACK_MS ||
          candMs > dispatchMs + CORRELATION_WINDOW_MS
        ) {
          continue;
        }
        const modelPenalty = modelsMatch(candidate.model, dispatch.model_id) ? 0 : 10_000_000;
        const cwdPenalty = candidate.cwd ? 0 : 1_000_000;
        const score = modelPenalty + cwdPenalty + Math.abs(candMs - dispatchMs);
        if (score < bestScore) {
          bestScore = score;
          best = candidate;
        }
      }
      return best;
    };

    const workerMatch = findBestCandidate(allWorkers);
    if (workerMatch && workerMatch.parentId) {
      usedSessionIds.add(workerMatch.id);
      const list = matchedDispatchesByParent.get(workerMatch.parentId) || [];
      list.push(dispatch);
      matchedDispatchesByParent.set(workerMatch.parentId, list);
      continue;
    }

    const standaloneMatch = findBestCandidate(standaloneSessions);
    if (standaloneMatch) {
      usedSessionIds.add(standaloneMatch.id);
      standaloneMatchedRuns.push({ dispatch, session: standaloneMatch });
      continue;
    }

    unmatchedDispatches.push(dispatch);
  }

  return { matchedDispatchesByParent, standaloneMatchedRuns, unmatchedDispatches };
}

function appendMultiAgentGroupRuns(params: {
  runs: InsightRun[];
  observedRunIds: Set<string>;
  childrenByParent: ReadonlyMap<string, HostSessionRecord[]>;
  rootById: ReadonlyMap<string, HostSessionRecord>;
  matchedDispatchesByParent: ReadonlyMap<string, DispatchRecord[]>;
  dispatchResults: ReadonlyMap<string, NativeResultRecord[]>;
}): void {
  const {
    runs,
    observedRunIds,
    childrenByParent,
    rootById,
    matchedDispatchesByParent,
    dispatchResults,
  } = params;

  for (const [parentId, workers] of childrenByParent.entries()) {
    const rootSession = rootById.get(parentId) || null;
    const correlatedDispatches = matchedDispatchesByParent.get(parentId) || [];
    const primaryDispatch = correlatedDispatches[0] || null;

    const isBatonGroup =
      correlatedDispatches.length > 0 ||
      Boolean(rootSession?.batonAttributed) ||
      workers.some((worker) => Boolean(worker.batonAttributed));
    if (!isBatonGroup) continue;

    const sortedWorkers = [...workers].sort(
      (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
    );

    const rootModes = rootSession?.detectedWorkModes || [];
    const workerTasks: InsightTask[] = sortedWorkers.map((worker, index) => {
      const matchedDispatch = correlatedDispatches[index] || primaryDispatch;
      const matchedRes = matchedDispatch ? dispatchResults.get(matchedDispatch.id) || [] : [];
      const resSummary =
        matchedRes.length > 0
          ? resolveStatusFromResults(matchedRes)
          : {
              accepted: worker.status !== "failed",
              retries: 0,
              status: worker.status,
            };
      const workerModel = worker.model || matchedDispatch?.model_id || "unknown";
      const taskWorkMode =
        matchedDispatch?.work_mode ||
        worker.detectedWorkModes?.[0] ||
        rootModes[index] ||
        (rootModes.length > 0 ? rootModes[rootModes.length - 1] : null);
      const workerAgentName =
        worker.agentName?.trim() || matchedRes[0]?.native_handle?.trim() || null;
      return {
        id: worker.id,
        role: "worker",
        model: workerModel,
        tier: classifyModelTier(workerModel),
        effort: worker.effort || matchedDispatch?.reasoning_effort || null,
        status: resSummary.status,
        note: worker.title || matchedDispatch?.goal || worker.agentName || worker.id,
        usage: worker.usage,
        agent_name: workerAgentName,
        work_mode: taskWorkMode,
        timestamp: worker.endTimestamp || worker.timestamp,
      };
    });

    const tasks: InsightTask[] = [];
    if (rootSession) {
      const rootModel = rootSession.model || defaultFlagshipModel(rootSession.host);
      tasks.push({
        id: rootSession.id,
        role: "root",
        model: rootModel,
        tier: classifyModelTier(rootModel),
        effort: rootSession.effort,
        status: rootSession.status,
        note: rootSession.title,
        usage: rootSession.usage,
        agent_name: rootSession.agentName?.trim() || null,
      });
    }
    tasks.push(...workerTasks);

    const workerUsage = sumUsage(sortedWorkers.map((item) => item.usage));
    const totalUsage = sumUsage([rootSession?.usage ?? null, workerUsage]);
    const primaryWorker = [...sortedWorkers].sort(
      (left, right) => (right.usage?.total_tokens ?? 0) - (left.usage?.total_tokens ?? 0),
    )[0];
    const workerModel = primaryWorker?.model || primaryDispatch?.model_id || "unknown";
    const hostName = rootSession?.host || sortedWorkers[0].host;

    const allMatchedRes = correlatedDispatches.flatMap(
      (item) => dispatchResults.get(item.id) || [],
    );
    const hasObservedResults = allMatchedRes.length > 0;
    const resState = resolveStatusFromResults(allMatchedRes);
    const runId = parentId;
    if (hasObservedResults) observedRunIds.add(runId);

    const avgBriefChars = correlatedDispatches.length
      ? Math.round(
          correlatedDispatches.reduce((sum, item) => sum + item.brief_chars, 0) /
            correlatedDispatches.length,
        )
      : null;

    runs.push({
      id: runId,
      timestamp:
        rootSession?.timestamp || primaryDispatch?.timestamp || sortedWorkers[0].timestamp,
      host: hostName,
      cwd: rootSession?.cwd || sortedWorkers[0].cwd || primaryDispatch?.cwd || null,
      title: rootSession?.title || primaryDispatch?.goal || sortedWorkers[0].title,
      source: correlatedDispatches.length > 0 ? "baton+host" : "host-session",
      work_mode:
        primaryDispatch?.work_mode ||
        workerTasks.find((t) => Boolean(t.work_mode))?.work_mode ||
        rootModes[0] ||
        null,
      root_model: rootSession?.model || null,
      worker_model: workerModel,
      worker_tier: classifyModelTier(workerModel),
      effort: primaryWorker?.effort || primaryDispatch?.reasoning_effort || null,
      brief_chars: avgBriefChars,
      accepted: hasObservedResults
        ? resState.accepted
        : sortedWorkers.every((worker) => worker.status !== "failed"),
      retries: resState.retries,
      elapsed_ms:
        rootSession?.elapsedMs ??
        sortedWorkers.reduce<number | null>(
          (max, worker) =>
            worker.elapsedMs !== null ? Math.max(max ?? 0, worker.elapsedMs) : max,
          null,
        ),
      usage: totalUsage,
      worker_usage: workerUsage,
      saving: calculateTasksEquivalentSaving({
        tasks: workerTasks.map((task) => ({ model: task.model, usage: task.usage })),
        baselineModel: rootSession?.model,
        host: hostName,
      }),
      tasks,
    });
  }
}

function appendStandaloneAndDispatchRuns(params: {
  runs: InsightRun[];
  observedRunIds: Set<string>;
  standaloneMatchedRuns: ReadonlyArray<{
    dispatch: DispatchRecord;
    session: HostSessionRecord;
  }>;
  unmatchedDispatches: readonly DispatchRecord[];
  dispatchResults: ReadonlyMap<string, NativeResultRecord[]>;
}): void {
  const {
    runs,
    observedRunIds,
    standaloneMatchedRuns,
    unmatchedDispatches,
    dispatchResults,
  } = params;

  for (const { dispatch, session } of standaloneMatchedRuns) {
    const matchedRes = dispatchResults.get(dispatch.id) || [];
    const hasObservedResults = matchedRes.length > 0;
    const resState = resolveStatusFromResults(matchedRes);
    if (hasObservedResults) observedRunIds.add(dispatch.id);

    const workerModel = session.model || dispatch.model_id;
    const workerTier = classifyModelTier(workerModel);
    const workerTask: InsightTask = {
      id: session.id,
      role: "worker",
      model: workerModel,
      tier: workerTier,
      effort: session.effort || dispatch.reasoning_effort,
      status: hasObservedResults ? resState.status : session.status,
      note: dispatch.goal || session.title,
      usage: session.usage,
      agent_name: session.agentName?.trim() || matchedRes[0]?.native_handle?.trim() || null,
    };

    runs.push({
      id: dispatch.id,
      timestamp: dispatch.timestamp,
      host: dispatch.host,
      cwd: dispatch.cwd,
      title: dispatch.goal || session.title,
      source: "baton+host",
      work_mode: dispatch.work_mode,
      root_model: null,
      worker_model: workerModel,
      worker_tier: workerTier,
      effort: workerTask.effort,
      brief_chars: dispatch.brief_chars,
      accepted: hasObservedResults ? resState.accepted : session.status !== "failed",
      retries: resState.retries,
      elapsed_ms: session.elapsedMs,
      usage: session.usage,
      worker_usage: session.usage,
      saving: calculateTasksEquivalentSaving({
        tasks: [{ model: workerModel, usage: session.usage }],
        host: dispatch.host,
      }),
      tasks: [workerTask],
    });
  }

  for (const dispatch of unmatchedDispatches) {
    const matchedRes = dispatchResults.get(dispatch.id) || [];
    const hasObservedResults = matchedRes.length > 0;
    const resState = resolveStatusFromResults(matchedRes);
    if (hasObservedResults) observedRunIds.add(dispatch.id);

    const workerTier = classifyModelTier(dispatch.model_id);
    const workerTask: InsightTask = {
      id: dispatch.id,
      role: "worker",
      model: dispatch.model_id,
      tier: workerTier,
      effort: dispatch.reasoning_effort,
      status: hasObservedResults ? resState.status : "unknown",
      note: dispatch.goal,
      usage: null,
      agent_name: matchedRes[0]?.native_handle?.trim() || null,
    };

    runs.push({
      id: dispatch.id,
      timestamp: dispatch.timestamp,
      host: dispatch.host,
      cwd: dispatch.cwd,
      title: dispatch.goal,
      source: "baton-dispatch",
      work_mode: dispatch.work_mode,
      root_model: null,
      worker_model: dispatch.model_id,
      worker_tier: workerTier,
      effort: dispatch.reasoning_effort,
      brief_chars: dispatch.brief_chars,
      accepted: resState.accepted,
      retries: resState.retries,
      elapsed_ms: null,
      usage: null,
      worker_usage: null,
      saving: { ...EMPTY_SAVING },
      tasks: [workerTask],
    });
  }
}

/**
 * Build the aggregated Efficiency & Usage Insights report by correlating
 * `~/.baton/dispatches.jsonl`, `~/.baton/results.jsonl`, and local host sessions
 * (Antigravity + Codex) in read-only mode.
 */
export async function buildInsightsReport(
  options: BuildInsightsOptions = {},
): Promise<InsightsReport> {
  const env = options.env || process.env;
  const range = normalizeRange(options.range);
  const host = normalizeHostFilter(options.host);
  const now = options.now || new Date();
  const maxRuns =
    options.maxRuns && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;

  const cutoffMs =
    range === "7d"
      ? now.getTime() - 7 * DAY_MS
      : range === "30d"
        ? now.getTime() - 30 * DAY_MS
        : null;
  const sinceDate = cutoffMs !== null ? new Date(cutoffMs) : undefined;

  const dispatches = readDispatches({ env, host, since: sinceDate });
  const results = readAllNativeResults(env, host, cutoffMs);

  const [agySessions, codexSessions] = await Promise.all([
    host === "all" || host === "agy"
      ? scanAntigravitySessions(env, { cutoffMs })
      : Promise.resolve([]),
    host === "all" || host === "codex"
      ? scanCodexSessions(env, { cutoffMs })
      : Promise.resolve([]),
  ]);

  const rawHostSessions = [...agySessions, ...codexSessions];
  const allHostSessions = rawHostSessions.filter((session) => {
    if (cutoffMs === null) return true;
    const endTs = session.endTimestamp ? Date.parse(session.endTimestamp) : NaN;
    const startTs = Date.parse(session.timestamp);
    const activeTs = !Number.isNaN(endTs) ? endTs : startTs;
    return !Number.isNaN(activeTs) && activeTs >= cutoffMs;
  });

  const rootById = new Map<string, HostSessionRecord>();
  const childrenByParent = new Map<string, HostSessionRecord[]>();
  for (const session of allHostSessions) {
    if (session.parentId) {
      const list = childrenByParent.get(session.parentId) || [];
      list.push(session);
      childrenByParent.set(session.parentId, list);
    } else {
      rootById.set(session.id, session);
    }
  }

  const standaloneSessions = [...rootById.values()].filter(
    (session) => !childrenByParent.has(session.id),
  );

  const dispatchResults = correlateDispatchResults(dispatches, results);
  const { matchedDispatchesByParent, standaloneMatchedRuns, unmatchedDispatches } =
    correlateDispatchSessions(dispatches, childrenByParent, standaloneSessions);

  const runs: InsightRun[] = [];
  const observedRunIds = new Set<string>();

  appendMultiAgentGroupRuns({
    runs,
    observedRunIds,
    childrenByParent,
    rootById,
    matchedDispatchesByParent,
    dispatchResults,
  });
  appendStandaloneAndDispatchRuns({
    runs,
    observedRunIds,
    standaloneMatchedRuns,
    unmatchedDispatches,
    dispatchResults,
  });

  runs.sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));

  return aggregateInsightsReport({
    runs,
    dispatches,
    results,
    range,
    host,
    now,
    maxRuns,
    observedRunIds,
  });
}

export {
  agyDataDir,
  codexHomeDir,
  scanAntigravitySessions,
  scanCodexSessions,
  type HostSessionRecord,
  type ScanHostOptions,
} from "./insights-scanners.js";
export type * from "./insights-types.js";
