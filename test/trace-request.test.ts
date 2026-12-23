import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { invokeReviewEngine, resolveAvailableEngines } from "../src/lib/mr/engines.js";
import type { TokenSpeedSample } from "../src/lib/mr/token-speed.js";
import { startTrace, traceDir, type TraceEvent } from "../src/lib/trace/index.js";
import { fixtureAdapterEnv } from "./home.js";
import { makeTwoEngineConfig, mrIncrementalUrl as canonicalUrl } from "./helpers/batch-a-mr-reviewer.js";

let env: NodeJS.ProcessEnv;
beforeEach(() => {
  env = fixtureAdapterEnv({ HOME: fs.mkdtempSync(path.join(os.tmpdir(), "baton-request-")), BATON_TRACE: "1" });
});
afterEach(() => fs.rmSync(env.HOME!, { recursive: true, force: true }));

function setup() {
  const config = makeTwoEngineConfig();
  config.providers!.ds.agent_runtime = "claude";
  const secrets = { engineApiKeys: { "provider:ds": "private-key" }, hostTokens: {}, hostCookies: {} };
  const engine = resolveAvailableEngines(config, secrets).find(e => e.id === "provider:ds")!;
  const samples: TokenSpeedSample[] = [];
  return {
    config, secrets, engine, canonicalUrl, env, systemPrompt: "review private-key", userPrompt: "review",
    jsonSchema: {}, samples, onTokenSpeed: (sample: TokenSpeedSample) => samples.push(sample),
  };
}

