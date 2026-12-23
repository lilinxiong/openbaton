import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { startUiServer, type UiServer } from "../src/commands/ui.js";
import { startTrace, traceDir, type TraceEvent } from "../src/lib/trace/index.js";
import { readTraceHistory, readTraceEvent } from "../src/lib/trace-live.js";
import { fixtureAdapterEnv } from "./home.js";

let home: string;
let env: NodeJS.ProcessEnv;
let server: UiServer;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-trace-live-"));
  env = fixtureAdapterEnv({ HOME: home, USERPROFILE: home, BATON_TRACE: "1" });
  server = await startUiServer({ env, cwd: home, autoShutdown: false, initialTab: "traces" });
});

afterEach(async () => {
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function request(route: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Baton-Token", server.token);
  return fetch(server.origin + route, { ...init, headers });
}

async function stream(route: string) {
  const res = await request(route);
  expect(res.status).toBe(200);
  expect(res.headers.get("Content-Type")).toContain("application/x-ndjson");
  expect(res.headers.get("Cache-Control")).toBe("no-store");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    async next(type: string) {
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline >= 0) {
          const [line, rest] = [buffer.slice(0, newline), buffer.slice(newline + 1)];
          buffer = rest;
          const message = JSON.parse(line);
          if (message.type === type) return message;
          continue;
        }
        const { value, done } = await reader.read();
        if (done) throw new Error(`Trace stream closed before ${type}`);
        buffer += decoder.decode(value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
}

test("live list discovers new traces and terminal state without exposing event data", async () => {
  const client = await stream("/api/traces/live");
  try {
    expect((await client.next("snapshot")).traces).toEqual([]);
    const trace = startTrace({ runtime: "workflow", model: "planner", prompt: "synthetic prompt" }, env);
    expect((await client.next("snapshot")).traces).toEqual([expect.objectContaining({ id: trace.id, status: "running" })]);
    trace.finish("error", { error: "synthetic error" });
    const final = await client.next("snapshot");
    expect(final.traces).toEqual([expect.objectContaining({ id: trace.id, status: "error" })]);
    expect(JSON.stringify(final)).not.toContain("synthetic");
  } finally {
    await client.close();
  }
});

test("following emits complete external appends, resumes by byte cursor and fetches event details on demand", async () => {
  const trace = startTrace({ runtime: "workflow", model: "planner" }, env);
  const file = path.join(traceDir(env), `${trace.id}.jsonl`);
  const endpoint = `/api/traces/${trace.id}`;
  const client = await stream(`${endpoint}/live`);
  let cursor: number;
  try {
    const initial = await client.next("snapshot");
    expect(initial.events.map(event => event.type)).toEqual(["run.start"]);
    cursor = initial.cursor;
    const event: TraceEvent = { id: trace.id, time: Date.now(), seq: 2, type: "plan.sdk", data: { traceId: "child", outputChars: 0, message: "fixture", text: "中文 details" } };
    const buffer = Buffer.from(JSON.stringify(event) + "\n");
    const partialOffset = buffer.indexOf(Buffer.from("中")) + 1;
    fs.appendFileSync(file, buffer.subarray(0, partialOffset));
    await delay(600);
    fs.appendFileSync(file, buffer.subarray(partialOffset));
    const update = await client.next("event");
    expect(update.event.cursor).toBe(cursor);
    expect(update.event.data).toMatchObject({ traceId: "child", outputChars: 0, message: "fixture" });
    expect(update.event.data.text).toBeUndefined();
    expect(update.cursor).toBe(cursor + buffer.byteLength);
    const detail = await request(`${endpoint}/event?cursor=${update.event.cursor}`);
    expect((await detail.json()).event).toEqual(event);
    cursor = update.cursor;
  } finally {
    await client.close();
  }
  // Append in a separate process so no in-process publication can influence delivery.
  const terminal = JSON.stringify({ id: trace.id, seq: 3, time: Date.now(), type: "run.end", data: { status: "success" } }) + "\n";
  const child = Bun.spawn([process.execPath, "-e", "require('node:fs').appendFileSync(process.argv[1], process.argv[2])", file, terminal]);
  expect(await child.exited).toBe(0);
  const reconnected = await stream(`${endpoint}/live?cursor=${cursor}`);
  try {
    expect((await reconnected.next("event")).event).toMatchObject({ seq: 3, type: "run.end" });
    expect(await reconnected.next("end")).toEqual({ type: "end" });
  } finally {
    await reconnected.close();
  }
});

test("history pages are bounded, use byte offsets and leave large payloads for details", async () => {
  const trace = startTrace({ runtime: "workflow", model: "planner" }, env);
  trace.event("response", { text: "x".repeat(3 * 1024 * 1024) });
  for (let i = 0; i < 160; i++) trace.event("usage", { input_tokens: i, total: true });
  trace.finish("success");
  const latest = readTraceHistory(trace.id, undefined, env);
  expect(latest.events).toHaveLength(128);
  expect(latest.events.at(-1)?.type).toBe("run.end");
  expect(latest.truncated).toBe(true);
  const earlier = await request(`/api/traces/${trace.id}/history?before=${latest.events[0].cursor}`);
  expect(earlier.status).toBe(200);
  const page = await earlier.json();
  expect(page.events[0].seq).toBe(2);
  expect(page.events[0].data).toEqual({ truncated: true });
  expect(page.events.at(-1).seq + 1).toBe(latest.events[0].seq);
  expect(readTraceEvent(trace.id, page.events[0].cursor, env)?.data.text).toHaveLength(3 * 1024 * 1024);
  const first = readTraceHistory(trace.id, page.events[0].cursor, env);
  expect(first.events.map(event => event.type)).toEqual(["run.start"]);
  expect(first.truncated).toBe(false);
});

test("live and history endpoints enforce token, same origin, method and cursor validity", async () => {
  const trace = startTrace({ runtime: "workflow", model: "planner" }, env);
  const endpoint = `/api/traces/${trace.id}`;
  for (const route of ["/api/traces/live", `${endpoint}/live`, `${endpoint}/history`, `${endpoint}/event?cursor=0`]) {
    expect((await fetch(server.origin + route)).status).toBe(401);
    expect((await request(route, { headers: { Origin: "https://example.test" } })).status).toBe(403);
    expect((await request(route, { method: "POST" })).status).toBe(405);
  }
  for (const route of [`${endpoint}/live?cursor=1`, `${endpoint}/history?before=1`, `${endpoint}/event?cursor=1`, `${endpoint}/event?cursor=-1`]) {
    expect((await request(route)).status).toBe(400);
  }
  expect((await request("/api/traces/missing/live")).status).toBe(404);
});
