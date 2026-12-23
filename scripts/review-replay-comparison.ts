import { readFileSync } from "node:fs";
import { quick20Ids, selectQuick20 } from "./review-quick20.js";
import type { ReviewReport, ReviewReportCase } from "./review-report.js";

type Kind = "repository" | "synthetic";
const manifest: Record<string, { kind: Kind }> = JSON.parse(readFileSync(
  new URL("../benchmarks/code-review-benchmark/replay.json", import.meta.url), "utf8",
));

function observation(row: ReviewReportCase, legacy: boolean) {
  const score = row.score;
  const partial = row.status === "incomplete";
  if (!score || score.id !== row.id || (partial ? score.status !== "incomplete"
    : row.status !== "completed" || !["pending", "scored"].includes(score.status))) {
    throw new Error(row.id + ": missing or inconsistent score");
  }
  const { matchedTP, novelTP, matchedFP, invalid, unknown, adopted } = score.counts;
  if (![matchedTP, novelTP, matchedFP, invalid, unknown, adopted].every(n => Number.isSafeInteger(n) && n >= 0)
    || matchedTP + novelTP + matchedFP + invalid + unknown !== adopted) {
    throw new Error(row.id + ": invalid score counts");
  }
  const { requests, totalTokens, toolCalls, agentCalls, agentFailures } = row.metrics ?? {};
  if (!Number.isFinite(row.elapsedMs) || row.elapsedMs < 0
    || [requests, totalTokens, toolCalls, agentCalls, agentFailures].some(n => n != null && (!Number.isSafeInteger(n) || n < 0))) {
    throw new Error(row.id + ": invalid telemetry");
  }
  return {
    status: row.status, stopReason: row.stopReason, completed: Number(!partial),
    needsVerification: Number(row.stopReason === "needs_verification"),
    requests: requests ?? null, totalTokens: totalTokens ?? null, elapsedMs: row.elapsedMs,
    toolCalls: legacy && toolCalls === undefined ? 0 : toolCalls ?? null,
    agentCalls: legacy && agentCalls === undefined ? 0 : agentCalls ?? null,
    agentFailures: legacy && agentFailures === undefined ? 0 : agentFailures ?? null,
    matchedTP, novelTP, confirmedTP: matchedTP + novelTP, falsePositives: matchedFP + invalid, unknown,
    partialTP: partial ? matchedTP + novelTP : 0, partialFP: partial ? matchedFP + invalid : 0,
  };
}

type Observation = ReturnType<typeof observation>;
type Pair = { id: string; kind: Kind; baseline: Observation; current: Observation };
const labels = {
  completed: "完成题数", needsVerification: "needs_verification 题数",
  requests: "请求次数", totalTokens: "Token 用量", elapsedMs: "逐题耗时之和（毫秒）", toolCalls: "工具调用次数",
  agentCalls: "Agent 会话数", agentFailures: "Agent 失败次数",
  confirmedTP: "已确认 TP", matchedTP: "其中命中标注", novelTP: "其中新增 TP",
  falsePositives: "已确认误报", unknown: "待判定", partialTP: "未完成题贡献的 TP", partialFP: "未完成题贡献的误报",
};
type Metric = keyof typeof labels;

function pairedTotals(pairs: Pair[], key: Metric) {
  let baseline = 0, current = 0, coverage = 0;
  for (const pair of pairs) {
    const before = pair.baseline[key], after = pair.current[key];
    if (before === null || after === null) continue;
    baseline += before;
    current += after;
    coverage++;
  }
  return { coverage, baseline: coverage ? baseline : null, current: coverage ? current : null,
    delta: coverage ? current - baseline : null };
}

function summarize(pairs: Pair[]) {
  const metrics = Object.fromEntries((Object.keys(labels) as Metric[]).map(key => [key, pairedTotals(pairs, key)])) as
    Record<Metric, ReturnType<typeof pairedTotals>>;
  function latency(fraction: number) {
    const index = Math.ceil(pairs.length * fraction) - 1;
    const baseline = pairs.map(pair => pair.baseline.elapsedMs).sort((a, b) => a - b)[index];
    const current = pairs.map(pair => pair.current.elapsedMs).sort((a, b) => a - b)[index];
    return { coverage: pairs.length, baseline, current, delta: current - baseline };
  }
  return { count: pairs.length, metrics, p50: latency(.5), p95: latency(.95) };
}

