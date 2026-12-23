import { expect, test } from "bun:test";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAgent } from "../src/lib/agent/index.js";
import { createCodexRunner } from "../src/lib/agent/codex.js";
import { createClaudeRunner } from "../src/lib/agent/claude.js";
import type { AgentRequest } from "../src/lib/agent/types.js";
import { startTrace, traceDir } from "../src/lib/trace/index.js";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";

function request(signal = new AbortController().signal): AgentRequest {
  return { model: "fixture-model", apiKey: "fake-api-key", baseUrl: "https://example.invalid",
    system: "Fixture system", prompt: "Fixture prompt", signal,
    mcp: { token: "fake-mcp-key", url: "http://localhost:1/mcp", tools: ["lookup"] } };
}

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "baton-trace-agent-"));
  const env = { HOME: home, USERPROFILE: home };
  async function events() {
    const files = await readdir(traceDir(env));
    expect(files).toHaveLength(1);
    return (await readFile(join(traceDir(env), files[0]), "utf8")).trim().split("\n").map(line => JSON.parse(line));
  }
  return { env, events, [Symbol.asyncDispose]: () => rm(home, { recursive: true, force: true }) };
}

test("runAgent traces validation failure and timeout before any SDK call", async () => {
  await using invalid = await fixture();
  const req = request();
  await expect(runAgent("codex", { ...req, model: "", traceEnv: invalid.env })).rejects.toThrow("explicit model");
  const events = await invalid.events();
  expect(events[0]).toMatchObject({ type: "run.start", data: { runtime: "codex", prompt: req.prompt } });
  expect(events.at(-1)).toMatchObject({ type: "run.end", data: { status: "error" } });

  await using timed = await fixture();
  const signal = AbortSignal.abort(new DOMException("deadline", "TimeoutError"));
  await expect(runAgent("claude", { ...request(signal), traceEnv: timed.env })).rejects.toThrow("deadline");
  expect((await timed.events()).at(-1)).toMatchObject({ type: "run.end", data: { status: "timeout" } });
});

test("Codex records public SDK output, tools and usage while omitting reasoning", async () => {
  await using f = await fixture();
  const req = request();
  const trace = startTrace({ runtime: "codex" }, f.env, [req.apiKey, req.mcp!.token]);
  const runner = createCodexRunner(() => ({
    startThread: () => ({ runStreamed: async () => ({ events: (async function* () {
      yield { type: "thread.started", thread_id: "thread" } as const;
      yield { type: "turn.started" } as const;
      yield { type: "item.started", item: { id: "t1", type: "mcp_tool_call", server: "baton_review", tool: "lookup", arguments: { value: "fixture" }, status: "in_progress" } } as const;
      yield { type: "item.completed", item: { id: "t1", type: "mcp_tool_call", server: "baton_review", tool: "lookup", arguments: {}, status: "completed", result: { content: [{ type: "text", text: "tool output" }], structured_content: {} } } } as const;
      yield { type: "item.completed", item: { id: "r1", type: "reasoning", text: "private reasoning" } } as const;
      yield { type: "item.updated", item: { id: "m1", type: "agent_message", text: "hel" } } as const;
      yield { type: "item.completed", item: { id: "m1", type: "agent_message", text: "hello" } } as const;
      yield { type: "turn.completed", usage: { input_tokens: 7, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 1, output_tokens: 2 } } as const;
    })() }) }),
  }));
  expect(await runner({ ...req, trace })).toBe("hello");
  trace.finish("success");
  const events = await f.events();
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "tool.start", data: expect.objectContaining({ name: "lookup" }) }),
    expect.objectContaining({ type: "tool.end", data: expect.objectContaining({ id: "t1", status: "completed" }) }),
    expect.objectContaining({ type: "text.delta", data: expect.objectContaining({ text: "hel" }) }),
    expect.objectContaining({ type: "text.complete", data: expect.objectContaining({ text: "hello" }) }),
    expect.objectContaining({ type: "usage", data: expect.objectContaining({ input_tokens: 7 }) }),
  ]));
  expect(JSON.stringify(events)).not.toContain("private reasoning");
});

test("Claude records completed tool input and tool result without collecting thinking", async () => {
  await using f = await fixture();
  const trace = startTrace({ runtime: "claude" }, f.env);
  const runner = createClaudeRunner(() => ({
    async *[Symbol.asyncIterator]() {
      yield { type: "system", subtype: "api_retry", attempt: 2, retry_delay_ms: 300 } as SDKMessage;
      yield { type: "assistant", message: { content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "tool_use", id: "t1", name: "lookup", input: { value: "fixture" } },
      ] } } as SDKMessage;
      yield { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "tool output" }] } } as SDKMessage;
      yield { type: "result", subtype: "success", is_error: false, result: "hello", usage: { output_tokens: 2 } } as SDKMessage;
    },
    close() {},
  }));
  expect(await runner({ ...request(), trace })).toBe("hello");
  trace.finish("success");
  const events = await f.events();
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: "tool.start", data: expect.objectContaining({ name: "lookup" }) }),
    expect.objectContaining({ type: "tool.end", data: expect.objectContaining({ id: "t1", result: "tool output" }) }),
    expect.objectContaining({ type: "usage", data: expect.objectContaining({ output_tokens: 2 }) }),
    expect.objectContaining({ type: "sdk.retry", data: expect.objectContaining({ attempt: 2, delayMs: 300 }) }),
  ]));
  expect(JSON.stringify(events)).not.toContain("private reasoning");
});

test("Google trace records public text and usage using a local fixture", async () => {
  await using f = await fixture();
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      return Response.json({
        candidates: [{ content: { role: "model", parts: [
          { thought: true, text: "private reasoning" }, { text: "hello" },
        ] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 },
      });
    },
  });
  try {
    const req = request();
    let started = false;
    expect(await runAgent("google", {
      ...req, baseUrl: server.url.origin + "/v1beta", mcp: undefined, traceEnv: f.env,
      onTraceStart: () => { started = true; },
    })).toBe("hello");
    expect(started).toBe(true);
    const events = await f.events();
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "thread.start" }),
      expect.objectContaining({ type: "text.complete", data: expect.objectContaining({ text: "hello" }) }),
      expect.objectContaining({ type: "usage", data: expect.objectContaining({ promptTokenCount: 5 }) }),
      expect.objectContaining({ type: "run.end", data: expect.objectContaining({ responseChars: 5, status: "success" }) }),
    ]));
    expect(JSON.stringify(events)).not.toContain("private reasoning");
  } finally {
    server.stop(true);
  }
});

test("runAgent records preflight cancellation", async () => {
  await using f = await fixture();
  const reason = new Error("cancelled");
  await expect(runAgent("google", { ...request(AbortSignal.abort(reason)), traceEnv: f.env })).rejects.toThrow("cancelled");
  expect((await f.events()).at(-1)).toMatchObject({ type: "run.end", data: { status: "cancelled" } });
});
