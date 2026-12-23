import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { quick20Ids } from "../scripts/review-quick20.js";
import { buildReviewReport, type ReviewReportCase } from "../scripts/review-report.js";
import { compareReplay, renderReplayComparison } from "../scripts/review-replay-comparison.js";

const manifest = JSON.parse(readFileSync(new URL("../benchmarks/code-review-benchmark/replay.json", import.meta.url), "utf8"));

function fixture() {
  const cases: ReviewReportCase[] = quick20Ids.map(id => ({
    id, language: "java", requiredScope: "diff", engineId: "fixture", model: "test", offline: false,
    eligibleTP: 1, eligibleFP: 1, status: "completed", elapsedMs: 100, diffSha256: id,
    metrics: { requests: 1, totalTokens: 100 },
    score: { id, status: "scored", findings: [], missingGold: [],
      metrics: { precision: 1, recall: 1, f1: 1, precisionLowerBound: 1, precisionUpperBound: 1 },
      counts: { goldTP: 1, goldFP: 1, adopted: 1, matchedTP: 1, matchedFP: 0, novelTP: 0, invalid: 0, unknown: 0, missedTP: 0 } },
  }));
  const baseline = buildReviewReport({ id: "baseline", strategy: "risk", datasetSha256: "quick20", scoringMethod: "diff", cases });
  const current = structuredClone(baseline);
  current.id = "replay";
  for (const row of current.cases) {
    row.replay = { kind: manifest[row.id].kind, headSha: "head", baseSha: "base" };
    row.metrics!.toolCalls = 2;
    row.metrics!.agentCalls = 1;
    row.metrics!.agentFailures = 0;
  }
  current.cases.reverse();
  return { baseline, current };
}

test("pairs by ID and includes partial confirmed, rejected and pending findings", () => {
  const { baseline, current } = fixture();
  const partial = current.cases.find(row => row.replay?.kind === "repository")!;
  partial.status = "incomplete";
  partial.stopReason = "needs_verification";
  partial.score!.status = "incomplete";
  Object.assign(partial.score!.counts, { adopted: 5, novelTP: 1, matchedFP: 1, invalid: 1, unknown: 1 });
  partial.elapsedMs += 50;
  partial.metrics!.requests = 3;
  const result = compareReplay(baseline, current);
  expect(result.pairs.map(p => p.id)).toEqual(quick20Ids);
  expect(result.repository).toMatchObject({ count: 15, metrics: {
    completed: { baseline: 15, current: 14, delta: -1 }, needsVerification: { delta: 1 },
    confirmedTP: { current: 16 }, partialTP: { current: 2 }, falsePositives: { current: 2 },
    partialFP: { current: 2 }, unknown: { current: 1 }, elapsedMs: { delta: 50 }, requests: { delta: 2 },
  } });
  expect(result.repository.p95).toMatchObject({ baseline: 100, current: 150, delta: 50 });
  expect(result.repository.p50.delta).toBe(0);
  expect(result.all.metrics.agentCalls).toMatchObject({ baseline: 0, current: 20 });
  expect(result.all.metrics.agentFailures.delta).toBe(0);
  expect(result.synthetic).toMatchObject({ count: 5, metrics: { completed: { current: 5 }, partialTP: { current: 0 } } });
  expect(result.all.metrics.toolCalls).toEqual({ coverage: 20, baseline: 0, current: 40, delta: 40 });
  const markdown = renderReplayComparison(result);
  expect(markdown).toContain("真实仓库（15 题）");
  expect(markdown).toContain("合成样本（5 题）");
  expect(markdown).toContain("completed → incomplete / needs_verification");
  expect(markdown.match(/^\| cr-/gm)).toHaveLength(20);
});

test("only sums telemetry on intersecting IDs and leaves absent coverage unknown", () => {
  const { baseline, current } = fixture();
  baseline.cases[0].metrics!.totalTokens = null;
  current.cases[0].metrics!.totalTokens = null;
  current.cases.at(-1)!.metrics!.totalTokens = 999;
  current.cases[1].metrics!.totalTokens = 200;
  for (const row of current.cases) {
    delete row.metrics!.toolCalls;
    row.metrics!.requests = null;
  }
  const result = compareReplay(baseline, current);
  expect(result.all.metrics.totalTokens).toEqual({ coverage: 18, baseline: 1800, current: 1900, delta: 100 });
  expect(result.all.metrics.requests.delta).toBeNull();
  expect(result.all.metrics.toolCalls).toEqual({ coverage: 0, baseline: null, current: null, delta: null });
  expect(renderReplayComparison(result)).toContain("| Token 用量 | 1800 | 1900 | 100 | 18/20 |");
});

test("rejects incompatible reports and incomplete or mislabeled cohorts", () => {
  const { baseline, current } = fixture();
  for (const invalidate of [
    report => { report.cases.pop(); },
    report => { report.cases[1] = report.cases[0]; },
    report => { report.offline = true; },
    report => { report.datasetSha256 = "other"; },
    report => { report.scoringMethod = "other"; },
    report => { report.strategy = "classic"; },
    report => { report.cases[0].diffSha256 = "other"; },
    report => { report.cases[0].model = "other"; },
    report => { report.cases[0].engineId = "other"; },
    report => { report.cases[0].score!.id = "other"; },
    report => { delete report.cases[0].replay; },
    report => {
      const repo = report.cases.find(c => c.replay?.kind === "repository")!;
      const synthetic = report.cases.find(c => c.replay?.kind === "synthetic")!;
      [repo.replay, synthetic.replay] = [synthetic.replay, repo.replay];
    },
  ] as Array<(report: typeof current) => void>) {
    const copy = structuredClone(current);
    invalidate(copy);
    expect(() => compareReplay(baseline, copy)).toThrow();
  }
});
