import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { exportTrace, listTraces } from "../src/lib/trace-export.js";
import { startTrace, traceDir, type TraceEvent } from "../src/lib/trace/index.js";

const ID = "12345678-1234-4abc-8abc-123456789abc";
const OTHER_ID = "11111111-1234-4abc-8abc-123456789abc";
let home: string;
let env: NodeJS.ProcessEnv;
let dir: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-trace-export-"));
  env = { ...process.env, HOME: home, USERPROFILE: home };
  dir = traceDir(env);
  fs.mkdirSync(dir, { recursive: true });
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

function writeTrace(id: string, records: Array<{ type: string; data: Record<string, unknown> }>, start = 1000): string {
  const events: TraceEvent[] = records.map((record, seq) => ({ id, seq, time: start + 10 * seq, ...record }));
  const raw = events.map(event => JSON.stringify(event)).join("\n") + "\n";
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), raw);
  return raw;
}

const records = [
  { type: "run.start", data: { runtime: "claude", model: "example", stage: "review", prompt: "private prompt", system: "system text" } },
  { type: "tool.start", data: { id: "tool-1", name: "read", input: { path: "example.ts" } } },
  { type: "tool.start", data: { id: "tool-2", name: "search" } },
  { type: "tool.end", data: { id: "tool-1", name: "read", result: "tool contents" } },
  { type: "tool.end", data: { id: "tool-2", name: "search" } },
  { type: "run.end", data: { status: "completed", result: "private output" } },
];

describe("Agent trace export", () => {
  test("lists metadata only, newest first and includes active runs", () => {
    writeTrace(ID, records);
    writeTrace(OTHER_ID, records.slice(0, 1), 2000);
    const traces = listTraces(env);
    expect(traces).toEqual([
      { id: OTHER_ID, runtime: "claude", model: "example", stage: "review", status: "running", startedAt: 2000 },
      { id: ID, runtime: "claude", model: "example", stage: "review", status: "completed", startedAt: 1000, endedAt: 1050 },
    ]);
    expect(JSON.stringify(traces)).not.toContain("private");
  });

  test("JSONL preserves events exactly, Perfetto represents concurrent tools separately", () => {
    const raw = writeTrace(ID, records);
    expect(exportTrace(ID, "jsonl", env)).toBe(raw);
    const perfetto = JSON.parse(exportTrace(ID, "perfetto", env));
    const spans = perfetto.traceEvents.filter(event => event.ph === "X");
    expect(spans).toHaveLength(3);
    expect(spans[0]).toMatchObject({ name: "example", ts: 1000000, dur: 50000 });
    expect(spans[1]).toMatchObject({ name: "read", dur: 20000, args: { end: { result: "tool contents" } } });
    expect(spans[1].tid).not.toBe(spans[2].tid);
    expect(perfetto.traceEvents.filter(event => event.ph === "i")).toHaveLength(records.length);
  });

  test("rejects traversal and trace symlinks", () => {
    const outside = path.join(home, "outside.jsonl");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(dir, `${ID}.jsonl`));
    expect(listTraces(env)).toEqual([]);
    expect(() => exportTrace("../outside", "jsonl", env)).toThrow("Invalid trace ID");
    expect(() => exportTrace(ID, "jsonl", env)).toThrow();
    fs.unlinkSync(path.join(dir, `${ID}.jsonl`));
    fs.linkSync(outside, path.join(dir, `${ID}.jsonl`));
    expect(() => exportTrace(ID, "jsonl", env)).toThrow("Invalid trace file");
    expect(listTraces(env)).toEqual([]);
  });

  test("refuses a symlinked trace directory", () => {
    fs.rmdirSync(dir);
    const outside = path.join(home, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, dir);
    expect(() => listTraces(env)).toThrow("Invalid trace directory");
    expect(() => exportTrace(ID, "jsonl", env)).toThrow("Invalid trace directory");
  });

  test("records MCP durations and reuses completed tool tracks", () => {
    writeTrace(ID, [records[0],
      { type: "mcp.start", data: { id: "1", name: "read" } },
      { type: "mcp.end", data: { id: "1" } },
      { type: "mcp.start", data: { id: "2", name: "read" } },
      { type: "mcp.end", data: { id: "2" } },
      records[5],
    ]);
    const spans = JSON.parse(exportTrace(ID, "perfetto", env)).traceEvents.filter(event => event.cat === "mcp");
    expect(spans).toHaveLength(2);
    expect(spans[0].tid).toBe(spans[1].tid);
    expect(spans[0].dur).toBe(10000);
  });

  test("lists running traces while the last event is written", () => {
    writeTrace(ID, records.slice(0, 1));
    fs.appendFileSync(path.join(dir, `${ID}.jsonl`), '{"id":');
    expect(listTraces(env)[0].status).toBe("running");
    expect(JSON.parse(exportTrace(ID, "perfetto", env)).traceEvents.filter(event => event.ph === "i")).toHaveLength(1);
  });

  test("CLI lists and exports traces to stdout", async () => {
    const raw = writeTrace(ID, records);
    let out = "";
    let err = "";
    const options = { env, stdout: { write: (text: string) => out += text }, stderr: { write: (text: string) => err += text } };
    expect(await run(["trace", "list", "--json"], options)).toBe(0);
    expect(JSON.parse(out)[0].id).toBe(ID);
    out = "";
    expect(await run(["trace", "export", ID], options)).toBe(0);
    expect(out).toBe(raw);
    const output = path.join(home, "trace.jsonl");
    expect(await run(["trace", "export", ID, "--output", output], options)).toBe(0);
    expect(fs.readFileSync(output, "utf8")).toBe(raw);
    expect(fs.statSync(output).mode & 0o777).toBe(0o600);
    expect(await run(["trace", "export", ID, "--output", output], options)).toBe(1);
    expect(await run(["trace", "export", ID, "--format", "invalid"], options)).toBe(1);
    expect(err).toContain("--format must be jsonl or perfetto");
  });
});