export function compareReplay(baseline: ReviewReport, current: ReviewReport) {
  for (const report of [baseline, current]) {
    if (report.schemaVersion !== 1 || report.offline !== false || report.cases.length !== quick20Ids.length
      || report.models.length !== 1 || report.engines.length !== 1) {
      throw new Error("Expected two complete live quick20 reports with one engine and model each");
    }
  }
  for (const key of ["datasetSha256", "scoringMethod", "strategy"] as const) {
    if (!baseline[key] || baseline[key] !== current[key]) throw new Error("Missing or mismatched " + key);
  }
  const previous = selectQuick20(baseline.cases);
  const pairs = selectQuick20(current.cases).map((row, index) => {
    const before = previous[index];
    const kind = manifest[row.id]?.kind;
    if (before.replay || !kind || row.replay?.kind !== kind) throw new Error(row.id + ": unexpected replay kind");
    if (row.offline !== false || before.offline !== false || !row.model || !row.engineId
      || row.engineId !== current.engines[0] || before.engineId !== baseline.engines[0]
      || row.model !== current.models[0] || before.model !== baseline.models[0]) {
      throw new Error(row.id + ": expected live model and engine");
    }
    for (const key of ["diffSha256", "model", "engineId", "language", "requiredScope", "eligibleTP", "eligibleFP"] as const) {
      if (row[key] == null || row[key] === "" || row[key] !== before[key]) throw new Error(row.id + ": mismatched " + key);
    }
    return { id: row.id, kind, baseline: observation(before, true), current: observation(row, false) };
  });
  const repository = pairs.filter(p => p.kind === "repository");
  const synthetic = pairs.filter(p => p.kind === "synthetic");
  if (repository.length !== 15 || synthetic.length !== 5) throw new Error("Expected 15 repository and 5 synthetic cases");
  return { baselineId: baseline.id, currentId: current.id, model: current.models[0], strategy: current.strategy,
    all: summarize(pairs), repository: summarize(repository), synthetic: summarize(synthetic), pairs };
}

function cell(value: string) {
  return value.replace(/[\r\n]/g, " ").replace(/\|/g, "\\|");
}

export function renderReplayComparison(result: ReturnType<typeof compareReplay>) {
  const lines = ["# Quick20 回放对比", "", "基线 " + cell(result.baselineId) + " → 回放 " + cell(result.currentId),
    "", "模型 " + cell(result.model) + "，策略 " + cell(result.strategy), "",
    "差值为回放减基线。各项仅汇总两次都有记录的相同题目。旧版纯 diff 基线没有 Agent 和工具调用。Agent 会话内部的请求次数不可见，缺失值显示为 N/A。", "",
    "已确认 TP 包含命中标注与复核确认的新增问题。误报包含命中负例与复核判定无效的问题。两项均包含未完成题中已采纳的结果，待判定项单列。", ""];
  for (const [key, title] of [["all", "全部"], ["repository", "真实仓库"], ["synthetic", "合成样本"]] as const) {
    const group = result[key];
    lines.push("## " + title + "（" + group.count + " 题）", "", "| 指标 | 基线 | 回放 | 差值 | 同题覆盖 |",
      "| --- | ---: | ---: | ---: | ---: |");
    for (const name of Object.keys(labels) as Metric[]) {
      const { baseline, current, delta, coverage } = group.metrics[name];
      lines.push(`| ${labels[name]} | ${baseline ?? "N/A"} | ${current ?? "N/A"} | ${delta ?? "N/A"} | ${coverage}/${group.count} |`);
    }
    for (const key of ["p50", "p95"] as const) {
      const { baseline, current, delta } = group[key];
      lines.push(`| 逐题耗时 ${key.toUpperCase()}（毫秒） | ${baseline} | ${current} | ${delta} | ${group.count}/${group.count} |`);
    }
    lines.push("");
  }
  lines.push("## 逐题对照（基线 → 回放）", "", "| 题目 | 来源 | 状态及停止原因 | 请求 | Token | 毫秒 | 工具 | TP | 误报 | 待判定 |",
    "| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const { id, kind, baseline, current } of result.pairs) {
    const status = (o: Observation) => cell([o.status, o.stopReason].filter(Boolean).join(" / "));
    const cells = (["requests", "totalTokens", "elapsedMs", "toolCalls", "confirmedTP", "falsePositives", "unknown"] as const)
      .map(key => `${baseline[key] ?? "N/A"} → ${current[key] ?? "N/A"}`);
    lines.push(`| ${id} | ${kind} | ${status(baseline)} → ${status(current)} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n") + "\n";
}
