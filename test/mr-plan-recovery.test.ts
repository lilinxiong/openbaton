import { expect, test } from "bun:test";
import { runReviewPlanner, type PlannerDiagnostic, type PlannerOptions } from "../src/lib/mr/planner/index.js";
import { buildPlannedClusters } from "../src/lib/mr/reviewer/planned-clusters.js";
import type { ReviewableMrFile } from "../src/lib/mr/reviewer/types.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { registerMrFoundationCleanup } from "./helpers/batch-b-mr-foundation.js";

const { isolated } = registerMrFoundationCleanup();
const files = ["a.ts", "b.ts", "c.ts"].map(path => ({ path, fingerprint: path, estimatedTokens: 50 }));
const first = { id: "first", title: "First", priority: 90, primaryPaths: ["@file1", "@file2"], contextPaths: [], reason: "Related changes" };
const second = { id: "second", title: "Second", priority: 50, primaryPaths: ["@file2", "@file3"], contextPaths: [], dependsOn: ["first"], reason: "Caller" };

const defaults: PlannerOptions = {
  files, budgetTokens: 1000, recoverDraft: true, invoke: async () => ({ tasks: [first, second] }),
};

function reviewable(path: string): ReviewableMrFile {
  return {
    file: { path, oldPath: path, status: "M", patch: "patch", plus: 1, minus: 1 },
    fingerprint: path, isLfs: false, annotatedPatch: "patch", patchBytes: 200,
  };
}

test("recovers a fresh planner draft, persists complete ownership, and schedules every file once", async () => {
  const { home } = isolated();
  const url = "https://example.invalid/repo/merge_requests/1";
  const store = await openMrStore(home);
  const diagnostics: PlannerDiagnostic[] = [];
  try {
    const plan = await runReviewPlanner({
      ...defaults,
      onDiagnostic: event => diagnostics.push(event),
      cache: {
        get: hash => store.getReviewPlan(url, hash),
        set: (_, value) => store.saveReviewPlan(url, value),
      },
    });
    const persisted = store.getReviewPlan(url, plan.inputHash)!;
    expect(persisted).toEqual(plan);
    expect(diagnostics.map(({ kind, taskIndex, field }) => ({ kind, taskIndex, field }))).toEqual([
      { kind: "missing-dependencies", taskIndex: 1, field: "dependsOn" },
      { kind: "duplicate-primary", taskIndex: 2, field: "primaryPaths" },
    ]);
    expect(plan.tasks[0].dependsOn).toEqual([]);
    expect(plan.tasks[1].contextPaths).toEqual(["b.ts"]);
    expect(plan.tasks[1].dependsOn).toEqual([plan.tasks[0].id]);
    const clusters = buildPlannedClusters(persisted, files.map(file => reviewable(file.path)));
    expect(clusters.map(cluster => cluster.files.map(file => file.file.path))).toEqual([["a.ts", "b.ts"], ["c.ts"]]);
  } finally {
    store.close();
  }
});

test("recovery rejects ambiguous or invalid drafts and never persists them", async () => {
  const persisted: unknown[] = [];
  const run = (tasks: unknown[]) => runReviewPlanner({
    ...defaults,
    invoke: async () => ({ tasks }),
    cache: { get: () => undefined, set: (_, plan) => { persisted.push(plan); } },
  });
  await expect(run([first, { ...second, primaryPaths: ["@file2"] }])).rejects.toThrow("duplicate primaryPaths leave no primary files");
  await expect(run([first])).rejects.toThrow("omitted primary files");
  await expect(run([first, { ...second, primaryPaths: ["@file99"] }])).rejects.toThrow("Unknown primary file reference");
  await expect(run([first, { ...second, contextPaths: ["@file99"] }])).rejects.toThrow("unknown context file ID");
  await expect(run([first, { ...second, dependsOn: ["missing"] }])).rejects.toThrow("unknown dependency");
  await expect(run([{ ...first, dependsOn: ["second"] }, second])).rejects.toThrow("cycle");
  await expect(run([{ ...first, dependsOn: null }, second])).rejects.toThrow("Invalid review task 1: dependsOn");
  await expect(run([{ ...first, dependsOn: [], primaryPaths: ["@file1", "@file1", "@file2"] }, second])).rejects.toThrow("duplicate");
  expect(persisted).toEqual([]);
});

test("recovery does not relax validation of cached plans", async () => {
  const valid = await runReviewPlanner(defaults);
  const cached = { ...valid, tasks: [valid.tasks[0], { ...valid.tasks[1], primaryPaths: ["b.ts", "c.ts"] }] };
  await expect(runReviewPlanner({ ...defaults, cache: { get: () => cached, set: () => {} } })).rejects.toThrow("duplicate");
});

test("distinguishes invocation failures from planner validation and incremental fallback", async () => {
  const diagnostics: PlannerDiagnostic[] = [];
  const onDiagnostic = (event: PlannerDiagnostic) => diagnostics.push(event);
  const failure = new Error("network disconnected");
  await expect(runReviewPlanner({ ...defaults, invoke: async () => { throw failure; }, onDiagnostic })).rejects.toThrow(failure.message);
  expect(diagnostics).toEqual([]);
  await expect(runReviewPlanner({ ...defaults, invoke: async () => ({ tasks: [{ ...first, dependsOn: null }] }), onDiagnostic })).rejects.toThrow("dependsOn");
  expect(diagnostics).toMatchObject([{ kind: "validation-error", taskIndex: 1, field: "dependsOn" }]);
  diagnostics.length = 0;
  const semanticFiles = files.map(file => ({ ...file, semantic: { summary: file.path, symbols: [file.path], relations: [], complete: true } }));
  const previous = await runReviewPlanner({ ...defaults, files: semanticFiles });
  const plan = await runReviewPlanner({
    ...defaults,
    files: semanticFiles.map(file => file.path === "c.ts" ? { ...file, fingerprint: "changed" } : file),
    cache: { get: () => undefined, getPrevious: () => previous, set: () => {} },
    invoke: async request => {
      if (JSON.parse(request.prompt).retainedTasks.length) throw failure;
      return { tasks: [first, second] };
    },
    onDiagnostic,
  });
  expect(plan.tasks).toHaveLength(2);
  expect(diagnostics.map(event => event.kind)).toEqual(["incremental-fallback", "missing-dependencies", "duplicate-primary"]);
});
