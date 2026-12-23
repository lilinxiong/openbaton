import { expect, test } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import { formatAnnotatedPatchForPrompt } from "../src/lib/mr/context.js";
import { runHolisticEngineClusters } from "../src/lib/mr/reviewer/holistic.js";
import { computeMrCustomPromptHash } from "../src/lib/mr/reviewer/helpers.js";
import { preloadResumeEngineReviews } from "../src/lib/mr/reviewer/multi-engine.js";
import { selectRiskProbes } from "../src/lib/mr/reviewer/risk-probes.js";
import { startRiskDeadline } from "../src/lib/mr/reviewer/risk-budget.js";
import { markRiskConfig } from "../src/lib/mr/reviewer/risk-cache.js";
import type { RiskOptions } from "../src/lib/mr/reviewer/risk-contract.js";
import type { ReviewStreamEvent } from "../src/lib/mr/reviewer/types.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { makeTempDir, makeTwoEngineConfig, mrIncrementalUrl, registerMrReviewerTestCleanup } from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

async function fixture(paths: string[]) {
  const home = makeTempDir();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const store = await openMrStore({ env });
  const config = markRiskConfig(makeTwoEngineConfig());
  config.providers!.ds.max_concurrency = 2;
  const events: ReviewStreamEvent[] = [];
  const dirtyFiles = paths.map(path => {
    const file = { path, oldPath: path, status: "M", patch: "@@ -1 +1 @@\n-old\n+new", plus: 1, minus: 1 };
    const annotatedPatch = formatAnnotatedPatchForPrompt(file);
    return { file, annotatedPatch, fingerprint: path, patchBytes: annotatedPatch.length, isLfs: false };
  });
  const now = Date.now();
  const calls: string[][] = [];
  const initial: string[] = [];
  let active = 0;
  let peak = 0;
  const options: RiskOptions = {
    engine: {
      id: "provider:ds", providerId: "ds", name: "DeepSeek", kind: "api-key",
      protocol: "openai-compatible", preset: "deepseek", baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat", candidateModels: ["deepseek-chat"], available: true, enabled: true,
    },
    mrMeta: { canonicalUrl: mrIncrementalUrl, baseSha: "base", headSha: "head", files: dirtyFiles.map(item => item.file) },
    dirtyFiles, stageDir: home, config, riskReview: true,
    riskBudget: { startedAt: now, deadlineAt: now + 5000, reviewUntil: now + 4000 },
    secrets: { engineApiKeys: { "provider:ds": "test" }, hostCookies: {}, hostTokens: {} },
    timeoutMs: 3000, idleTimeoutMs: 3000, totalTimeoutMs: 3000,
    env, store, emit(event) { events.push(event); },
    fetchOverride: async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      const files = JSON.parse(body.messages[1].content).files;
      const verify = !!files[0].questions;
      if (!verify) initial.push(...files.map(file => file.path));
      if (verify) {
        calls.push(files.map(file => file.path));
        peak = Math.max(peak, ++active);
        await delay(30);
        active--;
      }
      const content = JSON.stringify(verify ? {
        items: files.flatMap(file => file.path === "pending" ? [] : file.questions.map(({ id }) => ({
          id, verdict: "confirmed", risk: "high", side: "new", line: 1, codeSnippet: "new", reason: "confirmed", suggestion: "fix",
        }))),
      } : {
        files: files.filter(file => file.path !== "missing").map(({ id, path }) =>
          path === "mixed" ? { id, p: "high", s: path, q: ["original question"],
            d: [{ line: 1, src: "new", risk: "medium", title: "existing", reason: "original", fix: "change" }] } :
          path.startsWith("clean") ? { id, p: "ok", s: path } :
            { id, p: path.startsWith("high") ? "high" : "medium", q: ["check " + path], s: path }),
      });
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } });
    },
  };
  return { options, store, events, calls, initial, peak: () => peak };
}

