import { setTimeout as delay } from "node:timers/promises";
import { expect, it, spyOn } from "bun:test";
import * as agent from "../src/lib/agent/index.js";
import type { ReviewTask } from "../src/lib/mr/planner/index.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { runReviewClusters } from "../src/lib/mr/reviewer/cluster-scheduler.js";
import { runHolisticEngineClusters } from "../src/lib/mr/reviewer/holistic.js";
import type { ReviewableMrFile, ReviewStreamEvent } from "../src/lib/mr/reviewer/types.js";
import { makeTempDir, makeTwoEngineConfig, mrIncrementalUrl, registerMrReviewerTestCleanup } from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

function makeGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  return { promise, resolve };
}

function task(id: string, ...dependsOn: string[]): ReviewTask {
  return { id, title: id, reason: id, primaryPaths: [id], contextPaths: [], priority: 1, estimatedTokens: 1, dependsOn };
}

function file(path: string): ReviewableMrFile {
  return {
    file: { path, oldPath: path, status: "M", patch: "@@ -1 +1 @@\n-old\n+new", plus: 1, minus: 1 },
    fingerprint: path, isLfs: false, annotatedPatch: "patch", patchBytes: 5,
  };
}

function cluster(t: ReviewTask) {
  return { task: t, files: [file(t.id)], totalBytes: 5 };
}

it("fills idle slots around a blocked cached dependency and returns plan order", async () => {
  const tasks = [task("a"), task("cached", "a"), task("b", "cached"), task("c"), task("d")];
  const clusters = tasks.filter(t => t.id !== "cached").map(cluster);
  const started: string[] = [];
  const gate = makeGate();
  const results = await runReviewClusters(clusters, { inputHash: "x", tasks }, 2, undefined, async ({ task }) => {
    started.push(task!.id);
    if (task!.id === "a") await gate.promise;
    if (task!.id === "d") gate.resolve();
    return task!.id;
  });
  expect(started).toEqual(["a", "c", "d", "b"]);
  expect(results).toEqual(["a", "b", "c", "d"]);
});

it("continues independent work, drains the first pass, and retries newly unlocked descendants at most once", async () => {
  const tasks = [task("a"), task("b", "a"), task("c"), task("d", "c"), task("e", "b")];
  const started: string[] = [];
  const finished: string[] = [];
  const result = await runReviewClusters(tasks.map(cluster), { inputHash: "x", tasks }, 2, undefined, async ({ task }, batch, signal, retry) => {
    const id = task!.id;
    started.push(id + batch);
    if (["a", "b"].includes(id) && !retry) throw new Error("transient error");
    if (id === "c") await delay(5);
    signal.throwIfAborted();
    finished.push(id);
    return id;
  });
  expect(started).toEqual(["a1", "c2", "d3", "a1", "b4", "b4", "e5"]);
  expect(finished).toEqual(["c", "d", "a", "b", "e"]);
  expect(result).toEqual(["a", "b", "c", "d", "e"]);
});

it("groups multiple failed batches after all ready work and reports blocked descendants", async () => {
  const tasks = [task("a"), task("b", "a"), task("c"), task("d"), task("e", "b")];
  tasks[0].title = "Check interfaces";
  tasks[1].title = "Check consumers";
  const started: string[] = [];
  const run = runReviewClusters(tasks.map(cluster), { inputHash: "x", tasks }, 1, undefined, async ({ task }, _, __, retry) => {
    started.push(task!.id);
    if (task!.id !== "d") throw new Error(retry ? "still incomplete" : "failed");
  });
  await expect(run).rejects.toThrow("Failed review tasks: Check interfaces [a] (still incomplete); c (still incomplete). Blocked tasks: Check consumers [b], e");
  expect(started).toEqual(["a", "c", "d", "a", "c"]);
});

it("does not replay prohibited tools or timeouts and stops dispatch on provider-wide errors", async () => {
  const tasks = [task("a"), task("b"), task("c"), task("d"), task("e", "a")];
  const started: string[] = [];
  const run = runReviewClusters(tasks.map(cluster), { inputHash: "x", tasks }, 1, undefined, async ({ task }) => {
    started.push(task!.id);
    if (task!.id === "a") throw new Error("Codex review attempted a prohibited MCP tool");
    if (task!.id === "b") throw Object.assign(new Error("deadline reached"), { name: "TimeoutError" });
    throw Object.assign(new Error("invalid credentials"), { httpStatus: 401 });
  });
  await expect(run).rejects.toThrow("Blocked tasks: d, e");
  expect(started).toEqual(["a", "b", "c"]);
});

