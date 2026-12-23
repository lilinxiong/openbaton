import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { createClaudeRunner } from "../src/lib/agent/claude.js";
import type { AgentRequest } from "../src/lib/agent/types.js";

const baseRequest = (signal = new AbortController().signal): AgentRequest => ({
  model: "custom-gateway-model",
  apiKey: "api-secret",
  baseUrl: "https://gateway.example/api/v1/",
  authMode: "bearer",
  system: "review instructions",
  prompt: "review input",
  signal,
  maxTurns: 5,
  mcp: { url: "http://localhost:1234/mcp", token: "mcp-secret", tools: ["read_file"] },
});

const result = (value: string): SDKMessage => ({
  type: "result", subtype: "success", is_error: false, result: value,
} as SDKMessage);

describe("Claude review agent", () => {
  test("restricts tools and credentials and emits only the final answer", async () => {
    let options: Options | undefined;
    let closed = false;
    const run = createClaudeRunner((input) => {
      options = input.options;
      expect(input.prompt).toBe("review input");
      return {
        async *[Symbol.asyncIterator]() {
          yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private" } } } as SDKMessage;
          yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "private 2" } } } as SDKMessage;
          yield { type: "assistant", message: { content: [{ type: "text", text: "interim" }] } } as SDKMessage;
          yield { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "delta" } } } as SDKMessage;
          yield { ...result("final answer"), usage: { output_tokens: 22 } } as SDKMessage;
        },
        close() { closed = true; },
      };
    });
    const chunks: string[] = [];
    let activities = 0;
    const phases: string[] = [];
    const usage: number[] = [];
    expect(await run({ ...baseRequest(), onText: (chunk) => chunks.push(chunk), onActivity: () => activities++, onAgentActivity: phase => phases.push(phase), onOutputUsage: output => usage.push(output) })).toBe("final answer");
    expect(chunks).toEqual(["final answer"]);
    expect(activities).toBe(5);
    expect(phases).toEqual(["reasoning", "generating"]);
    expect(usage).toEqual([22]);
    expect(options?.includePartialMessages).toBe(true);
    expect(options?.model).toBe("custom-gateway-model");
    expect(options?.env?.ANTHROPIC_BASE_URL).toBe("https://gateway.example/api");
    expect(options?.env?.ANTHROPIC_AUTH_TOKEN).toBe("api-secret");
    expect(options?.env?.ANTHROPIC_API_KEY).toBeUndefined();
    expect(options?.tools).toEqual([]);
    expect(options?.settingSources).toEqual([]);
    expect(options?.allowedTools).toEqual(["mcp__review__read_file"]);
    expect(options?.strictMcpConfig).toBe(true);
    expect(options?.persistSession).toBe(false);
    expect(options?.mcpServers?.review).toEqual({
      type: "http", url: "http://localhost:1234/mcp", headers: { Authorization: "Bearer mcp-secret" },
    });
    const canUseTool = options?.canUseTool;
    expect(await canUseTool?.("Bash", {}, {} as any)).toMatchObject({ behavior: "deny" });
    expect(await canUseTool?.("mcp__review__unknown", {}, {} as any)).toMatchObject({ behavior: "deny" });
    expect(await canUseTool?.("mcp__review__read_file", {}, {} as any)).toMatchObject({ behavior: "allow" });
    expect(closed).toBe(true);
    expect(existsSync(options?.cwd ?? "")).toBe(false);
  });

  test("uses x-api-key when configured and rejects failed results", async () => {
    const run = createClaudeRunner(({ options }) => ({
      async *[Symbol.asyncIterator]() {
        expect(options.env?.ANTHROPIC_API_KEY).toBe("api-secret");
        expect(options.env?.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        expect(options.allowedTools).toEqual([]);
        yield { type: "result", subtype: "error_max_turns", is_error: true } as SDKMessage;
      },
      close() {},
    }));
    await expect(run({ ...baseRequest(), authMode: "x-api-key", mcp: undefined })).rejects.toThrow("error_max_turns");
  });

  test("propagates cancellation and closes the session", async () => {
    const abort = new AbortController();
    let closed = false;
    const run = createClaudeRunner(({ options }) => ({
      async *[Symbol.asyncIterator]() {
        abort.abort();
        expect(options.abortController?.signal.aborted).toBe(true);
        yield result("ignored");
      },
      close() { closed = true; },
    }));
    await expect(run(baseRequest(abort.signal))).rejects.toThrow();
    expect(closed).toBe(true);
  });
});