test("risk review checkpoints clean files before verification, prioritizes grouped questions and samples one clean path", async () => {
  const paths = ["pending", "high1", "clean1", "high2", "clean2", "clean3"];
  const { options, store, events, calls, peak } = await fixture(paths);
  try {
    const results = await runHolisticEngineClusters(options);
    expect(peak()).toBe(2);
    expect(calls).toEqual([["high1", "high2"], ["pending"], ["clean1"]]);
    expect(results.map(r => r.items[0].risk)).toEqual(["unknown", "high", "high", "high", "none", "none"]);
    expect(results[0].context?.complete).toBe(false);
    const firstVerify = events.findIndex(e => e.type === "risk_progress" && e.phase === "verify");
    expect(events.slice(0, firstVerify).filter(e => e.type === "engine_file_done")).toHaveLength(2);
    expect(events.filter(e => e.type === "engine_file_done")).toHaveLength(paths.length);
    expect(events.filter(e => e.type === "engine_finding")).toHaveLength(4);
    expect(events.filter(e => e.type === "engine_task_done")).toHaveLength(3);
    const resultsByPath = new Map(paths.map(path => [path, new Map()]));
    preloadResumeEngineReviews({
      options: { ...options, ...options.mrMeta }, reviewables: options.dirtyFiles,
      reviewedPathSet: new Set(paths), targetEngines: [options.engine],
      customPromptHash: computeMrCustomPromptHash(options.config.mr?.custom_prompt),
      resultsByEngineId: new Map(), resultsByPath,
    });
    expect(resultsByPath.get("pending")!.size).toBe(0);
    expect(resultsByPath.get("high1")!.size).toBe(1);
    expect(events.filter(e => e.type === "risk_progress").at(-1)).toMatchObject({ phase: "verify", completed: 4, total: 4, pending: 1 });
    expect(store.listEngineReviews({ canonicalUrl: mrIncrementalUrl })).toHaveLength(paths.length);
  } finally {
    store.close();
  }
});

test("the cutoff preserves open questions for synthesis without claiming missing first-pass files", async () => {
  const { options, store, calls, events } = await fixture(["high1", "high2"]);
  try {
    options.emit = event => {
      events.push(event);
      if (event.type === "risk_progress" && event.phase === "verify") options.riskBudget.reviewUntil = Date.now();
    };
    const results = await runHolisticEngineClusters(options);
    expect(calls).toEqual([]);
    expect(results.every(r => r.context?.complete === false && r.items[0].risk === "unknown")).toBe(true);
    expect(store.listEngineReviews({ canonicalUrl: mrIncrementalUrl })).toHaveLength(2);
  } finally {
    store.close();
  }
});

test("missing initial rows remain unreviewed while valid siblings are saved", async () => {
  const { options, store, calls } = await fixture(["high1", "missing"]);
  try {
    await expect(runHolisticEngineClusters(options)).rejects.toThrow("missing");
    expect(calls).toEqual([["high1"]]);
    expect(store.listEngineReviews({ canonicalUrl: mrIncrementalUrl }).map(row => row.path)).toEqual(["high1"]);
  } finally {
    store.close();
  }
});

test("an expired first-pass cutoff marks the shared deadline without persisting clean rows", async () => {
  const { options, store } = await fixture(["missing"]);
  options.riskBudget.reviewUntil = Date.now() - 1;
  const deadline = startRiskDeadline({ ...options, ...options.mrMeta });
  try {
    await expect(runHolisticEngineClusters({ ...options, riskBudget: deadline.options.riskBudget })).rejects.toThrow("missing");
    expect(() => deadline.check(true)).toThrow("deadline");
    expect(store.listEngineReviews({ canonicalUrl: mrIncrementalUrl })).toHaveLength(0);
  } finally {
    deadline.close();
    store.close();
  }
});

async function checkpoint(options: RiskOptions) {
  const riskBudget = { ...options.riskBudget };
  return runHolisticEngineClusters({ ...options, riskBudget, emit(event) {
    if (event.type === "risk_progress" && event.phase === "verify") riskBudget.reviewUntil = Date.now();
  } });
}

