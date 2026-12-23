import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { createCodexRunner } from "../src/lib/agent/codex.js";
import type { AgentRequest } from "../src/lib/agent/types.js";

const request: AgentRequest = {
  model: "opaque-custom-model-2026",
  apiKey: "sample-key",
  baseUrl: "https://example.invalid/v1/responses",
  authMode: "x-api-key",
  system: "Review only",
  prompt: "Review the change",
  signal: new AbortController().signal,
  mcp: { url: "http://127.0.0.1:1111/mcp", token: "mcp-token", tools: ["read_diff"] },
  maxTurns: 10,
};

test("Codex isolates configuration and forwards only the complete final answer", async () => {
  let settings: any;
  let threadSettings: any;
  let streamedPrompt: string | undefined;
  const output: string[] = [];
  let activities = 0;
  const phases: string[] = [];
  const usage: number[][] = [];
  const runner = createCodexRunner((options) => {
    settings = options;
    return {
      startThread(options) {
        threadSettings = options;
        return {
          async runStreamed(prompt) {
            streamedPrompt = String(prompt);
            return { events: (async function* () {
              yield { type: "item.started", item: { id: "think", type: "reasoning", text: "" } } as const;
              yield { type: "item.completed", item: { id: "think", type: "reasoning", text: "private" } } as const;
              yield { type: "item.completed", item: { id: "message-1", type: "agent_message", text: "Planning", phase: "commentary" } } as const;
              yield { type: "item.updated", item: { id: "message-2", type: "agent_message", text: "Fin" } } as const;
              yield { type: "item.updated", item: { id: "message-2", type: "agent_message", text: "Fin" } } as const;
              yield { type: "item.started", item: { id: "tool-1", type: "mcp_tool_call", server: "baton_review", tool: "read_diff", arguments: {}, status: "in_progress" } } as const;
              yield { type: "item.completed", item: { id: "tool-1", type: "mcp_tool_call", server: "baton_review", tool: "read_diff", arguments: {}, status: "completed" } } as const;
              yield { type: "item.completed", item: { id: "message-2", type: "agent_message", text: "Final answer", phase: "final_answer" } } as const;
              yield { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0, output_tokens: 3 } } as const;
            })() };
          },
        };
      },
    };
  });
  expect(await runner({ ...request, onText: (chunk) => output.push(chunk), onActivity: () => activities++, onAgentActivity: phase => phases.push(phase), onOutputUsage: (output, reasoning) => usage.push([output, reasoning ?? 0]) })).toBe("Final answer");
  expect(output).toEqual(["Final answer"]);
  expect(activities).toBe(6);
  expect(phases).toEqual(["reasoning", "generating"]);
  expect(usage).toEqual([[3, 0]]);
  expect(threadSettings.model).toBe(request.model);
  expect(threadSettings.sandboxMode).toBe("read-only");
  expect(settings.config.features.shell_tool).toBe(false);
  expect(settings.config.mcp_servers.baton_review.enabled_tools).toEqual(["read_diff"]);
  expect(settings.config.model_providers.baton_review.base_url).toBe("https://example.invalid/v1");
  expect(settings.config.model_providers.baton_review.env_http_headers["x-api-key"]).toBe("BATON_REVIEW_API_KEY");
  expect(settings.config.developer_instructions).toContain(request.system);
  expect(settings.config.developer_instructions).toContain("baton_review tools directly: read_diff");
  expect(settings.config.developer_instructions).toContain("If a call is unsupported");
  expect(streamedPrompt).toBe(request.prompt);
  expect(settings.env.CODEX_HOME).toBe(settings.env.HOME);
  expect(existsSync(settings.env.CODEX_HOME)).toBe(false);
});

test("Codex fails closed on unsuccessful turn", async () => {
  const runner = createCodexRunner(() => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        yield { type: "turn.failed", error: { message: "provider failure" } } as const;
      })() }),
    }),
  }));
  const output: string[] = [];
  await expect(runner({ ...request, onText: (chunk) => output.push(chunk) })).rejects.toThrow("provider failure");
  expect(output).toEqual([]);
});

