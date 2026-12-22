import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query, type Options, type SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentRequest, AgentRunner } from "./types.js";

const SERVER_NAME = "review";

interface ClaudeSession extends AsyncIterable<SDKMessage> {
  close(): void;
}

type ClaudeQuery = (input: { prompt: string; options: Options }) => ClaudeSession;

function claudeEnvironment(request: AgentRequest, directory: string): Options["env"] {
  return {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    TMPDIR: directory,
    TEMP: directory,
    HOME: directory,
    USERPROFILE: directory,
    CLAUDE_CONFIG_DIR: join(directory, "config"),
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_BASE_URL: request.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, ""),
    ...(request.authMode === "bearer"
      ? { ANTHROPIC_AUTH_TOKEN: request.apiKey }
      : { ANTHROPIC_API_KEY: request.apiKey }),
  };
}

export function createClaudeRunner(startQuery: ClaudeQuery = query): AgentRunner {
  return async (request) => {
    request.signal.throwIfAborted();
    const directory = await mkdtemp(join(tmpdir(), "baton-claude-"));
    const abortController = new AbortController();
    const abort = () => abortController.abort(request.signal.reason);
    request.signal.addEventListener("abort", abort, { once: true });
    if (request.signal.aborted) abort();
    const allowed = new Set((request.mcp?.tools ?? []).map((name) => `mcp__${SERVER_NAME}__${name}`));
    let session: ClaudeSession | undefined;
    try {
      request.signal.throwIfAborted();
      session = startQuery({
        prompt: request.prompt,
        options: {
          cwd: directory,
          abortController,
          env: claudeEnvironment(request, directory),
          model: request.model,
          systemPrompt: request.system,
          ...(request.maxTurns === undefined ? {} : { maxTurns: request.maxTurns }),
          includePartialMessages: Boolean(request.onActivity || request.onTextDelta),
          tools: [],
          allowedTools: [...allowed],
          permissionMode: "dontAsk",
          canUseTool: async (name) => allowed.has(name)
            ? { behavior: "allow" }
            : { behavior: "deny", message: "Tool unavailable in review mode" },
          settingSources: [],
          strictMcpConfig: true,
          persistSession: false,
          enableFileCheckpointing: false,
          mcpServers: request.mcp ? {
            [SERVER_NAME]: {
              type: "http",
              url: request.mcp.url,
              headers: { Authorization: `Bearer ${request.mcp.token}` },
            },
          } : {},
          mcpServersDelivery: "initialize",
          settings: { disableAllHooks: true, autoMemoryEnabled: false },
        },
      });
      for await (const message of session) {
        request.signal.throwIfAborted();
        if (message.type === "stream_event") {
          const event = message.event;
          if (event.type === "content_block_delta") {
            const delta = event.delta;
            if (delta.type === "text_delta" && delta.text) request.onTextDelta?.(delta.text);
            if ((delta.type === "text_delta" && delta.text) ||
                (delta.type === "thinking_delta" && delta.thinking) ||
                (delta.type === "input_json_delta" && delta.partial_json)) {
              request.onActivity?.();
            }
          } else if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
            request.onActivity?.();
          }
        } else if (message.type === "assistant" && message.message.content.some(block =>
          (block.type === "text" && block.text) ||
          (block.type === "thinking" && block.thinking) || block.type === "tool_use")) {
          request.onActivity?.();
        } else if (message.type === "user" && Array.isArray(message.message.content) &&
            message.message.content.some((block: { type: string }) => block.type === "tool_result")) {
          request.onActivity?.();
        }
        if (message.type !== "result") continue;
        if (message.subtype !== "success" || message.is_error) {
          throw new Error(`Claude agent failed (${message.subtype})`);
        }
        if (!message.result.trim()) throw new Error("Claude agent returned an empty response");
        request.onActivity?.();
        request.onText?.(message.result);
        return message.result;
      }
      request.signal.throwIfAborted();
      throw new Error("Claude agent ended without a result");
    } finally {
      request.signal.removeEventListener("abort", abort);
      try {
        session?.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

export const runClaude: AgentRunner = createClaudeRunner();
