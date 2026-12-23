import { summarizeScores, type CaseScore } from "./review-score.js";

export interface ModelPrice {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface ReviewReportCase {
  id: string;
  language: string;
  requiredScope: string;
  stopReason?: string;
  replay?: { kind: "repository" | "synthetic"; headSha: string; baseSha: string };
  agentRuntime?: string;
  eligibleTP?: number;
  eligibleFP?: number;
  status: string;
  offline: boolean;
  engineId?: string;
  model?: string;
  diffSha256?: string;
  elapsedMs: number;
  score?: CaseScore;
  metrics?: ReviewMetrics;
}

export interface ReviewMetrics {
  inputTokens?: number | null;
  outputTokens?: number | null;
  totalTokens?: number | null;
  requests?: number | null;
  retries?: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
  toolCalls?: number | null;
  agentCalls?: number | null;
  agentFailures?: number | null;
  stages?: Record<string, ReviewMetrics & { elapsedMs: number }>;
}

export interface ReviewReportInput {
  id: string;
  strategy: string;
  datasetSha256: string;
  scoringMethod: string;
  cases: ReviewReportCase[];
  prices?: Record<string, ModelPrice>;
  baseline?: ReviewReport;
}

// Never turn missing telemetry into zeros or extrapolate from instrumented cases.
function coverage(values: Array<number | null | undefined>) {
  const measured = values.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0);
  const sum = measured.reduce((total, n) => total + n, 0);
  return {
    total: measured.length === values.length && values.length ? sum : null,
    measuredCases: measured.length,
    caseCount: values.length,
    measuredTotal: measured.length ? sum : null,
  };
}

function percentile(values: number[], fraction: number) {
  if (!values.length) return null;
  return [...values].sort((a, b) => a - b)[Math.ceil(values.length * fraction) - 1];
}

function divide(numerator: number | null, denominator: number | undefined | null) {
  return numerator === null || !denominator ? null : numerator / denominator;
}

function costForCase(item: ReviewReportCase, prices?: Record<string, ModelPrice>) {
  if (item.offline || !item.model || !prices) return null;
  const price = prices[item.model];
  const { inputTokens, outputTokens } = item.metrics ?? {};
  if (!price || inputTokens == null || outputTokens == null) return null;
  for (const number of [price.inputPerMillion, price.outputPerMillion, inputTokens, outputTokens]) {
    if (!Number.isFinite(number) || number < 0) throw new Error(`Invalid pricing or usage for ${item.id}`);
  }
  return (inputTokens * price.inputPerMillion + outputTokens * price.outputPerMillion) / 1_000_000;
}

function aggregatePerformance(cases: ReviewReportCase[], prices?: Record<string, ModelPrice>) {
  const timings = cases.map(item => item.elapsedMs);
  const latency = coverage(timings);
  return {
    elapsedMs: { ...latency, mean: divide(latency.total, cases.length), p50: percentile(timings, .5), p95: percentile(timings, .95) },
    inputTokens: coverage(cases.map(item => item.metrics?.inputTokens)),
    outputTokens: coverage(cases.map(item => item.metrics?.outputTokens)),
    totalTokens: coverage(cases.map(item => item.metrics?.totalTokens)),
    requests: coverage(cases.map(item => item.metrics?.requests)),
    retries: coverage(cases.map(item => item.metrics?.retries)),
    cachedInputTokens: coverage(cases.map(item => item.metrics?.cachedInputTokens)),
    reasoningTokens: coverage(cases.map(item => item.metrics?.reasoningTokens)),
    toolCalls: coverage(cases.map(item => item.replay ? item.metrics?.toolCalls : 0)),
    agentCalls: coverage(cases.map(item => item.replay ? item.metrics?.agentCalls : 0)),
    agentFailures: coverage(cases.map(item => item.replay ? item.metrics?.agentFailures : 0)),
    estimatedCost: coverage(cases.map(item => costForCase(item, prices))),
  };
}