test("same-head resume verifies pending questions alongside new files and preserves anchored findings", async () => {
  const { options, initial, store, events, calls } = await fixture(["mixed", "high2"]);
  try {
    const [prior] = await checkpoint({ ...options, dirtyFiles: options.dirtyFiles.slice(0, 1) });
    expect(prior.items.map(item => item.reason)).toEqual(["original", "original question"]);
    initial.length = 0;
    const [result] = await runHolisticEngineClusters({ ...options, resume: true });
    expect(initial).toEqual(["high2"]);
    expect(calls).toEqual([["mixed", "high2"]]);
    expect(result.context?.complete).toBe(true);
    expect(result.items[0]).toEqual(prior.items[0]);
    expect(result.items.map(item => item.reason)).toEqual(["original", "confirmed"]);
    expect(events.filter(e => e.type === "engine_file_done")).toHaveLength(2);
    expect(events.filter(e => e.type === "risk_progress" && e.phase === "initial").at(-1))
      .toMatchObject({ completed: 2, total: 2, pending: 2 });
  } finally {
    store.close();
  }
});

test("a fully resumed queue bypasses initial inference and retains unanswered questions", async () => {
  const { options, initial, store, calls } = await fixture(["pending"]);
  try {
    await checkpoint(options);
    initial.length = 0;
    const [result] = await runHolisticEngineClusters({ ...options, resume: true });
    expect(initial).toEqual([]);
    expect(calls).toEqual([["pending"]]);
    expect(result.context?.complete).toBe(false);
    expect(result.items.map(item => item.reason)).toEqual(["check pending"]);
  } finally {
    store.close();
  }
});

for (const change of ["full", "head", "base", "prompt", "model", "engine", "fingerprint", "LFS", "legacy", "invalid anchor"]) {
  test("risk checkpoint falls back to initial review for " + change, async () => {
    const { options, initial, store } = await fixture(["mixed"]);
    try {
      await checkpoint(options);
      initial.length = 0;
      options.resume = change !== "full";
      if (change === "base") options.mrMeta.baseSha = "other";
      if (change === "head") options.mrMeta.headSha = "other";
      if (change === "prompt") options.config.mr!.custom_prompt = "new custom prompt";
      if (change === "model") options.engine.candidateModels = ["other"];
      if (change === "engine") {
        options.engine.id = "provider:other";
        options.secrets = { engineApiKeys: { "provider:other": "test" }, hostCookies: {}, hostTokens: {} };
      }
      if (change === "fingerprint") options.dirtyFiles[0].fingerprint = "new";
      if (change === "LFS") options.dirtyFiles[0].isLfs = true;
      if (change === "legacy" || change === "invalid anchor") {
        const [row] = store.listEngineReviews({ canonicalUrl: mrIncrementalUrl });
        if (change === "legacy") row.result.context = { mode: "risk-verify", complete: false };
        else row.result.items[0].newLine = 1337;
        store.saveEngineReview(row);
      }
      await checkpoint(options);
      expect(initial).toEqual(["mixed"]);
    } finally {
      store.close();
    }
  });
}

const switchLines = [
  "const generation = ++currentGeneration", "const readyGate = new Promise(resolve => onReady = resolve)",
  "if (generation !== currentGeneration) return", "await readyGate", "startWorker()",
];
const rollbackLines = ["isRunning = true", "if (task.isCancelled) {", "return", "retryUpload()"];
const handoffLines = ["const prior = owner", "sink.attachSession(session)", "owner = sink", "prior.release()"];

function changed(path: string, lines: string[]) {
  const patch = "@@ -0,0 +1," + lines.length + " @@\n" + lines.map(line => "+" + line).join("\n");
  return { path, oldPath: path, status: "M", patch, plus: lines.length, minus: 0 };
}