function read(id: string): TraceEvent[] {
  return fs.readFileSync(path.join(traceDir(env), id + ".jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line));
}

function stream(texts: string[]) {
  const data = texts.map(content => "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n").join("");
  return new Response(data + "data: [DONE]\n\n", { headers: { "Content-Type": "text/event-stream" } });
}

test("concurrent plain L1 calls bind independent readable traces before the first token", async () => {
  const ids = await Promise.all(["a.ts", "b.ts"].map(async userPrompt => {
    const options = setup();
    let initial: TraceEvent[] = [];
    await invokeReviewEngine({
      ...options, reviewStage: "prefilter", plainModelOnly: true, userPrompt, reviewScope: { path: userPrompt },
      fetchOverride: async () => {
        initial = read(options.samples[0].traceId!);
        await Bun.sleep(10);
        return stream(['{"task', 'Title":"预筛' + userPrompt + '","path":"' + userPrompt + '","value":"priv', 'ate-key"}']);
      },
    });
    const { callId, traceId } = options.samples[0];
    expect(initial[0].data).toMatchObject({ runtime: "model", stage: "prefilter", callId, prompt: userPrompt, provider: "ds", reviewRef: "hello#707", reviewScope: { path: userPrompt } });
    expect(initial.some(e => e.type === "run.end")).toBeFalse();
    expect(options.samples.every(s => s.traceId === traceId && s.callId === callId)).toBeTrue();
    expect(options.samples.at(-1)?.done).toBeTrue();
    const taskTitle = "预筛" + userPrompt;
    expect(options.samples.filter(s => s.taskTitle).every(s => s.taskTitle === taskTitle)).toBeTrue();
    expect(options.samples.at(-1)).toMatchObject({ taskTitle, reviewScope: { path: userPrompt } });
    const events = read(traceId!);
    expect(events.at(-1)?.data.taskTitle).toBe(taskTitle);
    expect(events.at(-1)?.data.status).toBe("success");
    expect(events.some(e => e.type === "text.delta")).toBeTrue();
    expect(JSON.stringify(events)).not.toContain("private-key");
    expect(events.filter(e => e.type === "text.delta").map(e => e.data.text).join("")).toContain("[REDACTED]");
    return traceId;
  }));
  expect(new Set(ids).size).toBe(2);
  expect(fs.readdirSync(traceDir(env))).toHaveLength(2);
});

test("SDK requests reuse their runtime trace and preserve the existing callback", async () => {
  const options = setup();
  let linked: string | undefined;
  await invokeReviewEngine({
    ...options, reviewStage: "review", onSdkTrace: id => { linked = id; },
    agentRunnerOverride: async request => {
      const trace = startTrace({ runtime: "claude" }, env);
      request.onTraceStart!(trace);
      trace.finish("success");
      return "{}";
    },
  });
  expect(linked).toBeTruthy();
  expect(options.samples[0].traceId).toBe(linked);
  expect(options.samples.at(-1)?.traceId).toBe(linked);
  expect(fs.readdirSync(traceDir(env))).toEqual([linked + ".jsonl"]);
});

test("disabled recording does not advertise a trace", async () => {
  env.BATON_TRACE = "0";
  const options = setup();
  await invokeReviewEngine({ ...options, plainModelOnly: true, fetchOverride: async () => stream(["{}"]) });
  expect(options.samples.at(-1)?.done).toBeTrue();
  expect(options.samples.every(sample => !sample.traceId)).toBeTrue();
  expect(fs.existsSync(traceDir(env))).toBeFalse();
});

test("failure closes the trace and inline reasoning split across chunks stays hidden", async () => {
  const options = setup();
  await expect(invokeReviewEngine({
    ...options, plainModelOnly: true, reviewStage: "review",
    fetchOverride: async () => stream(["<thi", "nking", ">do not expose", " this</thin", "king>invalid"]),
  })).rejects.toThrow();
  const events = read(options.samples.at(-1)!.traceId!);
  expect(events.at(-1)?.data.status).toBe("error");
  expect(events.filter(e => e.type === "text.delta").map(e => e.data.text).join("")).toBe("[REDACTED]invalid");
  expect(JSON.stringify(events)).not.toContain("do not expose");
});

test("prefilter exposes the first visible title before the files arrive, even without tracing", async () => {
  env.BATON_TRACE = "0";
  const options = setup();
  const seen: (string | undefined)[] = [];
  await invokeReviewEngine({
    ...options, reviewStage: "prefilter", plainModelOnly: true,
    onTextChunk: () => seen.push(options.samples.at(-1)?.taskTitle),
    fetchOverride: async () => stream(["<thi", "nk>hidden</think>", '{"taskTitle":"重', '试调度"', ',"files":[]}']),
  });
  expect(seen).toEqual([undefined, undefined, undefined, "重试调度", "重试调度"]);
  expect(options.samples.at(-1)?.taskTitle).toBe("重试调度");
});

test("prefilter falls back to the completed object and ignores hidden or nested titles", async () => {
  for (const [text, expected] of [
    ['{"files":[],"taskTitle":"批次调度"}', "批次调度"],
    ['{"files":[{"taskTitle":"文件标题"}]}', undefined],
    ['<think>{"taskTitle":"隐藏推理","files":[]}</think>', undefined],
    ['{"taskTitle":123,"files":[]}', undefined],
  ] as const) {
    const options = setup();
    await invokeReviewEngine({
      ...options, reviewStage: "prefilter", plainModelOnly: true,
      fetchOverride: async () => stream([text]),
    });
    expect(options.samples.at(-1)?.taskTitle).toBe(expected);
    expect(read(options.samples[0].traceId!).at(-1)?.data.taskTitle).toBe(expected);
  }
});

test("transient retry clears both the displayed title and prefix reader", async () => {
  const options = setup();
  let attempts = 0;
  const seen: (string | undefined)[] = [];
  await invokeReviewEngine({
    ...options, reviewStage: "prefilter", plainModelOnly: true,
    onAttemptStart: () => { attempts++; seen.push(options.samples.at(-1)?.taskTitle); },
    onTextChunk: () => {
      seen.push(options.samples.at(-1)?.taskTitle);
      if (attempts === 1) throw new Error("ECONNRESET");
    },
    fetchOverride: async () => stream([attempts === 1 ? '{"taskTitle":"旧任务"' : '{"taskTitle":"新任务"', ',"files":[]}']),
  });
  expect(seen).toEqual([undefined, "旧任务", undefined, "新任务", "新任务"]);
  expect(read(options.samples[0].traceId!).at(-1)?.data.taskTitle).toBe("新任务");
});
