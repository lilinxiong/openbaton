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

test("repairs isolated omissions in one call after validating the original DAG", async () => {
  const build = "srcs/common/livecommon/infra/glue/hybrid/jsb-live-roomhalf/BUILD.bazel";
  const paths = [...Array.from({ length: 282 }, (_, i) => `file-${i}.kt`), build];
  const input = paths.map(path => ({ path, estimatedTokens: 1, fingerprint: path }));
  const caller = { ...second, primaryPaths: [paths[281]], contextPaths: [build] };
  const contract = { ...first, primaryPaths: paths.slice(0, 281), dependsOn: [] };
  let calls = 0;
  const diagnostics: PlannerDiagnostic[] = [];
  const options: PlannerOptions = {
    ...defaults, files: input, onDiagnostic: event => diagnostics.push(event),
    invoke: async () => { calls++; return { tasks: [caller, contract] }; },
  };
  const plan = await runReviewPlanner(options);
  expect(calls).toBe(1);
  expect(diagnostics.map(event => event.kind)).toEqual(["missing-primary"]);
  expect(plan.tasks.flatMap(task => task.primaryPaths).sort()).toEqual([...paths].sort());
  expect(plan.tasks.at(-1)?.primaryPaths).toEqual([build]);
  expect(plan.tasks.at(-2)?.dependsOn).toEqual(plan.tasks.slice(0, -2).map(task => task.id).sort());
  expect(plan.tasks.at(-2)?.contextPaths).toEqual([build]);
  const cached = { ...plan, tasks: plan.tasks.slice(0, -1) };
  await expect(runReviewPlanner({ ...options, cache: { get: () => cached, set: () => {} } })).rejects.toThrow("omitted");
  await expect(runReviewPlanner({ ...options, recoverDraft: false })).rejects.toThrow("omitted");
  const run = (tasks: unknown[]) => runReviewPlanner({ ...options, invoke: async () => ({ tasks }) });
  await expect(run([])).rejects.toThrow("omitted");
  await expect(run([{ ...contract, primaryPaths: paths.slice(0, -4) }])).rejects.toThrow("omitted");
  await expect(run([contract, { ...caller, dependsOn: ["absent"] }])).rejects.toThrow("unknown dependency");
  await expect(run([{ ...contract, dependsOn: [caller.id] }, caller])).rejects.toThrow("cycle");
  const repaired = await run([contract]);
  expect(repaired.tasks.slice(-2).map(task => task.primaryPaths)).toEqual([[paths[281]], [build]]);
});

test("resolves one stray @ only for known dependencies without overriding exact IDs or hiding cycles", async () => {
  const contract = { ...first, id: "T07", primaryPaths: ["a.ts"], dependsOn: [] };
  const other = { ...contract, id: "T08", primaryPaths: ["b.ts"] };
  const caller = { ...second, primaryPaths: ["c.ts"], dependsOn: ["@T07"] };
  const run = (tasks: unknown[], recoverDraft = true) => runReviewPlanner({
    ...defaults, recoverDraft, invoke: async () => ({ tasks }),
  });
  const plan = await run([caller, contract, other]);
  expect(plan.tasks.find(t => t.primaryPaths.includes("c.ts"))?.dependsOn).toEqual([plan.tasks[0].id]);
  const exact = await run([caller, contract, { ...other, id: "@T07" }]);
  expect(exact.tasks[2].dependsOn).toEqual([exact.tasks[1].id]);
  await expect(run([caller, contract, other], false)).rejects.toThrow("unknown dependency");
  await expect(run([{ ...caller, dependsOn: ["@@T07"] }, contract, other])).rejects.toThrow("unknown dependency");
  await expect(run([caller, { ...contract, dependsOn: ["second"] }, other])).rejects.toThrow("cycle");
});

test("maps file dependencies only to a unique original primary owner in a fresh draft", async () => {
  const contract = { ...first, id: "T67", dependsOn: [] };
  const caller = { ...second, primaryPaths: ["@file3"], dependsOn: ["@file1", "@file2"] };
  const run = (tasks: unknown[], recoverDraft = true) => runReviewPlanner({
    ...defaults, contextFiles: ["external.ts"], recoverDraft, invoke: async () => ({ tasks }),
  });
  const plan = await run([caller, contract]);
  expect(plan.tasks[1].dependsOn).toEqual([plan.tasks[0].id]);
  const single = { ...contract, primaryPaths: ["@file1"] };
  const exact = { ...contract, id: "@file1", primaryPaths: ["@file2"] };
  const dependent = { ...caller, dependsOn: ["@file1"] };
  const resolved = await run([dependent, single, exact]);
  expect(resolved.tasks[2].dependsOn).toEqual([resolved.tasks[1].id]);
  await expect(run([caller, contract], false)).rejects.toThrow("unknown dependency");
  await expect(run([contract, { ...caller, primaryPaths: ["@file1", "@file3"] }])).rejects.toThrow("Ambiguous");
  await expect(run([dependent, single, { ...exact, id: "file1" }])).rejects.toThrow("Ambiguous");
  await expect(run([contract, { ...caller, dependsOn: ["@file3"] }])).rejects.toThrow("cycle");
  await expect(run([{ ...contract, dependsOn: ["@file3"] }, caller])).rejects.toThrow("cycle");
  for (const id of ["@file4", "@file999"]) {
    await expect(run([contract, { ...caller, dependsOn: [id] }])).rejects.toThrow("unknown dependency");
  }
});
