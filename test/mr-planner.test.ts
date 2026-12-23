import { describe, expect, test } from "bun:test";
import { runReviewPlanner, type PlannerOptions } from "../src/lib/mr/planner/index.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { registerMrFoundationCleanup } from "./helpers/batch-b-mr-foundation.js";

const { isolated } = registerMrFoundationCleanup();

const files = [
  { path: "src/z.ts", fingerprint: "z", estimatedTokens: 60 },
  { path: "src/b.ts", fingerprint: "b", estimatedTokens: 35 },
  { path: "src/a.ts", fingerprint: "a", estimatedTokens: 35 },
];
const firstTask = {
  id: "dependency",
  title: "Contract",
  priority: 90,
  primaryPaths: ["src/a.ts", "src/b.ts"],
  contextPaths: ["src/interface.ts"],
  dependsOn: [],
  reason: "Related contract changes",
};
const secondTask = {
  id: "dependent",
  title: "Caller",
  priority: 50,
  primaryPaths: ["src/z.ts"],
  contextPaths: ["src/a.ts"],
  dependsOn: ["dependency"],
  reason: "Caller uses contract",
};
const defaults: PlannerOptions = {
  files,
  contextFiles: ["src/interface.ts"],
  budgetTokens: 40,
  invoke: async () => ({ tasks: [secondTask, firstTask] }),
};

describe("MR review planning", () => {
  test("splits over-budget groups, preserves dependencies, and keeps stable ids", async () => {
    const plan = await runReviewPlanner(defaults);
    expect(plan.tasks.map((task) => task.primaryPaths)).toEqual([
      ["src/a.ts"], ["src/b.ts"], ["src/z.ts"],
    ]);
    expect(plan.tasks[2].dependsOn).toEqual(plan.tasks.slice(0, 2).map((task) => task.id).sort());
    expect(plan.tasks[2].estimatedTokens).toBe(60);
    expect(plan.tasks[0].contextPaths).toEqual(["src/b.ts", "src/interface.ts"]);
    const reordered = await runReviewPlanner({ ...defaults, files: [...files].reverse() });
    expect(reordered).toEqual(plan);
  });

  test("rejects malformed plans and coverage gaps", async () => {
    const createPlan = (tasks: unknown[]) => runReviewPlanner({ ...defaults, invoke: async () => ({ tasks }) });
    await expect(createPlan([firstTask])).rejects.toThrow("omitted");
    await expect(createPlan([firstTask, { ...secondTask, primaryPaths: ["src/a.ts", "src/z.ts"] }]))
      .rejects.toThrow("duplicate");
    await expect(createPlan([{ ...firstTask, contextPaths: ["unknown"] }, secondTask]))
      .rejects.toThrow("unknown context");
    await expect(createPlan([{ ...firstTask, dependsOn: ["dependent"] }, secondTask]))
      .rejects.toThrow("cycle");
  });

  test("persists exact input hashes and refreshes after semantic changes", async () => {
    const { home } = isolated();
    const url = "https://github.com/test/project/pull/1";
    let calls = 0;
    let store = await openMrStore(home);
    const options: PlannerOptions = {
      ...defaults,
      invoke: async () => { calls++; return { tasks: [firstTask, secondTask] }; },
      cache: {
        get: (inputHash) => store.getReviewPlan(url, inputHash),
        set: (_inputHash, plan) => store.saveReviewPlan(url, plan),
      },
    };
    try {
      const plan = await runReviewPlanner(options);
      store.close();
      store = await openMrStore(home);
      expect(await runReviewPlanner(options)).toEqual(plan);
      expect(calls).toBe(1);
      expect(store.getReviewPlan("another-url", plan.inputHash)).toBeUndefined();
      await runReviewPlanner({ ...options, files: files.map((file) => ({ ...file, summary: "changed" })) });
      expect(calls).toBe(2);
      await runReviewPlanner({ ...options, forceRefresh: true });
      expect(calls).toBe(3);
    } finally {
      store.close();
    }
  });
});

