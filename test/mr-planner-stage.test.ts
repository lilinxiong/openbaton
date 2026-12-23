import { exportTrace } from "../src/lib/trace-export.js";
import { expect, it } from "bun:test";
import { normalizeConfig } from "../src/lib/config.js";
import { runPlannerStage } from "../src/lib/mr/reviewer/planner-stage.js";
import type { ReviewMrOptions, ReviewStreamEvent } from "../src/lib/mr/reviewer/types.js";
import { makeTempDir, mrIncrementalUrl, registerMrReviewerTestCleanup } from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

const stdout = JSON.stringify({ tasks: [{
  id: "a", title: "a", reason: "a", priority: 1, primaryPaths: ["a.ts"], contextPaths: [], dependsOn: [],
}] });
const result = { stdout, stderr: "", exitCode: 0 };

function stage(cliRunnerOverride: ReviewMrOptions["cliRunnerOverride"], signal?: AbortSignal) {
  const env = { HOME: makeTempDir(), PATH: "/usr/bin:/bin" };
  const config = normalizeConfig({ mr: {
    enabled: true,
    engines: [{ id: "fixture", name: "Fixture", enabled: true, kind: "local-cli",
      cliPreset: "custom", command: "/usr/bin/true", model: "fixture-model" }],
    funnel: { planner_enabled: true, planner_provider_id: "fixture", planner_model: "fixture-model" },
  } });
  const file = { path: "a.ts", oldPath: "a.ts", status: "M" as const, patch: "patch", plus: 1, minus: 1 };
  const events: ReviewStreamEvent[] = [];
  const stream = runPlannerStage({
    options: { canonicalUrl: mrIncrementalUrl, baseSha: "base", headSha: "head", files: [file],
      config, env, secrets: { env }, cliRunnerOverride, signal },
    funnelConfig: config.mr!.funnel!,
    reviewables: [{ file, fingerprint: "a", isLfs: false, annotatedPatch: "patch", patchBytes: 5 }],
    emitEvent: async event => { events.push(event); },
  });
  return { stream, events, env };
}

it("flushes throttled planner output while the engine is still open and validates once", async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { stream, events } = stage(async request => {
    expect(request.disableTimeouts).toBe(true);
    request.onStdoutChunk?.(stdout.slice(0, 1));
    request.onStdoutChunk?.(stdout.slice(1, 5));
    request.onStdoutChunk?.(stdout.slice(5));
    await gate;
    return result;
  });
  const yielded: ReviewStreamEvent[] = [];
  for await (const event of stream) {
    yielded.push(event);
    if (event.type === "planner_activity" && event.outputChars === stdout.length) release();
  }
  expect(yielded).toEqual(events);
  expect(events.map(event => event.type === "planner_activity" ? [event.phase, event.outputChars] : event.type))
    .toEqual(["planner_start", ["waiting", 0], ["generating", 1], ["generating", stdout.length],
      ["validating", stdout.length], "planner_done"]);
});

it("counts a JSON response when the CLI returns only stdout", async () => {
  const { stream, events } = stage(async () => result);
  for await (const _ of stream) {}
  expect(events.filter(event => event.type === "planner_activity").map(event => event.outputChars))
    .toEqual([0, stdout.length, stdout.length]);
  expect(events.filter(event => event.type === "planner_activity").every(event => event.outputTokensPerSecond === null)).toBe(true);
});

it("cancels a pending planner without emitting queued activity or completion", async () => {
  const controller = new AbortController();
  const { stream, events } = stage(async request => {
    request.onStdoutChunk?.("a");
    request.onStdoutChunk?.("b");
    await new Promise<void>(resolve => request.signal!.addEventListener("abort", () => resolve(), { once: true }));
    return result;
  }, controller.signal);
  await stream.next();
  await stream.next();
  await stream.next();
  controller.abort();
  await expect(stream.next()).rejects.toMatchObject({ name: "AbortError" });
  expect(events.map(event => event.type)).toEqual(["planner_start", "planner_activity", "planner_activity"]);
});


it("estimates decode throughput from spaced output chunks, excluding the initial wait", async () => {
  const { stream, events } = stage(async request => {
    await Bun.sleep(300);
    request.onStdoutChunk?.(stdout.slice(0, 5));
    await Bun.sleep(150);
    request.onStdoutChunk?.(stdout.slice(5));
    return result;
  });
  for await (const _ of stream) {}
  const activities = events.filter(event => event.type === "planner_activity");
  expect(activities[0].outputTokensPerSecond).toBeNull();
  expect(activities[1].outputTokensPerSecond).toBeNull();
  const final = activities.at(-1)!;
  expect(final.outputSpeedEstimated).toBe(true);
  expect(final.outputTokensPerSecond!).toBeGreaterThan(100);
  expect(final.outputTokensPerSecond!).toBeLessThan(300);
});

it("links planner progress to a trace that distinguishes a model response from a rejected plan", async () => {
  const { stream, events, env } = stage(async () => ({
    ...result, stdout: stdout.replace('"dependsOn":[]', '"dependsOn":null'),
  }));
  await expect(async () => { for await (const _ of stream) {} }).toThrow("dependsOn");
  const start = events.find(event => event.type === "planner_start")!;
  const failure = events.find(event => event.type === "planner_error")!;
  expect(failure.traceId).toBe(start.traceId);
  const trace = exportTrace(start.traceId!, "jsonl", env).trim().split("\n").map(line => JSON.parse(line));
  expect(trace.find(e => e.type === "plan.response").data.taskCount).toBe(1);
  expect(trace.find(e => e.type === "plan.invalid").data).toMatchObject({ failed: true, taskIndex: 1, field: "dependsOn" });
  expect(trace.some(e => e.type === "plan.ready")).toBeFalse();
  expect(trace.at(-1).data).toMatchObject({ status: "error", phase: "validating" });
});

it("automatically repairs omitted dependencies in the production planner stage", async () => {
  const { stream, events, env } = stage(async () => ({
    ...result, stdout: stdout.replace(',"dependsOn":[]', ''),
  }));
  for await (const _ of stream) {}
  const done = events.find(event => event.type === "planner_done")!;
  expect(done.plan.tasks[0].dependsOn).toEqual([]);
  const trace = exportTrace(done.traceId!, "jsonl", env).trim().split("\n").map(line => JSON.parse(line));
  expect(trace.find(e => e.type === "plan.repair").data).toMatchObject({ kind: "missing-dependencies", taskIndex: 1 });
  expect(trace.at(-2).type).toBe("plan.ready");
  expect(trace.at(-1).data.status).toBe("success");
});
