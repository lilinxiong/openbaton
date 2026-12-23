import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startTrace, traceDir, type TraceEvent } from "../src/lib/trace/index.js";
import { fixtureAdapterEnv } from "./home.js";

let env: NodeJS.ProcessEnv;
let home: string;
let dir: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-trace-"));
  env = fixtureAdapterEnv({ HOME: home, BATON_TRACE: "1", PRIVATE_VAR: "never-saved" });
  dir = traceDir(env);
});
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function read(id: string): TraceEvent[] {
  return fs.readFileSync(path.join(dir, id + ".jsonl"), "utf8").trimEnd().split("\n").map(line => JSON.parse(line));
}

test("trace events are immediately readable, private and terminated once", () => {
  const start = Date.now();
  const recorder = startTrace({ model: "sample" }, env);
  expect(dir).toBe(path.join(home, ".baton", "traces"));
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(dir, recorder.id + ".jsonl")).mode & 0o777).toBe(0o600);
  recorder.event("text.delta", { text: "test\ntext" });
  expect(read(recorder.id).length).toBe(2);
  recorder.finish("timeout", { text: "x".repeat(8000) });
  recorder.finish("success");
  recorder.event("late", {});
  const events = read(recorder.id);
  expect(events.map(event => event.type)).toEqual(["run.start", "text.delta", "run.end"]);
  expect(events.map(event => event.seq)).toEqual([1, 2, 3]);
  expect(events.every(event => event.id === recorder.id && event.time >= start)).toBeTrue();
  expect(events.at(-1)?.data.status).toBe("timeout");
  expect(events.at(-1)?.data.text).toHaveLength(8000);
});

test("redacts credentials and private model content, retaining token counts", () => {
  const meta = { apiKey: "private-1", prompt: "https://me:private-2@example.org?token=private-3" };
  const trace = startTrace(meta, env, ["private-4"]);
  trace.event("tool.end", {
    items: [{ type: "thinking", text: "private-5" }, { thought: true, text: "private-6" }],
    env, reasoning_content: "private-7", headers: { Authorization: "private-8" },
    error: 'Bearer private-9 and private-4 {"api_key":"private-10"} <think>private-11</think> visible',
    serialized: JSON.stringify({ type: "reasoning", text: "private-12" }),
    input_tokens: 99, reasoningTokens: 27, thoughtsTokenCount: 14,
  });
  trace.finish("error", { error: "private-4" });
  const events = read(trace.id);
  expect(JSON.stringify(events)).not.toMatch(/private-|never-saved/);
  expect(events[1].data).toMatchObject({ input_tokens: 99, reasoningTokens: 27, thoughtsTokenCount: 14 });
  expect(events[1].data.error).toContain("visible");
  expect(meta.apiKey).toBe("private-1");
});

test("disabled or unavailable storage never prevents execution", () => {
  expect(startTrace({}, { ...env, BATON_TRACE: "0" }).id).toBe("");
  expect(fs.existsSync(dir)).toBeFalse();
  fs.mkdirSync(path.dirname(dir));
  fs.symlinkSync(home, dir);
  const trace = startTrace({}, env);
  expect(trace.id).toBe("");
  trace.event("test", {});
  trace.finish("cancelled");
  expect(fs.readdirSync(home)).toEqual([".baton"]);
});

test("retention removes old completed and abandoned files, preserving active runs", () => {
  const live = startTrace({}, env);
  const completed = startTrace({}, env);
  completed.finish("success", { text: "x".repeat(8192) });
  const done = path.join(dir, completed.id + ".jsonl");
  fs.utimesSync(done, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  const abandoned = path.join(dir, randomUUID() + ".jsonl");
  fs.writeFileSync(abandoned, "{");
  fs.utimesSync(abandoned, new Date(0), new Date(0));
  for (let i = 0; i < 98; i++) fs.writeFileSync(path.join(dir, randomUUID() + ".jsonl"), "");
  startTrace({}, env);
  expect(fs.readdirSync(dir)).toHaveLength(100);
  expect(fs.existsSync(done)).toBeFalse();
  expect(fs.existsSync(abandoned)).toBeFalse();
  live.finish("cancelled");
  expect(read(live.id).at(-1)?.data.status).toBe("cancelled");
});

test("known credentials split across successive deltas stay private", () => {
  const trace = startTrace({}, env, ["example-secret"]);
  for (const text of ["before ex", "ampl", "e-", "secret after"]) trace.event("text.delta", { text });
  trace.finish("success");
  const result = read(trace.id).filter(item => item.type === "text.delta").map(item => item.data.text).join("");
  expect(result).toBe("before [REDACTED] after");
});
