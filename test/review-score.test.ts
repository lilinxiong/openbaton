import { describe, expect, test } from "bun:test";
import { loadGold, scoreCase, summarizeScores, type GoldCase, type GoldComment, type ReviewRun } from "../scripts/review-score.js";
import type { ReviewHunkItem } from "../src/lib/mr/types.js";

const comment = (id: string, label: "tp" | "fp", message = id): GoldComment => ({
  comment_id: id, message, context_required: "diff", label,
  original_metadata: { path_in_patch: true },
  location: { file: "A.kt", side: "right", start_line: 8, end_line: 10 },
});
const gold: GoldCase = {
  id: "example",
  golden_comments: [
    comment("tp", "tp"), comment("fp", "fp"),
    { ...comment("out", "tp"), original_metadata: { path_in_patch: false } },
    { ...comment("context", "tp"), context_required: "repository" },
  ],
};
const finding = (reason: string, extra: Partial<ReviewHunkItem> = {}): ReviewHunkItem => ({
  hunk: 0, side: "new", newLine: 9, risk: "medium", reason, suggestion: "fix", verdict: "adopted", ...extra,
});
const run = (...items: ReviewHunkItem[]): ReviewRun => ({
  id: "example", status: "completed", requiredScope: "diff",
  syntheses: [{ path: "A.kt", result: { items } }],
});

describe("review benchmark scoring", () => {
  test("scores final adoptions only, filtering gold by scope and path eligibility", () => {
    const result = scoreCase(run(
      finding("tp"), finding("fp"), finding("discard", { verdict: "rejected" }),
      finding("verify", { verdict: "needs_verification" }), finding("initial", { verdict: undefined }),
    ), gold);
    expect(result.status).toBe("scored");
    expect(result.counts).toEqual({
      goldTP: 1, goldFP: 1, adopted: 2, matchedTP: 1, matchedFP: 1,
      novelTP: 0, invalid: 0, unknown: 0, missedTP: 0,
    });
    expect(result.metrics.precision).toBe(.5);
    expect(result.metrics.recall).toBe(1);
  });

  test("does not infer semantic matches from anchor alone or award duplicate automatic matches", () => {
    const result = scoreCase(run(finding("tp"), finding("tp"), finding("other")), gold);
    expect(result.status).toBe("pending");
    expect(result.counts.unknown).toBe(3);
    expect(result.counts.matchedTP).toBe(0);
    expect(result.metrics).toEqual({
      precision: null, recall: null, f1: null, precisionLowerBound: 0, precisionUpperBound: 1,
    });
  });

  test("manual adjudication is one-to-one and accepts independently verified novel issues", () => {
    const raw = run(finding("paraphrase"), finding("second"), finding("bad"));
    const initial = scoreCase(raw, gold);
    const [first, second, third] = initial.findings.map(f => f.findingId);
    const adjudications = [
      { caseId: raw.id, findingId: first, verdict: "match" as const, commentId: "tp", reason: "Same underlying issue" },
      { caseId: raw.id, findingId: second, verdict: "novel_tp" as const, reason: "Verified in diff" },
      { caseId: raw.id, findingId: third, verdict: "invalid" as const, reason: "Counterexample" },
    ];
    const final = scoreCase(raw, gold, adjudications);
    expect(final.counts.matchedTP).toBe(1);
    expect(final.counts.novelTP).toBe(1);
    expect(final.metrics.precision).toBeCloseTo(2 / 3);
    expect(final.metrics.recall).toBe(1);
    expect(() => scoreCase(raw, gold, [
      adjudications[0], { ...adjudications[0], findingId: second },
    ])).toThrow("already matched");
    expect(() => scoreCase(raw, gold, [
      { ...adjudications[0], commentId: "out" },
    ])).toThrow("Unknown diff-only gold comment");
  });

  test("wrong-side anchors and nonoverlapping lines stay pending", () => {
    const result = scoreCase(run(finding("tp", { side: "old", oldLine: 9 }), finding("tp", { newLine: 11 })), gold);
    expect(result.counts.unknown).toBe(2);
  });

  test("does not count failed, smoke or context-required reviews in reported metrics", () => {
    const scores = [
      scoreCase(run(), gold),
      scoreCase({ ...run(finding("tp")), status: "incomplete" }, gold),
      scoreCase({ ...run(), status: "error" }, gold),
      scoreCase({ ...run(finding("tp")), offline: true }, gold),
      scoreCase({ ...run(finding("tp")), requiredScope: "spec_or_runtime" }, gold),
    ];
    expect(summarizeScores(scores)).toEqual({
      counts: { goldTP: 1, goldFP: 1, adopted: 0, matchedTP: 0, matchedFP: 0, novelTP: 0, invalid: 0, unknown: 0, missedTP: 1 },
      metrics: { precision: null, recall: 0, f1: null, precisionLowerBound: null, precisionUpperBound: null },
      statusCounts: { scored: 1, pending: 0, unscored: 1, incomplete: 1, failed: 1, smoke: 1 },
    });
  });

  test("loads real diff-only gold from the embedded benchmark", async () => {
    const cases = await loadGold();
    expect(cases.length).toBeGreaterThan(0);
    expect(cases.some(item => item.golden_comments.some(c =>
      c.context_required === "diff" && c.original_metadata?.path_in_patch === true))).toBe(true);
  });
});