test("Codex checks cancellation before starting SDK client", async () => {
  const controller = new AbortController();
  controller.abort();
  let started = false;
  const runner = createCodexRunner(() => { started = true; throw new Error("Unexpected SDK start"); });
  await expect(runner({ ...request, signal: controller.signal })).rejects.toThrow();
  expect(started).toBe(false);
});

test("Codex rejects an unexpected tool action without publishing partial output", async () => {
  const runner = createCodexRunner(() => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        yield { type: "item.started", item: { id: "tool-1", type: "mcp_tool_call", server: "unexpected", tool: "write", arguments: {}, status: "in_progress" } } as const;
      })() }),
    }),
  }));
  const output: string[] = [];
  await expect(runner({ ...request, onText: (chunk) => output.push(chunk) })).rejects.toThrow("prohibited MCP tool");
  expect(output).toEqual([]);
});

test("review accepts more than 24 tool completions while a probe can still set an explicit budget", async () => {
  const runner = createCodexRunner(() => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        for (let i = 0; i < 30; i++) {
          yield { type: "item.completed", item: {
            id: String(i), type: "mcp_tool_call", server: "baton_review", tool: "read_diff",
            arguments: {}, status: "completed",
          } } as const;
        }
        yield { type: "item.completed", item: { id: "last", type: "agent_message", text: "Completed" } } as const;
        yield { type: "turn.completed", usage: {
          input_tokens: 20, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0, output_tokens: 1,
        } } as const;
      })() }),
    }),
  }));
  expect(await runner({ ...request, maxTurns: undefined })).toBe("Completed");
  await expect(runner({ ...request, maxTurns: 4 })).rejects.toThrow("turn limit");
});

// Captured with Codex 0.179 against a tools-only MCP fixture returning -32601 for resources/list.
const discovery = {
  id: "item_2", type: "mcp_tool_call", server: "codex", tool: "list_mcp_resources",
  arguments: {}, error: null, status: "in_progress", result: null,
};
const emptyList = { ...discovery, status: "completed", result: {
  content: [{ type: "text", text: '{"resources":[]}' }], structured_content: null,
} };

function replayDiscovery(items: typeof discovery[], overrides: Partial<AgentRequest> = {}) {
  const runner = createCodexRunner(() => ({
    startThread: () => ({
      runStreamed: async () => ({ events: (async function* () {
        for (const item of items) {
          yield { type: item.status === "in_progress" ? "item.started" : "item.completed", item } as any;
        }
        yield { type: "item.completed", item: { id: "item_3", type: "agent_message", text: "Finished" } } as const;
        yield { type: "turn.completed", usage: {
          input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0, output_tokens: 0,
        } } as const;
      })() }),
    }),
  }));
  return runner({ ...request, ...overrides });
}

test("Codex counts one empty built-in discovery against the tool budget and continues", async () => {
  expect(await replayDiscovery([discovery, emptyList])).toBe("Finished");
  await expect(replayDiscovery([discovery, emptyList], { maxTurns: 1 })).rejects.toThrow("turn limit");
});

test("Codex rejects other discovery calls, incomplete sequences and non-empty results", async () => {
  for (const items of [
    [{ ...discovery, server: "baton_review" }],
    [{ ...discovery, server: "other" }],
    [{ ...discovery, tool: "read_mcp_resource" }],
    [discovery, { ...emptyList, tool: "list_mcp_resource_templates" }],
    [{ ...discovery, arguments: { server: "baton_review" } }],
    [discovery, { ...emptyList, arguments: { cursor: "next" } }],
    [discovery, { ...emptyList, id: "changed" }],
    [discovery, { ...emptyList, result: { ...emptyList.result, content: [{ type: "text", text: '{"resources":[{}]}' }] } }],
    [emptyList],
    [discovery, emptyList, discovery],
  ]) {
    await expect(replayDiscovery(items)).rejects.toThrow("prohibited MCP tool");
  }
  await expect(replayDiscovery([discovery])).rejects.toThrow("did not complete");
  await expect(replayDiscovery([discovery, emptyList], { mcp: undefined })).rejects.toThrow("prohibited MCP tool");
});