describe("incremental MR planning", () => {
  const semanticFiles = [
    { ...files[0], semantic: { summary: "Caller", symbols: ["call"], relations: ["contract"], complete: true } },
    { ...files[1], semantic: { summary: "Independent", symbols: ["unrelated"], relations: [], complete: true } },
    { ...files[2], semantic: { summary: "Contract", symbols: ["contract"], relations: [], complete: true } },
  ];
  const contract = { ...firstTask, primaryPaths: ["src/a.ts"], contextPaths: [] };
  const independent = { ...firstTask, id: "unrelated", primaryPaths: ["src/b.ts"], contextPaths: [] };
  const initial = async () => runReviewPlanner({
    ...defaults,
    files: semanticFiles,
    invoke: async () => ({ tasks: [contract, independent, secondTask] }),
  });

  test("preserves independent task across revisions and replans affected callers", async () => {
    const previous = await initial();
    const independentTask = previous.tasks.find(task => task.primaryPaths[0] === "src/b.ts")!;
    const plan = await runReviewPlanner({
      ...defaults,
      files: semanticFiles.map(file => file.path === "src/a.ts" ? { ...file, fingerprint: "next" } : file),
      cache: {
        get: () => undefined,
        getPrevious: () => previous,
        set: () => {},
      },
      invoke: async ({ prompt }) => {
        const input = JSON.parse(prompt);
        expect(input.files.map(file => file.path)).toEqual(["src/a.ts", "src/z.ts"]);
        expect(input.retainedTasks).toEqual([independentTask]);
        const ids = Object.fromEntries(input.files.map(file => [file.path, file.fileId]));
        const retainedFileId = Object.entries(input.contextFileIds).find(([, path]) => path === "src/b.ts")?.[0];
        return { tasks: [
          { ...contract, primaryPaths: [ids["src/a.ts"]], contextPaths: [retainedFileId], dependsOn: [independentTask.id] },
          { ...secondTask, primaryPaths: [ids["src/z.ts"]], contextPaths: [ids["src/a.ts"]] },
        ] };
      },
    });
    expect(plan.tasks.find(task => task.id === independentTask.id)).toEqual(independentTask);
    expect(plan.tasks.find(task => task.primaryPaths[0] === "src/a.ts")?.dependsOn).toEqual([independentTask.id]);
    expect(plan.tasks.flatMap(task => task.primaryPaths).sort()).toEqual(["src/a.ts", "src/b.ts", "src/z.ts"]);
  });

  test("rejects invalid incremental dependencies then requests a complete plan", async () => {
    const previous = await initial();
    let requests = 0;
    const plan = await runReviewPlanner({
      ...defaults,
      files: semanticFiles.map(file => file.path === "src/a.ts" ? { ...file, fingerprint: "next" } : file),
      cache: {
        get: () => undefined,
        getPrevious: () => previous,
        set: () => {},
      },
      invoke: async ({ prompt }) => {
        requests++;
        const input = JSON.parse(prompt);
        if (input.retainedTasks.length) return { tasks: [{ ...contract, dependsOn: ["missing"] }, secondTask] };
        return { tasks: [contract, independent, secondTask] };
      },
    });
    expect(requests).toBe(2);
    expect(plan.tasks).toHaveLength(3);
  });

  test("uses latest plan scoped to provider configuration after reopen", async () => {
    const { home } = isolated();
    const url = "https://github.com/test/project/pull/2";
    let store = await openMrStore(home);
    try {
      const plan = await runReviewPlanner({
        ...defaults,
        cacheScope: "provider/model",
        cache: {
          get: () => undefined,
          set: (_inputHash, plan) => store.saveReviewPlan(url, plan),
        },
      });
      store.close();
      store = await openMrStore(home);
      expect(store.getLatestReviewPlan(url, "provider/model")).toEqual(plan);
      expect(store.getLatestReviewPlan(url, "other/model")).toBeUndefined();
    } finally {
      store.close();
    }
  });
});

test("only verified external callers can become context and never a primary", async () => {
  const external = "src/unchangedCaller.ts";
  const opts = {
    ...defaults, snapshotHead: "a".repeat(40),
    invoke: async () => ({ tasks: [{ ...firstTask, contextPaths: [external] }, secondTask] }),
  };
  await expect(runReviewPlanner({ ...opts, validateContext: async () => false })).rejects.toThrow("unknown context");
  const plan = await runReviewPlanner({ ...opts, validateContext: async path => path === external });
  expect(plan.tasks.flatMap(task => task.contextPaths)).toContain(external);
  expect(plan.tasks.flatMap(task => task.primaryPaths)).not.toContain(external);
});

test("the visible planning policy is replaceable while the JSON contract stays fixed", async () => {
  const { DEFAULT_PLANNER_PROMPT } = await import("../src/lib/mr/planner/prompt.js");
  const prompts: string[] = [];
  const run = (planningPrompt?: string, previous?: Awaited<ReturnType<typeof runReviewPlanner>>) =>
    runReviewPlanner({
      ...defaults, planningPrompt,
      cache: { get: () => previous, getPrevious: () => previous, set: () => {} },
      invoke: async request => {
        prompts.push(request.systemPrompt);
        return defaults.invoke(request);
      },
    });
  const initial = await run();
  expect(prompts[0]).toContain(DEFAULT_PLANNER_PROMPT);
  const custom = await run("只按模块分批", initial);
  expect(prompts[1]).toContain("只按模块分批");
  expect(prompts[1]).not.toContain(DEFAULT_PLANNER_PROMPT);
  expect(prompts[1]).toContain("Return valid JSON");
  expect(custom.inputHash).not.toBe(initial.inputHash);
  const reset = await run("  ", custom);
  expect(reset.inputHash).toBe(initial.inputHash);
  expect(prompts[2]).toBe(prompts[0]);
});

