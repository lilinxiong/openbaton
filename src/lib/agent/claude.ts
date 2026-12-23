import { createAgentActivity } from "./activity.js";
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
    const reportPhase = createAgentActivity(request);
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
          includePartialMessages: Boolean(request.onActivity || request.onTextDelta || request.onAgentActivity),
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
        if (message.type === "system" && message.subtype === "api_retry") {
          request.trace?.event("sdk.retry", {
            attempt: message.attempt, maxRetries: message.max_retries, delayMs: message.retry_delay_ms,
            status: message.error_status, error: message.error, noResponse: message.no_response,
          });
        } else if (message.type === "rate_limit_event") {
          request.trace?.event("sdk.rate_limit", { ...message.rate_limit_info });
        }
        if (message.type === "stream_event") {
          const event = message.event;
          if (event.type === "message_start") {
            request.trace?.event("turn.start", { id: event.message.id, model: event.message.model });
            request.trace?.event("usage", { ...event.message.usage });
          } else if (event.type === "message_delta") {
            request.trace?.event("usage", { ...event.usage });
            request.trace?.event("turn.update", { stopReason: event.delta.stop_reason });
          } else if (event.type === "message_stop") {
            request.trace?.event("turn.end", { status: "completed" });
          }
          if (event.type === "content_block_start" && event.content_block.type === "thinking") reportPhase("reasoning");
          if (event.type === "content_block_stop") request.onTextBlockEnd?.();
          if (event.type === "content_block_delta") {
            const delta = event.delta;
            if (delta.type === "thinking_delta") reportPhase("reasoning");
            if (delta.type === "text_delta" && delta.text) {
              reportPhase("generating");
              request.trace?.event("text.delta", { index: event.index, text: delta.text });
              request.onTextDelta?.(delta.text);
            }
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
        if (message.type === "system" && message.subtype === "init") {
          request.trace?.event("thread.start", { id: message.session_id, model: message.model });
        }
        if (message.type === "assistant") {
          if (message.error) request.trace?.event("sdk.error", { error: message.error });
          request.trace?.event("usage", { ...message.message.usage });
          const lastOutputBlock = message.message.content.filter(block => block.type === "thinking" || block.type === "text").at(-1);
          if (lastOutputBlock) reportPhase(lastOutputBlock.type === "thinking" ? "reasoning" : "generating");
          for (const block of message.message.content) {
            if (block.type === "text" && block.text) {
              request.trace?.event("text.complete", { id: message.message.id, text: block.text });
            }
            if (block.type === "tool_use") {
              request.trace?.event("tool.start", { id: block.id, name: block.name, arguments: block.input });
            }
          }
        } else if (message.type === "user" && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type === "tool_result") {
              request.trace?.event("tool.end", {
                id: block.tool_use_id, status: block.is_error ? "failed" : "completed", result: block.content,
              });
            }
          }
        }
        if (message.type !== "result") continue;
        request.trace?.event("usage", {
          ...message.usage, modelUsage: message.modelUsage, costUsd: message.total_cost_usd, total: true,
        });
        if (message.usage?.output_tokens !== undefined) request.onOutputUsage?.(message.usage.output_tokens);
        request.trace?.event("turn.result", {
          status: message.subtype, durationMs: message.duration_ms, numTurns: message.num_turns,
          ...(message.subtype !== "success" ? { errors: message.errors } : {}),
        });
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