test("legacy MR summaries use structured labels and SDK IDs without exposing prompt content", () => {
  writeTrace(ID, [
    { type: "run.start", data: {
      stage: "review", engineId: "provider:team", runtime: "codex", model: "opaque",
      prompt: JSON.stringify({
        canonicalUrl: "https://example.org/private/repo/-/merge_requests/42?private=secret",
        title: "private MR", reviewTask: { id: "task-private", reason: "private reasons" },
        files: [{ path: "private/测试.ts", annotatedDiff: "private diff" }, { path: "private/file2" }],
      }),
    } },
    { type: "thread.start", data: { id: "sdk-thread" } },
    { type: "run.end", data: { status: "success" } },
  ]);
  writeTrace(OTHER_ID, [{ type: "run.start", data: {
    stage: "planner", runtime: "workflow", engineId: "team", totalFiles: 9,
  } }]);
  const traces = listTraces(env);
  expect(traces.find(t => t.id === ID)).toMatchObject({ provider: "team", title: "repo!42 · 测试.ts +1", sessionId: "sdk-thread" });
  expect(traces.find(t => t.id === OTHER_ID)).toMatchObject({ provider: "team", totalFiles: 9 });
  expect(JSON.stringify(traces)).not.toContain("private");
});

test("SDK ID arrives after cached start and survives completion without rescanning a large prompt", () => {
  const trace = startTrace({
    stage: "synthesis", runtime: "claude", engineId: "provider:other", provider: "team",
    reviewScope: { path: "dir/a.ts", batch: 2, batches: 3 }, reviewRef: "repo#42",
    prompt: "private".repeat(15000),
  }, { ...env, BATON_TRACE: "1" });
  const cache = new Map();
  const [start] = listTraces(env, cache);
  expect(start).toMatchObject({ provider: "team", title: "repo#42 · a.ts · 2/3" });
  expect(start.sessionId).toBeUndefined();
  trace.event("thread.start", { id: "session-1" });
  expect(listTraces(env, cache)[0]).toEqual({ ...start, sessionId: "session-1" });
  trace.finish("success");
  expect(listTraces(env, cache)[0]).toMatchObject({ status: "success", sessionId: "session-1", title: start.title });
  expect(listTraces(env)).toEqual(listTraces(env, cache));
});

test("unrecognized data does not turn model names, free text or arbitrary JSON into list metadata", () => {
  writeTrace(ID, [{ type: "run.start", data: {
    stage: "review", model: "openai/opaque", prompt: '{"title":"private","path":"private"}',
  } }]);
  const [trace] = listTraces(env);
  expect(trace.provider).toBeUndefined();
  expect(trace.title).toBeUndefined();
  expect(trace.sessionId).toBeUndefined();
});

test("completed prefilter traces keep both the generated name and searchable file scope", () => {
  const trace = startTrace({
    stage: "prefilter", runtime: "model", reviewScope: { path: "src/Retry.kt", count: 3 },
  }, { ...env, BATON_TRACE: "1" });
  const cache = new Map();
  expect(listTraces(env, cache)[0].title).toBe("Retry.kt +2");
  trace.finish("success", { taskTitle: "调整播放器重连策略" });
  expect(listTraces(env, cache)[0].title).toBe("调整播放器重连策略 · Retry.kt +2");
  expect(listTraces(env)).toEqual(listTraces(env, cache));
});
