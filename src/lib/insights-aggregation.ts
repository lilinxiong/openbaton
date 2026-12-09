import type {
  DispatchRecord,
  InsightDistItem,
  InsightRun,
  InsightTask,
  InsightTrendPoint,
  InsightTuningHint,
  InsightsHostFilter,
  InsightsRange,
  InsightsReport,
  ModelTier,
  TokenUsage,
} from "./insights-types.js";
import { DAY_MS } from "./insights-sqlite.js";
import { WORK_MODES, type NativeResultRecord, type NativeResultStatus } from "./native.js";
import { classifyModelTier, normalizeModelId, roundUsd } from "./pricing.js";

/** Sum token usage records, returning null when all inputs are null. */
export function sumUsage(usages: ReadonlyArray<TokenUsage | null>): TokenUsage | null {
  let input = 0;
  let cached = 0;
  let output = 0;
  let total = 0;
  let hasAny = false;
  for (const usage of usages) {
    if (!usage) continue;
    hasAny = true;
    input += usage.input_tokens;
    cached += usage.cached_input_tokens;
    output += usage.output_tokens;
    total += usage.total_tokens;
  }
  if (!hasAny) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    total_tokens: total,
  };
}

/** Round a numeric value to 1 decimal place. */
export function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Normalize an untrusted range option to a supported InsightsRange. */
export function normalizeRange(range: unknown): InsightsRange {
  if (range === "7d" || range === "30d" || range === "all") return range;
  return "7d";
}

/** Normalize an untrusted host filter option to a supported InsightsHostFilter. */
export function normalizeHostFilter(host: unknown): InsightsHostFilter {
  if (typeof host !== "string") return "all";
  const normalized = host.trim().toLowerCase();
  if (!normalized || normalized === "all") return "all";
  return normalized;
}

/** Compare two model identifiers after case-folding and normalization. */
export function modelsMatch(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) return false;
  if (left.trim().toLowerCase() === right.trim().toLowerCase()) return true;
  return normalizeModelId(left) === normalizeModelId(right);
}

const STATUS_OUTCOME: Record<NativeResultStatus, InsightTask["status"]> = {
  completed: "completed",
  checkpoint: "retry",
  needs_decision: "retry",
  stalled: "retry",
  blocked: "retry",
  failed: "failed",
};

/** Summarize accepted status and retry count from chronological native result records. */
export function resolveStatusFromResults(records: readonly NativeResultRecord[]): {
  accepted: boolean;
  retries: number;
  status: InsightTask["status"];
} {
  if (records.length === 0) {
    return { accepted: true, retries: 0, status: "completed" };
  }
  const sorted = [...records].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );
  const retries = sorted.filter((item) => item.status !== "completed").length;
  const lastStatus: NativeResultStatus = sorted[sorted.length - 1].status;
  return {
    accepted: lastStatus === "completed",
    retries,
    status: STATUS_OUTCOME[lastStatus],
  };
}

function toDistItems(
  buckets: Map<string, { runs: number; tokens: number }>,
  totalRuns: number,
  totalTokens: number,
): InsightDistItem[] {
  const useTokens = totalTokens > 0;
  const denom = useTokens ? totalTokens : totalRuns;
  return [...buckets.entries()]
    .map(([key, bucket]) => ({
      key,
      runs: bucket.runs,
      tokens: bucket.tokens,
      pct: denom > 0 ? round1(((useTokens ? bucket.tokens : bucket.runs) / denom) * 100) : 0,
    }))
    .sort((left, right) =>
      useTokens
        ? right.tokens - left.tokens || right.runs - left.runs
        : right.runs - left.runs || right.tokens - left.tokens,
    );
}

function formatLocalDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function toLocalDay(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 10);
  return formatLocalDay(new Date(ms));
}

interface TrendEntry {
  day: string;
  tier: ModelTier;
  mode: string;
  host: string;
  model: string;
  tokens: number;
}

function rankBuckets(
  totals: Map<string, { runs: number; tokens: number }>,
): string[] {
  return [...totals.entries()]
    .sort(
      (a, b) =>
        b[1].tokens - a[1].tokens ||
        b[1].runs - a[1].runs ||
        a[0].localeCompare(b[0]),
    )
    .map(([key]) => key);
}

function initZeroRecord(keys: readonly string[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const key of keys) {
    out[key] = 0;
  }
  return out;
}