it("interrupts live workers on user cancellation without launching deferred retries", async () => {
  const tasks = [task("a"), task("b"), task("c", "a")];
  const parent = new AbortController();
  const started: string[] = [];
  let interrupted = false;
  const run = runReviewClusters(tasks.map(cluster), { inputHash: "x", tasks }, 2, parent.signal, async ({ task }, _, signal) => {
    started.push(task!.id);
    if (task!.id === "a") {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      await delay(5);
      interrupted = signal.aborted;
    } else {
      setTimeout(() => parent.abort("cancelled"), 1);
      throw new Error("first failure");
    }
  });
  await expect(run).rejects.toThrow("cancelled");
  expect(started).toEqual(["a", "b"]);
  expect(interrupted).toBe(true);
});

it("runs planned provider requests concurrently with ordered evidence and exactly one completion per file", () =>
  review("complete"));

it("retries only missing primary files once and publishes both attempts as prerequisite evidence", () =>
  review("recover"));

it("saves independent results and blocks only dependent tasks after repeated omissions", () =>
  review("omit"));

it("retries unstructured responses once, retaining active sibling results", () =>
  review("invalid"));

async function review(mode: "complete" | "recover" | "omit" | "invalid") {
  const failure = mode === "omit" || mode === "invalid";
  const home = makeTempDir();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const config = makeTwoEngineConfig();
  config.providers!.ds.max_concurrency = 2;
  const tasks = [task("a"), task("b", "a"), task("c"), task("d")];
  if (mode !== "complete") tasks[0].primaryPaths.push("missing");
  const dirtyFiles = tasks.flatMap(t => t.primaryPaths.map(file));
  const events: ReviewStreamEvent[] = [];
  const calls: string[][] = [];
  const gate = makeGate();
  const store = await openMrStore({ env });
  let prior = "";
  let retryEvidence: string[] = [];
  const pending = runHolisticEngineClusters({
    engine: {
      id: "provider:ds", providerId: "ds", name: "DeepSeek", kind: "api-key",
      protocol: "openai-compatible", preset: "deepseek", baseUrl: "https://api.deepseek.com/v1",
      model: "deepseek-chat", candidateModels: ["deepseek-chat"], available: true, enabled: true,
    },
    mrMeta: { canonicalUrl: mrIncrementalUrl, baseSha: "base", headSha: "head", files: dirtyFiles.map(item => item.file) },
    dirtyFiles, stageDir: home, config, plan: { inputHash: "x", tasks },
    secrets: { engineApiKeys: { "provider:ds": "test" }, hostCookies: {}, hostTokens: {} },
    timeoutMs: 3000, idleTimeoutMs: 3000, totalTimeoutMs: 3000,
    env, store,
    emit(event) {
      events.push(event);
      if (event.type === "engine_task_done" && event.taskId === "a" && failure) gate.resolve();
    },
    fetchOverride: async (_url, init) => {
      const prompt = JSON.parse(JSON.parse(String(init?.body)).messages[1].content);
      const path = prompt.files[0].path;
      calls.push(prompt.files.map(item => item.path));
      if (failure && path === "c") {
        await gate.promise;
        await delay(5);
      }
      if (!failure && path === "a") await gate.promise;
      if (path === "d") gate.resolve();
      if (path === "b") prior = JSON.stringify(prompt.reviewTask.evidence);
      if (path === "missing") retryEvidence = prompt.reviewTask.contextPaths;
      const reported = mode === "omit" && path === "missing" ? "a" : path;
      const done = { type: "file_reviewed", path: reported, risk: "none", summary: "done-" + path };
      const late = { type: "finding", path: reported, hunk: 1, side: "new", newLine: 1, risk: "medium", reason: "late", suggestion: "fix" };
      const content = mode === "invalid" && path === "a" ? "invalid\n" : [done, late, done].map(line => JSON.stringify(line)).join("\n") + "\n";
      return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  try {
    if (failure) {
      await expect(pending).rejects.toThrow(mode === "invalid" ? "0 structured review events" : "omitted review results for 1 files: missing");
      expect(events.filter(e => e.type === "engine_task_done")).toHaveLength(4);
      expect(store.listEngineReviews({ canonicalUrl: mrIncrementalUrl }).map(r => r.path).sort()).toEqual(mode === "invalid" ? ["c", "d"] : ["a", "c", "d"]);
      expect(calls.filter(paths => !["c", "d"].includes(paths[0]))).toEqual(
        [["a", "missing"], mode === "invalid" ? ["a", "missing"] : ["missing"]],
      );
      expect(calls.at(-1)).toEqual(mode === "invalid" ? ["a", "missing"] : ["missing"]);
      return;
    }
    const result = await pending;
    expect(result.map(r => r.items[0].reason)).toEqual(dirtyFiles.map(item => "done-" + item.file.path));
    expect(prior).toContain("done-a");
    if (mode === "recover") {
      expect(prior).toContain("done-missing");
      expect(retryEvidence).not.toContain("a");
      expect(calls.filter(paths => paths[0] === "a" || paths[0] === "missing")).toEqual([["a", "missing"], ["missing"]]);
    } else {
      expect(events.flatMap(e => e.type === "engine_progress" ? [[e.taskId, e.clusterIndex]] : []))
        .toEqual([["a", 1], ["c", 2], ["d", 3], ["b", 4]]);
    }
    expect(events.filter(e => e.type === "engine_file_done")).toHaveLength(dirtyFiles.length);
    expect(events.filter(e => e.type === "engine_task_done")).toHaveLength(mode === "recover" ? 5 : 4);
    expect(events.filter(e => e.type === "engine_finding")).toHaveLength(0);
  } finally {
    store.close();
  }
}

it("retries only unfinished SDK paths after an interrupted batch, without treating file names as provider errors", async () => {
  const home = makeTempDir();
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const config = makeTwoEngineConfig();
  config.providers!.ds.agent_runtime = "claude";
  config.providers!.ds.max_concurrency = 1;
  const tasks = [task("first"), task("blocked", "first"), task("other")];
  tasks[0].primaryPaths = ["whitelist.ts", "disclaimer.ts"];
  const dirtyFiles = tasks.flatMap(t => t.primaryPaths.map(file));
  const calls: string[][] = [];
  const done: string[] = [];
  const verdict = (path: string) => JSON.stringify({ type: "file_reviewed", path, risk: "none", summary: path });
  const store = await openMrStore({ env });
  const mock = spyOn(agent, "runAgent").mockImplementation(async (_, request) => {
    const paths = JSON.parse(request.prompt).files.map((file: { path: string }) => file.path);
    calls.push(paths);
    if (calls.length === 1) {
      request.onTextDelta?.(verdict(paths[0]) + "\n");
      request.onTextBlockEnd?.();
      throw new Error("interruption between whitelist.ts and disclaimer.ts");
    }
    return paths.map(verdict).join("\n");
  });
  try {
    const results = await runHolisticEngineClusters({
      engine: {
        id: "provider:ds", providerId: "ds", name: "DeepSeek", kind: "api-key",
        protocol: "openai-compatible", preset: "deepseek", baseUrl: "https://api.deepseek.com/v1",
        model: "deepseek-chat", candidateModels: ["deepseek-chat"], available: true, enabled: true,
      },
      mrMeta: { canonicalUrl: mrIncrementalUrl, baseSha: "base", headSha: "head", files: dirtyFiles.map(item => item.file) },
      dirtyFiles, stageDir: home, config, plan: { inputHash: "x", tasks },
      secrets: { engineApiKeys: { "provider:ds": "test" }, hostCookies: {}, hostTokens: {} },
      timeoutMs: 3000, idleTimeoutMs: 3000, totalTimeoutMs: 3000,
      env, store, emit(event) { if (event.type === "engine_file_done") done.push(event.path); },
    });
    expect(calls).toEqual([["whitelist.ts", "disclaimer.ts"], ["other"], ["disclaimer.ts"], ["blocked"]]);
    expect(done).toEqual(["whitelist.ts", "other", "disclaimer.ts", "blocked"]);
    expect(results).toHaveLength(4);
    expect(store.listEngineReviews({ canonicalUrl: mrIncrementalUrl })).toHaveLength(4);
  } finally {
    mock.mockRestore();
    store.close();
  }
});