test("targeted clean probes point to actual changed branches, gates and owners", () => {
  for (const [lines, snippets] of [
    [switchLines, ["currentGeneration", "readyGate", "切换代次"]],
    [rollbackLines, ["isRunning", "task.isCancelled", "return", "重试"]],
    [handoffLines, ["sink.attachSession", "prior.release", "所有权"]],
  ]) {
    const question = selectRiskProbes([changed("worker.ts", lines)]).get("worker.ts");
    for (const snippet of snippets) expect(question).toContain(snippet);
  }
});

test("targeted probes ignore context, simple edits, comments, generated code and tests", () => {
  const context = changed("manager.ts", switchLines);
  context.patch = "@@ -1,5 +1,6 @@\n" + switchLines.map(line => " " + line).join("\n") + "\n+trace()";
  const files = [
    context, changed("single.ts", ["generation++", "const gate = new Promise(fn)", "await gate"]),
    changed("handlers.ts", ["generation++", "generation++", "generation++", "generation++"]),
    changed("comments.ts", switchLines.map(line => "// " + line)),
    changed("strings.ts", switchLines.map(line => 'trace("' + line + '")')),
    changed("output.ts", ["// Code generated by tool. DO NOT EDIT.", ...switchLines]),
    ...["tests/a.ts", "commonTest/Unit.kt", "src/WorkerTest.java", "lib/specs/a.kt", "worker.test.ts",
      "worker_spec.py", "generated/app.ts", "file.g.dart", "proto.pb.go", "README.md"].map(path => changed(path, switchLines)),
  ];
  expect(selectRiskProbes(files).size).toBe(0);
});

test("MR-wide probe ranking respects the cap and is independent of file order", () => {
  const candidates = Array.from({ length: 501 }, (_, i) => changed(i + ".ts", rollbackLines));
  candidates[49] = changed("switch.ts", switchLines);
  expect([...selectRiskProbes(candidates.slice(0, 50)).keys()]).toEqual(["switch.ts"]);
  expect(selectRiskProbes(candidates.slice(0, 51)).size).toBe(2);
  const selected = [...selectRiskProbes(candidates)];
  expect(selected).toHaveLength(10);
  expect([...selectRiskProbes(candidates.reverse())]).toEqual(selected);
});

test("targeted clean probes supplement sampling and unresolved answers remain pending", async () => {
  for (const reversed of [false, true]) {
    const paths = ["cleanSimple.ts", "cleanSwitch.ts", "cleanRollback.ts"];
    const { options, store, calls } = await fixture(reversed ? paths.reverse() : paths);
    try {
      for (const item of options.dirtyFiles) {
        if (item.file.path === "cleanSimple.ts") continue;
        Object.assign(item.file, changed(item.file.path, item.file.path === "cleanSwitch.ts" ? switchLines : rollbackLines));
        item.annotatedPatch = formatAnnotatedPatchForPrompt(item.file);
        item.patchBytes = item.annotatedPatch.length;
      }
      const results = await runHolisticEngineClusters(options);
      const target = results[paths.indexOf("cleanSwitch.ts")];
      expect(target.context?.complete).toBe(false);
      expect(target.items[0].reason).toContain("readyGate");
      expect(target.items[0].risk).toBe("unknown");
      expect(calls.flat()).toContain("cleanSwitch.ts");
      expect(calls.flat()).toHaveLength(2);
    } finally {
      store.close();
    }
  }
});

test("a selected path with a model question keeps its original question only", async () => {
  const { options, store } = await fixture(["highSwitch.ts"]);
  try {
    const [item] = options.dirtyFiles;
    Object.assign(item.file, changed(item.file.path, switchLines));
    item.annotatedPatch = formatAnnotatedPatchForPrompt(item.file);
    item.patchBytes = item.annotatedPatch.length;
    const [result] = await checkpoint(options);
    expect(result.items.map(finding => finding.reason)).toEqual(["check highSwitch.ts"]);
  } finally {
    store.close();
  }
});