function summarizeStages(cases: ReviewReportCase[]) {
  const names = [...new Set(cases.flatMap(item => Object.keys(item.metrics?.stages ?? {})))].sort();
  return Object.fromEntries(names.map(name => {
    const values = (key: keyof ReviewMetrics | "elapsedMs") => coverage(cases.map(item => {
      const stages = item.metrics?.stages;
      if (item.metrics?.requests == null || !stages) return null;
      const stage = stages[name];
      if (!stage) return 0;
      const value = stage[key];
      return typeof value === "number" ? value : null;
    }));
    return [name, {
      requests: values("requests"), retries: values("retries"), elapsedMs: values("elapsedMs"),
      inputTokens: values("inputTokens"), outputTokens: values("outputTokens"), totalTokens: values("totalTokens"),
      cachedInputTokens: values("cachedInputTokens"), reasoningTokens: values("reasoningTokens"),
    }];
  }));
}

function countByStatus(cases: ReviewReportCase[]) {
  const result: Record<string, number> = {};
  for (const item of cases) result[item.status] = (result[item.status] ?? 0) + 1;
  return result;
}

function summarizeCases(cases: ReviewReportCase[], prices?: Record<string, ModelPrice>) {
  const scores = cases.flatMap(item => item.score ? [item.score] : []);
  const quality = summarizeScores(scores);
  const performance = aggregatePerformance(cases, prices);
  const partial = scores.filter(score => score.status === "incomplete").reduce((totals, score) => ({
    matchedTP: totals.matchedTP + score.counts.matchedTP,
    novelTP: totals.novelTP + score.counts.novelTP,
    unknown: totals.unknown + score.counts.unknown,
    rejected: totals.rejected + score.counts.invalid + score.counts.matchedFP,
  }), { matchedTP: 0, novelTP: 0, unknown: 0, rejected: 0 });
  const discoveredTP = quality.counts.matchedTP + quality.counts.novelTP + partial.matchedTP + partial.novelTP;
  const perTP = {
    elapsedMs: divide(performance.elapsedMs.total, discoveredTP),
    totalTokens: divide(performance.totalTokens.total, discoveredTP),
    requests: divide(performance.requests.total, discoveredTP),
    estimatedCost: divide(performance.estimatedCost.total, discoveredTP),
  };
  // A known TP denominator is useful when adjudication is incomplete, but is
  // then explicitly a measured lower bound on discoveries.
  return { statusCounts: countByStatus(cases), quality, scoringCoverage: { scoredCases: quality.statusCounts.scored, pendingCases: quality.statusCounts.pending, scoreRecords: scores.length, caseCount: cases.length }, performance, efficiency: { discoveredTP, partial, perTP } };
}

function groupCases(cases: ReviewReportCase[], key: "language" | "requiredScope", prices?: Record<string, ModelPrice>) {
  const groups = new Map<string, ReviewReportCase[]>();
  for (const item of cases) {
    const name = item[key];
    const group = groups.get(name) ?? [];
    group.push(item);
    groups.set(name, group);
  }
  return Object.fromEntries([...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, group]) => [name, summarizeCases(group, prices)]));
}

function reportBody(input: ReviewReportInput) {
  if (!input.cases.length) throw new Error("Cannot report an empty run");
  if (new Set(input.cases.map(item => item.id)).size !== input.cases.length) throw new Error("Duplicate case ids in run");
  if (new Set(input.cases.map(item => item.offline)).size !== 1) throw new Error("Cannot mix smoke and live results");
  if (new Set(input.cases.flatMap(item => item.engineId ? [item.engineId] : [])).size > 1 || new Set(input.cases.flatMap(item => item.model ? [item.model] : [])).size > 1) throw new Error("Expected a single engine and model per run");
  if (input.cases.some(item => item.score && item.score.id !== item.id)) throw new Error("Score and result case IDs differ");
  if (input.cases.some(item => !Number.isFinite(item.elapsedMs) || item.elapsedMs < 0)) throw new Error("Invalid elapsed time");
  return {
    schemaVersion: 1 as const,
    id: input.id,
    strategy: input.strategy,
    datasetSha256: input.datasetSha256,
    scoringMethod: input.scoringMethod,
    prices: input.prices ?? {},
    cases: input.cases.map(item => ({ ...item })).sort((a, b) => a.id.localeCompare(b.id)),
    offline: input.cases.every(item => item.offline),
    engines: [...new Set(input.cases.flatMap(item => item.engineId ? [item.engineId] : []))],
    models: [...new Set(input.cases.flatMap(item => item.model ? [item.model] : []))],
    stages: summarizeStages(input.cases),
    eligibleTP: coverage(input.cases.map(row => row.eligibleTP)).total,
    eligibleFP: coverage(input.cases.map(row => row.eligibleFP)).total,
    completionRate: input.cases.filter(row => row.status === "completed").length / input.cases.length,
    ...summarizeCases(input.cases, input.prices),
    byLanguage: groupCases(input.cases, "language", input.prices),
    byRequiredScope: groupCases(input.cases, "requiredScope", input.prices),
  };
}