test("Codex accepts repeated and interleaved empty discovery calls with independent IDs", async () => {
  const template = { ...discovery, id: "templates", tool: "list_mcp_resource_templates" };
  const templateResult = { ...template, status: "completed", result: {
    content: [{ type: "text", text: '{"resourceTemplates":[]}' }], structured_content: null,
  } };
  expect(await replayDiscovery([
    discovery, template, emptyList, templateResult,
    { ...discovery, id: "next" }, { ...emptyList, id: "next" },
  ])).toBe("Finished");
});

test("Codex traces rejected tool names without the arguments", async () => {
  const events: unknown[] = [];
  const trace = { id: "test", event: (type, data) => events.push([type, data]), finish() {} } satisfies AgentRequest["trace"];
  await expect(replayDiscovery([{ ...discovery, arguments: { cursor: "sensitive" } }], { trace }))
    .rejects.toThrow("prohibited MCP tool");
  expect(events).toEqual([["tool.rejected", { id: "item_2", name: "list_mcp_resources", server: "codex",
    event: "item.started", status: "in_progress", pending: false, hasResult: false }]]);
});

function replayAttempts(items: Record<string, unknown>[], overrides: Partial<AgentRequest> = {},
  observeSignal?: (signal: AbortSignal) => void) {
  const runner = createCodexRunner(() => ({
    startThread: () => ({
      async runStreamed(_, options) {
        observeSignal?.(options!.signal!);
        return { events: (async function* () {
          for (const item of items) yield item as any;
          yield { type: "item.completed", item: { id: "answer", type: "agent_message", text: "Corrected" } } as const;
          yield { type: "turn.completed", usage: {
            input_tokens: 0, cached_input_tokens: 0, cache_write_input_tokens: 0, reasoning_output_tokens: 0, output_tokens: 0,
          } } as const;
        })() };
      },
    }),
  }));
  return runner({ ...request, ...overrides });
}

const unsupportedAttempts = [
  "read", "read_file", "read_diff", "mcp__baton_review::read_diff", "mcp__baton_review::file_reviewed",
  "mcp__other::x", "made_up",
].map((tool, index) => ({
  type: "item.completed", item: { id: "item_" + index, type: "tool_call", tool },
}));

test("Codex lets the model correct unsupported attempts regardless of name and emits only text", async () => {
  const deltas: string[] = [];
  const traces: string[] = [];
  const rejected: unknown[] = [];
  expect(await replayAttempts(unsupportedAttempts, {
    onTextDelta: text => deltas.push(text),
    trace: { id: "test", event(type, data) {
      traces.push(type);
      if (type === "tool.rejected") rejected.push(data);
    }, finish() {} },
  })).toBe("Corrected");
  expect(deltas).toEqual(["Corrected"]);
  expect(rejected[0]).toEqual({ id: "item_0", name: "read", availableTools: ["read_diff"] });
  expect(traces.filter(type => type.startsWith("tool."))).toEqual(unsupportedAttempts.map(() => "tool.rejected"));
  await expect(replayAttempts(unsupportedAttempts, { maxTurns: 2 })).rejects.toThrow("turn limit");
  expect(await replayAttempts(unsupportedAttempts, { mcp: undefined })).toBe("Corrected");
});

test("Codex rejects ambiguous attempts and still blocks actual prohibited operations", async () => {
  const action = unsupportedAttempts[0];
  for (const attempt of [
    { ...action, type: "item.started" },
    { ...action, type: "item.updated" },
    { ...action, item: { ...action.item, tool: "" } },
    { ...action, item: { ...action.item, arguments: {} } },
    { ...action, item: { ...action.item, result: "done" } },
    { ...action, item: { ...discovery, server: "baton_review", tool: "read_file" } },
    { ...action, item: { ...discovery, server: "other", tool: "read_diff" } },
    ...["command_execution", "file_change", "web_search", "collab_tool_call"].map(type => ({
      ...action, item: { ...action.item, type },
    })),
  ]) await expect(replayAttempts([attempt])).rejects.toThrow("prohibited");
  await expect(replayAttempts([action, action])).rejects.toThrow("prohibited");
});