function buildTrend(
  entries: ReadonlyArray<TrendEntry>,
  range: InsightsRange,
  now: Date,
  trendModes: readonly string[],
): { trend: InsightTrendPoint[]; trendHosts: string[] } {
  // Pre-compute calendar days for 7d / 30d windows so host ranking matches visible days.
  const spanDays = range === "7d" ? 7 : range === "30d" ? 30 : 0;
  const windowDays: string[] = [];
  const windowDaySet = new Set<string>();
  if (spanDays > 0) {
    const endLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    for (let offset = spanDays - 1; offset >= 0; offset -= 1) {
      const dt = new Date(endLocal.getTime() - offset * DAY_MS);
      const day = formatLocalDay(dt);
      windowDays.push(day);
      windowDaySet.add(day);
    }
  }

  const activeEntries =
    spanDays > 0 ? entries.filter((entry) => windowDaySet.has(entry.day)) : entries;

  const hostTotals = new Map<string, { runs: number; tokens: number }>();
  for (const entry of activeEntries) {
    const h = hostTotals.get(entry.host) || { runs: 0, tokens: 0 };
    h.runs += 1;
    h.tokens += entry.tokens;
    hostTotals.set(entry.host, h);
  }
  const trendHosts = rankBuckets(hostTotals);

  type InitializedTrendPoint = InsightTrendPoint & {
    by_mode_runs: Record<string, number>;
    by_mode_tokens: Record<string, number>;
    by_mode_models: Record<string, Array<{ model: string; runs: number; tokens: number }>>;
    by_host_runs: Record<string, number>;
    by_host_tokens: Record<string, number>;
    by_model_runs: Record<string, number>;
    by_model_tokens: Record<string, number>;
  };

  const byDay = new Map<string, InitializedTrendPoint>();
  const dayModeModels = new Map<
    string,
    Map<string, Map<string, { runs: number; tokens: number }>>
  >();

  const makeEmptyPoint = (day: string): InitializedTrendPoint => ({
    day,
    light_runs: 0,
    heavy_runs: 0,
    light_tokens: 0,
    heavy_tokens: 0,
    by_mode_runs: initZeroRecord(trendModes),
    by_mode_tokens: initZeroRecord(trendModes),
    by_mode_models: {},
    by_host_runs: initZeroRecord(trendHosts),
    by_host_tokens: initZeroRecord(trendHosts),
    by_model_runs: {},
    by_model_tokens: {},
  });

  for (const day of windowDays) {
    byDay.set(day, makeEmptyPoint(day));
  }

  for (const entry of activeEntries) {
    let point = byDay.get(entry.day);
    if (!point) {
      point = makeEmptyPoint(entry.day);
      byDay.set(entry.day, point);
    }
    if (entry.tier === "light") {
      point.light_runs += 1;
      point.light_tokens += entry.tokens;
    } else {
      point.heavy_runs += 1;
      point.heavy_tokens += entry.tokens;
    }

    point.by_mode_runs[entry.mode] = (point.by_mode_runs[entry.mode] || 0) + 1;
    point.by_mode_tokens[entry.mode] = (point.by_mode_tokens[entry.mode] || 0) + entry.tokens;
    point.by_host_runs[entry.host] = (point.by_host_runs[entry.host] || 0) + 1;
    point.by_host_tokens[entry.host] = (point.by_host_tokens[entry.host] || 0) + entry.tokens;

    const modelName = (entry.model || "unknown").trim() || "unknown";
    point.by_model_runs[modelName] = (point.by_model_runs[modelName] || 0) + 1;
    point.by_model_tokens[modelName] = (point.by_model_tokens[modelName] || 0) + entry.tokens;

    let modeMap = dayModeModels.get(entry.day);
    if (!modeMap) {
      modeMap = new Map();
      dayModeModels.set(entry.day, modeMap);
    }
    let modelMap = modeMap.get(entry.mode);
    if (!modelMap) {
      modelMap = new Map();
      modeMap.set(entry.mode, modelMap);
    }
    const cur = modelMap.get(modelName) || { runs: 0, tokens: 0 };
    cur.runs += 1;
    cur.tokens += entry.tokens;
    modelMap.set(modelName, cur);
  }

  for (const [day, point] of byDay.entries()) {
    const modeMap = dayModeModels.get(day);
    if (!modeMap) continue;
    const byModeModels: Record<string, Array<{ model: string; runs: number; tokens: number }>> = {};
    for (const [mode, modelMap] of modeMap.entries()) {
      byModeModels[mode] = [...modelMap.entries()]
        .map(([model, stats]) => ({ model, runs: stats.runs, tokens: stats.tokens }))
        .sort((a, b) => b.tokens - a.tokens || b.runs - a.runs);
    }
    point.by_mode_models = byModeModels;
  }

  return {
    trend: [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day)),
    trendHosts,
  };
}