type ReportBody = ReturnType<typeof reportBody>;

function difference(current: number | null, baseline: number | null) {
  return current === null || baseline === null ? null : current - baseline;
}

export function compareReviewReports(current: ReportBody, baseline: ReportBody) {
  const reasons: string[] = [];
  if (current.schemaVersion !== baseline.schemaVersion) reasons.push("Report schema version differs");
  if (!current.datasetSha256 || current.datasetSha256 !== baseline.datasetSha256) reasons.push("Dataset hash differs or is missing");
  if (!current.scoringMethod || current.scoringMethod !== baseline.scoringMethod) reasons.push("Scoring method differs or is missing");
  const baselineCases = new Map(baseline.cases.map(item => [item.id, item]));
  if (current.cases.length !== baselineCases.size || current.cases.some(item => !baselineCases.has(item.id))) reasons.push("Case IDs differ");
  const qualityReasons: string[] = [];
  for (const item of current.cases) {
    const previous = baselineCases.get(item.id);
    if (!previous) continue;
    if (!item.diffSha256 || item.diffSha256 !== previous.diffSha256) reasons.push(`${item.id}: diff hash differs or is missing`);
    if (!item.engineId || !item.model || item.engineId !== previous.engineId || item.model !== previous.model) reasons.push(`${item.id}: engine/model differs or is missing`);
    if (item.replay?.kind !== previous.replay?.kind) reasons.push(item.id + ": replay mode differs");
    if (item.offline !== previous.offline) reasons.push(`${item.id}: offline mode differs`);
    if (item.language !== previous.language || item.requiredScope !== previous.requiredScope) reasons.push(`${item.id}: case metadata differs`);
    if (item.status === "error" || previous.status === "error") reasons.push(`${item.id}: execution error`);
    if (item.status !== previous.status) qualityReasons.push(`${item.id}: completion differs`);
    if (!item.score || !previous.score || item.score.status !== previous.score.status) qualityReasons.push(`${item.id}: scoring coverage differs or is missing`);
  }
  const priceKey = (prices: Record<string, ModelPrice>) => JSON.stringify(Object.entries(prices).sort(([a], [b]) => a.localeCompare(b)).map(([model, price]) => [model, price.inputPerMillion, price.outputPerMillion]));
  if (priceKey(current.prices) !== priceKey(baseline.prices)) reasons.push("Model pricing differs");
  const effortDelta = reasons.length ? null : {
    completionRate: difference(current.completionRate, baseline.completionRate),
    requests: difference(current.performance.requests.total, baseline.performance.requests.total),
    elapsedMs: difference(current.performance.elapsedMs.total, baseline.performance.elapsedMs.total),
    totalTokens: difference(current.performance.totalTokens.total, baseline.performance.totalTokens.total),
  };
  reasons.push(...qualityReasons);
  const comparable = reasons.length === 0;
  const delta = comparable ? {
    matchedTP: current.offline ? null : current.quality.counts.matchedTP - baseline.quality.counts.matchedTP,
    matchedFP: current.offline ? null : current.quality.counts.matchedFP - baseline.quality.counts.matchedFP,
    novelTP: current.offline ? null : current.quality.counts.novelTP - baseline.quality.counts.novelTP,
    unknown: current.offline ? null : current.quality.counts.unknown - baseline.quality.counts.unknown,
    precisionLowerBound: difference(current.quality.metrics.precisionLowerBound, baseline.quality.metrics.precisionLowerBound),
    precisionUpperBound: difference(current.quality.metrics.precisionUpperBound, baseline.quality.metrics.precisionUpperBound),
    precision: difference(current.quality.metrics.precision, baseline.quality.metrics.precision),
    recall: difference(current.quality.metrics.recall, baseline.quality.metrics.recall),
    f1: difference(current.quality.metrics.f1, baseline.quality.metrics.f1),
    elapsedMs: difference(current.performance.elapsedMs.total, baseline.performance.elapsedMs.total),
    inputTokens: difference(current.performance.inputTokens.total, baseline.performance.inputTokens.total),
    outputTokens: difference(current.performance.outputTokens.total, baseline.performance.outputTokens.total),
    totalTokens: difference(current.performance.totalTokens.total, baseline.performance.totalTokens.total),
    requests: difference(current.performance.requests.total, baseline.performance.requests.total),
    retries: difference(current.performance.retries.total, baseline.performance.retries.total),
    toolCalls: difference(current.performance.toolCalls.total, baseline.performance.toolCalls.total),
    estimatedCost: difference(current.performance.estimatedCost.total, baseline.performance.estimatedCost.total),
    elapsedMsPerTP: difference(current.efficiency.perTP.elapsedMs, baseline.efficiency.perTP.elapsedMs),
    totalTokensPerTP: difference(current.efficiency.perTP.totalTokens, baseline.efficiency.perTP.totalTokens),
    requestsPerTP: difference(current.efficiency.perTP.requests, baseline.efficiency.perTP.requests),
    estimatedCostPerTP: difference(current.efficiency.perTP.estimatedCost, baseline.efficiency.perTP.estimatedCost),
  } : null;
  return { baselineId: baseline.id, baselineStrategy: baseline.strategy, comparable, reasons, effortDelta, delta };
}

