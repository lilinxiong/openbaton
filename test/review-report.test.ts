import { describe, expect, test } from "bun:test";
import { buildReviewReport, renderReviewReportMarkdown, type ReviewReportCase, type ReviewReportInput } from "../scripts/review-report.js";
import type { CaseScore } from "../scripts/review-score.js";

const counts = { goldTP: 1, goldFP: 0, adopted: 1, matchedTP: 1, matchedFP: 0, novelTP: 0, invalid: 0, unknown: 0, missedTP: 0 };
const score: CaseScore = { id: "a", status: "scored", counts, metrics: { precision: 1, recall: 1, f1: 1, precisionLowerBound: 1, precisionUpperBound: 1 }, findings: [], missingGold: [] };
const metrics = { requests: 2, retries: 0, inputTokens: 1000, outputTokens: 500, totalTokens: 1500, cachedInputTokens: null, reasoningTokens: null };
const first: ReviewReportCase = { id: "a", language: "Kotlin", requiredScope: "diff", engineId: "provider:test", model: "fixture", diffSha256: "a", status: "completed", offline: false, elapsedMs: 100, score, metrics: { ...metrics, stages: { review: { ...metrics, elapsedMs: 80 } } } };
const second: ReviewReportCase = { ...first, id: "b", diffSha256: "b", elapsedMs: 400, score: { ...score, id: "b" } };
const input: ReviewReportInput = { id: "base", strategy: "classic", datasetSha256: "dataset", scoringMethod: "diff-v1", cases: [first, second], prices: { fixture: { inputPerMillion: 2, outputPerMillion: 4 } } };

describe("review reporting", () => {
  test("aggregates quality, cost, stage totals, latency and per-TP efficiency", () => {
    const both = [{ ...first }, { ...second, metrics: { ...metrics, stages: { synthesis: { ...metrics, elapsedMs: 100 } } } }];
    const report = buildReviewReport({ ...input, cases: both });
    expect(report.quality.counts.matchedTP).toBe(2);
    expect(report.performance.elapsedMs).toMatchObject({ total: 500, mean: 250, p50: 100, p95: 400 });
    expect(report.performance.totalTokens.total).toBe(3000);
    expect(report.performance.requests.total).toBe(4);
    expect(report.performance.estimatedCost.total).toBeCloseTo(.008);
    expect(report.efficiency.perTP.totalTokens).toBe(1500);
    expect(report.stages.review.requests.total).toBe(2);
    expect(report.performance.cachedInputTokens.total).toBeNull();
    expect(renderReviewReportMarkdown(report)).toContain("## Stages");
  });

  test("reports missing usage explicitly and never prices smoke", () => {
    const report = buildReviewReport({ ...input, cases: [first, { ...second, metrics: undefined }] });
    expect(report.performance.inputTokens).toMatchObject({ total: null, measuredTotal: 1000, measuredCases: 1 });
    expect(report.performance.estimatedCost.total).toBeNull();
    expect(report.efficiency.perTP.totalTokens).toBeNull();
    const smoke = buildReviewReport({ ...input, cases: [{ ...first, offline: true, score: { ...score, status: "smoke" } }] });
    expect(smoke.performance.estimatedCost.total).toBeNull();
    expect(smoke.efficiency.perTP.elapsedMs).toBeNull();
    expect(renderReviewReportMarkdown(smoke)).toContain("SMOKE (offline, fixture only)");
  });

  test("partial findings count towards effort but do not change completed-case quality", () => {
    const baseline = buildReviewReport(input);
    const partial = { ...second, status: "incomplete", score: { ...second.score!, status: "incomplete" as const } };
    const report = buildReviewReport({ ...input, baseline, cases: [first, partial] });
    expect(report.quality.counts.matchedTP).toBe(1);
    expect(report.efficiency.discoveredTP).toBe(2);
    expect(report.efficiency.partial.matchedTP).toBe(1);
    expect(report.comparison).toMatchObject({ comparable: false, effortDelta: { completionRate: -.5 }, delta: null });
  });

  test("allows paired strategy comparison and blocks mismatches", () => {
    const baseline = buildReviewReport(input);
    const report = buildReviewReport({ ...input, id: "next", strategy: "risk", baseline, cases: [{ ...first, elapsedMs: 150 }, second] });
    expect(report.comparison).toMatchObject({ comparable: true, baselineId: "base", delta: { elapsedMs: 50, totalTokens: 0 } });
    const mismatch = buildReviewReport({ ...input, baseline, cases: [{ ...first, diffSha256: "changed" }, second] });
    expect(mismatch.comparison).toMatchObject({ comparable: false, delta: null });
    expect(mismatch.comparison?.reasons[0]).toContain("diff hash differs");
  });
});