function computeTuningHint(
  runs: readonly InsightRun[],
  observedRunIds: ReadonlySet<string>,
): InsightTuningHint | null {
  const groups = new Map<
    string,
    { host: string; work_mode: string; samples: number; retriedOrFailed: number }
  >();

  for (const run of runs) {
    if (!run.work_mode || !observedRunIds.has(run.id)) continue;
    const key = `${run.host}:${run.work_mode}`;
    let group = groups.get(key);
    if (!group) {
      group = { host: run.host, work_mode: run.work_mode, samples: 0, retriedOrFailed: 0 };
      groups.set(key, group);
    }
    group.samples += 1;
    if (run.retries > 0 || !run.accepted) {
      group.retriedOrFailed += 1;
    }
  }

  let best: InsightTuningHint | null = null;
  for (const group of groups.values()) {
    if (group.samples < 3) continue;
    const retryRatePct = round1((group.retriedOrFailed / group.samples) * 100);
    if (retryRatePct < 25) continue;
    if (
      !best ||
      retryRatePct > best.retry_rate_pct ||
      (retryRatePct === best.retry_rate_pct && group.samples > best.sample_count)
    ) {
      best = {
        host: group.host,
        work_mode: group.work_mode,
        retry_rate_pct: retryRatePct,
        sample_count: group.samples,
      };
    }
  }

  return best;
}