test("Codex forwards cancellation during streaming only, even after an early exit", async () => {
  for (const early of [true, false]) {
    const parent = new AbortController();
    let child: AbortSignal;
    const result = replayAttempts(early ? [{ type: "turn.failed", error: { message: "failure" } }] : [],
      { signal: parent.signal }, signal => { child = signal; });
    if (early) await expect(result).rejects.toThrow("failure");
    else expect(await result).toBe("Corrected");
    parent.abort();
    expect(child!.aborted).toBe(false);
  }
  const active = new AbortController();
  let running: AbortSignal;
  await expect(replayAttempts([], { signal: active.signal }, signal => {
    running = signal;
    active.abort(new Error("cancel active"));
  })).rejects.toThrow("cancel active");
  expect(running!.reason).toBe(active.signal.reason);
});

test("Codex recovers only paired method-not-found failures from an active local review server", async () => {
  const { startReviewMcp } = await import("../src/lib/agent/mcp.js");
  const server = await startReviewMcp({
    repoDir: "unused-fixture", headSha: "1".repeat(40), baseSha: "2".repeat(40), signal: request.signal,
  });
  const mcp = { url: server.url, token: server.token, tools: server.tools };
  const start = { ...discovery, server: "baton_review", tool: "read_mcp_resource",
    arguments: { server: "baton_review", uri: "file:///private-fixture" } };
  const failure = { ...start, status: "failed", error: {
    message: "resources/read failed: resources/read failed for `baton_review` (file:///private-fixture): Mcp error: -32601: Method not found",
  } };
  const events: unknown[] = [];
  const trace = { id: "test", event: (type, data) => events.push([type, data]), finish() {} } satisfies AgentRequest["trace"];
  try {
    expect(await replayDiscovery([start, failure], { mcp, trace })).toBe("Finished");
    expect(JSON.stringify(events)).not.toContain("private-fixture");
    expect(JSON.stringify(events)).toContain("tool.rejected");
    expect(await replayDiscovery([{ ...start, tool: "another" }, { ...failure, tool: "another" }], { mcp })).toBe("Finished");
    await expect(replayDiscovery([start, failure], { mcp, maxTurns: 1 })).rejects.toThrow("turn limit");
    const pairs = Array.from({ length: 9 }, (_, i) => [start, failure].map(item => ({ ...item, id: "attempt-" + i })));
    const unlimited = { mcp, maxTurns: undefined };
    expect(await replayDiscovery(pairs.slice(0, 8).flat(), unlimited)).toBe("Finished");
    await expect(replayDiscovery(pairs.flat(), unlimited)).rejects.toThrow("rejected tool attempt limit");
    await expect(replayDiscovery(pairs.map(([item]) => item), unlimited)).rejects.toThrow("rejected tool attempt limit");
    await expect(replayAttempts([...unsupportedAttempts, ...pairs.slice(0, 2).flatMap(([first, last]) => [
      { type: "item.started", item: first }, { type: "item.completed", item: last },
    ])], unlimited)).rejects.toThrow("rejected tool attempt limit");
    const truncated = createCodexRunner(() => ({
      startThread: () => ({
        runStreamed: async () => ({ events: (async function* () {
          yield { type: "item.started", item: start } as any;
        })() }),
      }),
    }));
    await expect(truncated({ ...request, mcp, trace })).rejects.toThrow("prohibited MCP tool");
    expect(JSON.stringify(events)).toContain("stream.end");
    expect(JSON.stringify(events)).not.toContain("private-fixture");
    for (const items of [
      [start], [failure], [start, start], [start, failure, failure],
      [start, { ...failure, id: "different" }],
      [start, { ...failure, arguments: {} }],
      [start, { ...failure, tool: "read_file" }],
      [start, { ...failure, status: "completed" }],
      [start, { ...failure, result: emptyList.result }],
      [start, { ...failure, error: { message: "permission denied" } }],
      [start, { ...failure, error: { message: "transport timeout" } }],
      [{ ...start, server: "other" }, { ...failure, server: "other" }],
    ]) await expect(replayDiscovery(items, { mcp })).rejects.toThrow("prohibited MCP tool");
    await expect(replayDiscovery([start, failure], { mcp: { ...mcp, token: "wrong" } })).rejects.toThrow("prohibited MCP tool");
    await expect(replayDiscovery([start, failure])).rejects.toThrow("prohibited MCP tool");
  } finally {
    await server.close();
  }
  await expect(replayDiscovery([start, failure], { mcp })).rejects.toThrow("prohibited MCP tool");
});