test("resolves short file IDs deterministically without reconstructing long paths", async () => {
  const path = "src/features/review/application/impl/platform/android/review/session/implementation.ts";
  const context = "src/features/review/domain/models/contracts/implementation.ts";
  let references: string[] = [];
  const plan = await runReviewPlanner({
    ...defaults,
    files: [{ path, fingerprint: "deep", estimatedTokens: 20 }],
    contextFiles: [context],
    invoke: async request => {
      const input = JSON.parse(request.prompt);
      references = Object.keys(input.contextFileIds);
      expect(input.files[0].path).toBe(path);
      expect(input.files[0].fileId).toBe("@file1");
      expect(request.systemPrompt).toContain("short fileId");
      return { tasks: [{
        ...firstTask, primaryPaths: [input.files[0].fileId], contextPaths: ["@file2"],
      }] };
    },
  });
  expect(references).toEqual(["@file2"]);
  expect(plan.tasks[0].primaryPaths).toEqual([path]);
  expect(plan.tasks[0].contextPaths).toEqual([context]);
});

test("rejects unknown, duplicate, omitted and context-only file references", async () => {
  const plan = (primaryPaths: string[], contextPaths: string[] = []) => runReviewPlanner({
    ...defaults,
    validateContext: async () => true,
    invoke: async () => ({ tasks: [{ ...firstTask, primaryPaths, contextPaths }] }),
  });
  await expect(plan(["@file99"])).rejects.toThrow("Unknown primary file reference: @file99");
  await expect(plan(["@file4"])).rejects.toThrow("Unknown primary file reference");
  await expect(plan(["@file1", "src/a.ts", "@file2", "@file3"])).rejects.toThrow("duplicate");
  await expect(plan(["@file1", "@file2"])).rejects.toThrow("omitted primary files: src/z.ts");
  await expect(plan(["@file1", "@file2", "@file3"], ["@file99"])).rejects.toThrow("unknown context file ID");
});

test("replans legacy interface buckets and enforces ownership, linked context and prerequisite bounds", async () => {
  const contracts = Array.from({ length: 43 }, (_, i) => ({
    path: `api/File${String(i).padStart(2, "0")}.kt`, fingerprint: String(i), estimatedTokens: 1,
    semantic: { summary: "API", complete: true, symbols: [`Api${i}`], relations: i ? ["calls Api0()"] : ["calls Api42()"] },
  }));
  const paths = contracts.map(file => file.path);
  const tasks = [{ ...firstTask, primaryPaths: paths }, { ...secondTask, contextPaths: [paths[0]] }];
  let calls = 0;
  const options: PlannerOptions = {
    ...defaults, files: [...contracts, files[0]], budgetTokens: 1000,
    invoke: async ({ prompt, systemPrompt }) => {
      calls++;
      expect(JSON.parse(prompt).maxPrimaryFiles).toBe(8);
      expect(systemPrompt).toContain("investigation cost");
      return { tasks };
    },
  };
  const plan = await runReviewPlanner(options);
  const parts = plan.tasks.slice(0, -1);
  expect(parts).toHaveLength(6);
  expect(parts.flatMap(task => task.primaryPaths).sort()).toEqual(paths);
  expect(parts[0].primaryPaths).toContain(paths[42]);
  expect(new Set(parts.map(task => task.title)).size).toBe(parts.length);
  for (const task of parts) {
    expect(task.primaryPaths.length).toBeLessThanOrEqual(8);
    expect(task.contextPaths).toContain("src/interface.ts");
    expect(task.contextPaths.length).toBeLessThanOrEqual(3);
    expect(task.contextPaths.some(path => task.primaryPaths.includes(path))).toBe(false);
  }
  expect(parts[1].contextPaths).toContain(paths[0]);
  expect(plan.tasks.at(-1)?.dependsOn).toEqual(parts.map(task => task.id).sort());
  const legacy = {
    ...plan, inputHash: "old", planningInput: { ...plan.planningInput!, version: "planner-v2" },
    tasks: tasks.map(task => ({ ...task, estimatedTokens: task.primaryPaths.length })),
  };
  const cache = { get: () => legacy, getPrevious: () => legacy, set: () => {} };
  expect(await runReviewPlanner({ ...options, files: [...options.files].reverse(), cache })).toEqual(plan);
  expect(calls).toBe(2);
  await expect(runReviewPlanner({ ...options, cache, invoke: async () => { throw new Error("offline"); } })).rejects.toThrow("offline");
  // Even an incorrectly imported current-version row must pass the hard limit.
  expect(await runReviewPlanner({ ...options, cache: { ...cache, get: () => ({ ...plan, tasks: legacy.tasks }) } })).toEqual(plan);
  expect(calls).toBe(2);
});