/** Aggregate correlated runs, dispatches, and native results into the final InsightsReport. */
export function aggregateInsightsReport(params: {
  runs: InsightRun[];
  dispatches: readonly DispatchRecord[];
  results: readonly NativeResultRecord[];
  range: InsightsRange;
  host: InsightsHostFilter;
  now: Date;
  maxRuns: number;
  observedRunIds: ReadonlySet<string>;
}): InsightsReport {
  const { runs, dispatches, results, range, host, now, maxRuns, observedRunIds } = params;

  const tierBuckets = new Map<string, { runs: number; tokens: number }>();
  const modeBuckets = new Map<string, { runs: number; tokens: number }>();
  const modelBuckets = new Map<string, { runs: number; tokens: number }>();
  const trendEntries: TrendEntry[] = [];
  const observedModes = new Set<string>();
  let hasOtherMode = false;

  let totalTaskCount = 0;
  let totalTaskTokens = 0;
  let offloadedCount = 0;
  const batonHostsWithUsage = new Set<string>();
  const runUsageTotal: TokenUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  let hasRunUsage = false;
  const workerUsageTotal: TokenUsage = {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
  };
  let hasWorkerUsage = false;
  let actualUsdSum = 0;
  let baselineUsdSum = 0;
  let hasSavings = false;
  let totalRunTokensForMode = 0;

  for (const run of runs) {
    const workerTasks = run.tasks.filter((task) => task.role === "worker");
    const items = workerTasks.length > 0 ? workerTasks : run.tasks;

    for (const task of items) {
      const tokens = task.usage?.total_tokens ?? 0;
      const taskDay = toLocalDay(task.timestamp || run.timestamp);
      totalTaskCount += 1;
      totalTaskTokens += tokens;
      if (task.tier !== "flagship") offloadedCount += 1;

      const tierBucket = tierBuckets.get(task.tier) || { runs: 0, tokens: 0 };
      tierBucket.runs += 1;
      tierBucket.tokens += tokens;
      tierBuckets.set(task.tier, tierBucket);

      const modelKey = (task.model || "unknown").trim() || "unknown";
      const modelBucket = modelBuckets.get(modelKey) || { runs: 0, tokens: 0 };
      modelBucket.runs += 1;
      modelBucket.tokens += tokens;
      modelBuckets.set(modelKey, modelBucket);

      const taskMode = task.work_mode || run.work_mode || null;
      const entryMode = taskMode ? String(taskMode) : "other";
      if (taskMode) {
        observedModes.add(String(taskMode));
      } else {
        hasOtherMode = true;
      }
      const entryHost = (run.host || "unknown").trim().toLowerCase() || "unknown";
      trendEntries.push({
        day: taskDay,
        tier: task.tier,
        mode: entryMode,
        host: entryHost,
        model: modelKey,
        tokens,
      });
    }

    const workerRunTokens = run.worker_usage?.total_tokens ?? 0;
    const modeKey = run.work_mode || "unspecified";
    const modeBucket = modeBuckets.get(modeKey) || { runs: 0, tokens: 0 };
    modeBucket.runs += 1;
    modeBucket.tokens += workerRunTokens;
    modeBuckets.set(modeKey, modeBucket);
    totalRunTokensForMode += workerRunTokens;

    if (run.usage || run.worker_usage) {
      batonHostsWithUsage.add(run.host);
    }
    if (run.usage) {
      hasRunUsage = true;
      runUsageTotal.input_tokens += run.usage.input_tokens;
      runUsageTotal.cached_input_tokens += run.usage.cached_input_tokens;
      runUsageTotal.output_tokens += run.usage.output_tokens;
      runUsageTotal.total_tokens += run.usage.total_tokens;
    }
    if (run.worker_usage) {
      hasWorkerUsage = true;
      workerUsageTotal.input_tokens += run.worker_usage.input_tokens;
      workerUsageTotal.cached_input_tokens += run.worker_usage.cached_input_tokens;
      workerUsageTotal.output_tokens += run.worker_usage.output_tokens;
      workerUsageTotal.total_tokens += run.worker_usage.total_tokens;
    }
    if (run.saving.actual_usd !== null && run.saving.baseline_usd !== null) {
      hasSavings = true;
      actualUsdSum += run.saving.actual_usd;
      baselineUsdSum += run.saving.baseline_usd;
    }
  }

  const dispatchOffloaded = dispatches.filter(
    (item) => classifyModelTier(item.model_id) !== "flagship",
  ).length;
  const offload_pct =
    dispatches.length > 0
      ? round1((dispatchOffloaded / dispatches.length) * 100)
      : totalTaskCount > 0
        ? round1((offloadedCount / totalTaskCount) * 100)
        : 0;

  const avg_brief_chars =
    dispatches.length > 0
      ? Math.round(
          dispatches.reduce((sum, item) => sum + item.brief_chars, 0) / dispatches.length,
        )
      : null;

  const effectiveUsageAvailable = batonHostsWithUsage.size > 0;
  const effectiveHostsWithUsage = [...batonHostsWithUsage].sort();

  let total_tokens: number | null = null;
  let worker_tokens: number | null = null;
  let cached_tokens: number | null = null;
  let cache_hit_pct: number | null = null;

  if (effectiveUsageAvailable) {
    const runUsageSum = hasRunUsage ? runUsageTotal : null;
    const workerUsageSum = hasWorkerUsage ? workerUsageTotal : null;

    total_tokens = runUsageSum?.total_tokens ?? workerUsageSum?.total_tokens ?? 0;
    worker_tokens = workerUsageSum?.total_tokens ?? 0;

    const cacheSource =
      workerUsageSum && workerUsageSum.input_tokens > 0 ? workerUsageSum : runUsageSum;
    if (cacheSource && cacheSource.input_tokens > 0) {
      cached_tokens = cacheSource.cached_input_tokens;
      cache_hit_pct = round1(
        (cacheSource.cached_input_tokens / cacheSource.input_tokens) * 100,
      );
    } else {
      cached_tokens = 0;
      cache_hit_pct = null;
    }
  }

  const accepted_rate_pct =
    results.length > 0
      ? round1(
          (results.filter((item) => item.status === "completed").length / results.length) *
            100,
        )
      : null;

  const est_saved_usd = hasSavings ? roundUsd(baselineUsdSum - actualUsdSum) : null;
  const est_saved_pct =
    hasSavings && baselineUsdSum > 0
      ? round1(((baselineUsdSum - actualUsdSum) / baselineUsdSum) * 100)
      : hasSavings
        ? 0
        : null;

  const trendModes: string[] = [...WORK_MODES];
  for (const observed of observedModes) {
    if (!trendModes.includes(observed)) trendModes.push(observed);
  }
  if (hasOtherMode && !trendModes.includes("other")) {
    trendModes.push("other");
  }

  const { trend, trendHosts } = buildTrend(trendEntries, range, now, trendModes);

  return {
    generated_at: now.toISOString(),
    range,
    host,
    usage_available: effectiveUsageAvailable,
    hosts_with_usage: effectiveHostsWithUsage,
    kpis: {
      total_dispatches: dispatches.length,
      offload_pct,
      avg_brief_chars,
      total_tokens,
      worker_tokens,
      cached_tokens,
      cache_hit_pct,
      accepted_rate_pct,
      est_saved_pct,
      est_saved_usd,
    },
    tuning_hint: computeTuningHint(runs, observedRunIds),
    distribution: {
      by_tier: toDistItems(tierBuckets, totalTaskCount, totalTaskTokens),
      by_mode: toDistItems(modeBuckets, runs.length, totalRunTokensForMode),
      by_model: toDistItems(modelBuckets, totalTaskCount, totalTaskTokens),
    },
    trend_modes: trendModes,
    trend_hosts: trendHosts,
    trend,
    runs: runs.slice(0, maxRuns),
  };
}
