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
  expect(settings.config.developer_instructions).toBe(request.system);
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