export type ReviewReport = ReportBody & { comparison?: ReturnType<typeof compareReviewReports> };

export function buildReviewReport(input: ReviewReportInput): ReviewReport {
  const report = reportBody(input);
  return { ...report, ...(input.baseline ? { comparison: compareReviewReports(report, input.baseline) } : {}) };
}

function format(n: number | null | undefined) {
  return n == null ? "N/A" : Number.isInteger(n) ? String(n) : n.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

function cell(text: string) {
  return text.replace(/\|/g, "\\|").replace(/[\r\n]/g, " ");
}

export function renderReviewReportMarkdown(report: ReviewReport): string {
  const lines = ["# Review benchmark report", "", `Run: ${cell(report.id)}`, `Strategy: ${cell(report.strategy)}`, `Mode: ${report.offline ? "SMOKE (offline, fixture only)" : "Live"}`, `Engine: ${cell(report.engines.join(", ") || "unknown")}`, `Model: ${cell(report.models.join(", ") || "unknown")}`, `Dataset SHA-256: ${cell(report.datasetSha256)}`, `Scoring: ${cell(report.scoringMethod)}`, "",
    "## Cases", "", `Total: ${report.cases.length}`, ...Object.entries(report.statusCounts).map(([status, n]) => `- ${status}: ${n}`), "", "## Quality", "",
    `Completion rate ${format(100 * report.completionRate)}%. Quality covers ${report.scoringCoverage.scoredCases} scored and ${report.scoringCoverage.pendingCases} pending cases. The full selection contains ${format(report.eligibleTP)} positive and ${format(report.eligibleFP)} negative labels. Incomplete reviews are excluded from quality and included in time and usage totals.`, "",
    ...(report.offline ? ["Smoke fixture output does not measure review quality.", ""] : []),
    "| Metric | Value |", "| --- | ---: |",
    ...Object.entries(report.quality.counts).map(([metric, n]) => `| ${metric} | ${format(n)} |`),
    ...Object.entries(report.quality.metrics).map(([metric, n]) => `| ${metric} | ${format(n)} |`), "",
    ...Object.entries(report.quality.statusCounts).map(([status, n]) => `- ${status}: ${n}`),
    `- Missing score records: ${report.scoringCoverage.caseCount - report.scoringCoverage.scoreRecords}`,
    "", "## Performance", "", "| Metric | Total | Measured cases | Partial total |", "| --- | ---: | ---: | ---: |",
    ...Object.entries(report.performance).map(([metric, value]) => `| ${metric} | ${format(value.total)} | ${value.measuredCases}/${value.caseCount} | ${format(value.measuredTotal)} |`),
    "", `Elapsed milliseconds (mean / P50 / P95): ${[report.performance.elapsedMs.mean, report.performance.elapsedMs.p50, report.performance.elapsedMs.p95].map(format).join(" / ")}`, "",
    "Estimated cost uses supplied prices per million tokens in their stated currency. Missing telemetry/prices produces N/A.", "",
    "## Efficiency per confirmed TP", "", `Confirmed TP (matched and adjudicated novel): ${report.efficiency.discoveredTP}`, "| Metric | Per TP |", "| --- | ---: |",
    ...Object.entries(report.efficiency.perTP).map(([metric, value]) => `| ${metric} | ${format(value)} |`),
    "", `Of these, incomplete reviews contributed ${report.efficiency.partial.matchedTP} matched and ${report.efficiency.partial.novelTP} additional confirmed findings. They also have ${report.efficiency.partial.unknown} pending and ${report.efficiency.partial.rejected} invalid findings.`, "",
    "Unresolved findings may increase the TP count. Efficiency includes all attempted cases.", "", "## Breakdown", "", "| Group | Attempts | Matched TP | Precision | Recall | F1 | Elapsed ms |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"];
  for (const [dimension, groups] of Object.entries({ language: report.byLanguage, scope: report.byRequiredScope })) {
    for (const [name, group] of Object.entries(groups)) {
      const quality = group.quality;
      lines.push(`| ${dimension}: ${cell(name)} | ${group.scoringCoverage.caseCount} | ${quality.counts.matchedTP} | ${format(quality.metrics.precision)} | ${format(quality.metrics.recall)} | ${format(quality.metrics.f1)} | ${format(group.performance.elapsedMs.total)} |`);
    }
  }
  lines.push("", "## Stages", "", "| Stage | Requests | Retries | Request elapsed ms | Input tokens | Output tokens | Total tokens |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [name, stage] of Object.entries(report.stages)) {
    lines.push(`| ${cell(name)} | ${format(stage.requests.total)} | ${format(stage.retries.total)} | ${format(stage.elapsedMs.total)} | ${format(stage.inputTokens.total)} | ${format(stage.outputTokens.total)} | ${format(stage.totalTokens.total)} |`);
  }
  lines.push("", "## Case results", "", "| Case | Language | Status | Stop reason | Score | Matched / eligible TP | Requests | Tokens | Time (ms) |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: |");
  for (const row of report.cases) {
    const matched = row.score && ["pending", "scored", "incomplete"].includes(row.score.status) ? row.score.counts.matchedTP : null;
    lines.push(`| ${cell(row.id)} | ${cell(row.language)} | ${cell(row.status)} | ${cell(row.stopReason ?? "")} | ${row.score?.status ?? "N/A"} | ${format(matched)} / ${format(row.eligibleTP)} | ${format(row.metrics?.requests)} | ${format(row.metrics?.totalTokens)} | ${format(row.elapsedMs)} |`);
  }
  if (report.comparison) {
    const comparison = report.comparison;
    lines.push("", "## Baseline comparison", "", `Baseline: ${cell(comparison.baselineId)} (${cell(comparison.baselineStrategy)})`, "", `Comparable: ${comparison.comparable ? "yes" : "no"}`);
    lines.push(...comparison.reasons.map(reason => `- ${cell(reason)}`));
    if (comparison.effortDelta && !comparison.delta) {
      lines.push("", "Only total effort and completion can be compared. Delta = current − baseline.", "",
        ...Object.entries(comparison.effortDelta).map(([metric, n]) => `- ${metric}: ${format(n)}`));
    }
    if (comparison.delta) lines.push("", "Delta = current − baseline.", "", "| Metric | Delta |", "| --- | ---: |", ...Object.entries(comparison.delta).map(([metric, n]) => `| ${metric} | ${format(n)} |`));
  }
  lines.push("");
  return lines.join("\n");
}
