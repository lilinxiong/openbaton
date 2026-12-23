import { expect, test } from "bun:test";
import { defaultMrFunnelConfig } from "../src/lib/config.js";
import { createRiskEvidence } from "../src/lib/mr/reviewer/risk-evidence.js";
import { runMrFunnelStage } from "../src/lib/mr/reviewer/funnel-stage.js";
import type { ReviewableMrFile, ReviewMrOptions, ReviewStreamEvent } from "../src/lib/mr/reviewer/types.js";
import { fixtureAdapterEnv } from "./home.js";

function file(path: string, code: string): ReviewableMrFile {
  const patch = "@@ -0,0 +1 @@\n+" + code;
  return {
    file: { path, oldPath: path, status: "A", plus: 1, minus: 0, patch },
    fingerprint: path, isLfs: false, annotatedPatch: patch, patchBytes: patch.length,
  };
}

test("risk evidence links callers, tests and relative imports in either direction", () => {
  const api = file("api/Loader.kt", "suspend fun reload() {}");
  const caller = file("ui/View.kt", "loader.reload()");
  const unit = file("spec/LoaderTest.kt", "assertTrue(x)");
  const other = file("unrelated/App.kt", "// reload()");
  const module = file("core/source.ts", "export const answer = 42;");
  const importer = file("lib/main.ts", "import { answer } from '../core/source.js';");
  const evidence = createRiskEvidence([api, caller, unit, other, module, importer]);
  expect(evidence.related(api.file.path)).toEqual(["ui/View.kt", "spec/LoaderTest.kt"]);
  expect(evidence.related(caller.file.path)).toEqual(["api/Loader.kt"]);
  expect(evidence.related(unit.file.path)).toEqual(["api/Loader.kt"]);
  expect(evidence.related(other.file.path)).toEqual([]);
  expect(evidence.related(module.file.path)).toEqual(["lib/main.ts"]);
  expect(evidence.related(importer.file.path)).toEqual(["core/source.ts"]);
  expect(evidence.related("unknown")).toEqual([]);
  expect(evidence.forPaths([caller.file.path])).toMatchObject([
    { calls: [["reload", "+1"]] }, { symbols: [["reload", "+1"]] },
  ]);
});

test("risk evidence uses enclosing declarations and removed call sites", () => {
  const api = file("core/a.ts", "");
  api.file.patch = "@@ -10 +10 @@ function runJob() {\n-return 0;\n+return 1;";
  const old = file("cli/main.ts", "");
  old.file.patch = "@@ -42 +41,0 @@\n-runJob();";
  const evidence = createRiskEvidence([api, old]);
  expect(evidence.forPaths([api.file.path])).toMatchObject([
    { symbols: [["runJob", "H1"]] }, { calls: [["runJob", "-42"]] },
  ]);
});

test("assessments add and replace links without leaking between engines", () => {
  const a = file("src/main.ts", "processEvent()");
  const b = file("other/module.ts", "opaque");
  const evidence = createRiskEvidence([a, b]);
  const item = { file: b, model: "fixture", priority: "high" as const, facts: ["observed", "observed"],
    symbols: ["processEvent"], questions: ["why?"], findings: [], summary: "initial" };
  evidence.record(item);
  expect(evidence.related(a.file.path)).toEqual([b.file.path]);
  expect(evidence.forPaths([a.file.path, a.file.path])).toMatchObject([
    { path: a.file.path }, { assessment: { facts: ["observed"], questions: ["why?"] } },
  ]);
  expect(createRiskEvidence([a, b]).related(a.file.path)).toEqual([]);
  evidence.record({ ...item, symbols: [], summary: "resolved", questions: [] });
  expect(evidence.related(a.file.path)).toEqual([]);
  expect(JSON.stringify(evidence.forPaths([b.file.path]))).not.toContain("why?");
});

test("bounded evidence does not join a large directory by proximity alone", () => {
  const files = Array.from({ length: 80 }, (_, i) => file("src/" + i + ".ts", "const x" + i + " = 3"));
  const evidence = createRiskEvidence(files);
  expect(evidence.related(files[0].file.path)).toEqual([]);
  for (const item of files) evidence.record({ file: item, model: "fixture", priority: "medium", summary: "a".repeat(10000),
    facts: [], symbols: [], questions: [], findings: [] });
  const output = JSON.stringify(evidence.forPaths(files.map(item => item.file.path)));
  expect(output.length).toBeLessThanOrEqual(12000);
  expect(output).toContain("src/0.ts");
});

test("risk mode keeps L0 and bypasses enabled L1, planner and planner retry checks", async () => {
  const files = [file("a.ts", "export const value = 1"), file("readme.md", "documentation")];
  const events: ReviewStreamEvent[] = [];
  let reviewed: string[] = [];
  const stage = runMrFunnelStage({
    options: {
      canonicalUrl: "https://example.invalid/mr/1", baseSha: "a", headSha: "b",
      files: files.map(f => f.file), config: {} as ReviewMrOptions["config"],
      riskReview: true, retryPlanner: true, env: fixtureAdapterEnv(),
    },
    funnelConfig: { ...defaultMrFunnelConfig(), filter_categories: ["doc_only"], l1_enabled: true, planner_enabled: true },
    timeoutMs: 1000,
    emitEvent: async event => { events.push(event); },
    onReviewables: items => { reviewed = items.map(f => f.file.path); },
  });
  let next = await stage.next();
  while (!next.done) next = await stage.next();
  expect(next.value.plan).toBeUndefined();
  expect(next.value.skippedFiles).toEqual(["readme.md"]);
  expect(reviewed).toEqual(["a.ts"]);
  expect(events).toMatchObject([
    { type: "funnel_stage", stage: "l0", l0Filtered: 1, l1Status: "skipped" },
    { type: "funnel_stage", stage: "l2_start", deepCrFiles: 1 },
  ]);
});

test("omitted or disabled risk mode preserves legacy disabled-L1 status", async () => {
  for (const mode of [{}, { riskReview: false }]) {
    const events: ReviewStreamEvent[] = [];
    const stage = runMrFunnelStage({
      options: {
        ...mode, canonicalUrl: "https://example.invalid/mr/2", baseSha: "a", headSha: "b",
        files: [file("a.ts", "export const value = 1").file],
        config: {} as ReviewMrOptions["config"], env: fixtureAdapterEnv(),
      },
      funnelConfig: { ...defaultMrFunnelConfig(), l1_enabled: false, planner_enabled: false },
      timeoutMs: 1000,
      emitEvent: async event => { events.push(event); },
      onReviewables: () => {},
    });
    for await (const event of stage) expect(event).toEqual(events.at(-1));
    expect(events).toMatchObject([
      { stage: "l0", l1Status: "disabled", l1InputCount: 1 },
      { stage: "l2_start", l1Status: "disabled", deepCrFiles: 1 },
    ]);
  }
});
