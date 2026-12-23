import { createAgentActivity } from "./activity.js";
import { Codex, type McpToolCallItem } from "@openai/codex-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentRunner } from "./types.js";

type CodexClient = {
  startThread(options: Parameters<Codex["startThread"]>[0]): Pick<ReturnType<Codex["startThread"]>, "runStreamed">;
};

// Long reviews can leave maxTurns unset. Bound failed attempts independently
// of productive tool calls, including parallel calls awaiting a rejection.
const maxRejectedAttempts = 8;

// Codex 0.179 advertises these built-ins independently of enabled_tools.
// The isolated review server exposes tools only. Match its exact empty responses.
const discoveryResults = new Map([
  ["list_mcp_resources", '{"resources":[]}'],
  ["list_mcp_resource_templates", '{"resourceTemplates":[]}'],
]);

function acceptDiscovery(item: McpToolCallItem, event: string, pending: Map<string, string>, seen: Set<string>) {
  const text = discoveryResults.get(item.tool);
  if (item.server !== "codex" || !text || !item.id || item.error || !isDeepStrictEqual(item.arguments, {})) return false;
  if (event === "item.started" && item.status === "in_progress" && !item.result && !seen.has(item.id)) {
    pending.set(item.id, item.tool);
    return true;
  }
  if (event !== "item.completed" || item.status !== "completed" || pending.get(item.id) !== item.tool) return false;
  if (!isDeepStrictEqual(item.result, { content: [{ type: "text", text }], structured_content: null })) return false;
  pending.delete(item.id);
  return true;
}

// Unknown methods may still yield a start event before the local server
// rejects them. Require the SDK's paired JSON-RPC method-not-found response.
function unsupportedMethod(item: McpToolCallItem, event: string, pending: Map<string, McpToolCallItem>, seen: Set<string>) {
  if (typeof item.id !== "string" || !item.id || typeof item.tool !== "string" || !item.tool.trim() ||
      !item.arguments || typeof item.arguments !== "object" || Array.isArray(item.arguments) || item.result !== null) return false;
  if (event === "item.started" && item.status === "in_progress" && item.error === null && !seen.has(item.id)) {
    if (!isDeepStrictEqual(item, {
      id: item.id, type: "mcp_tool_call", server: "baton_review", tool: item.tool,
      arguments: item.arguments, status: "in_progress", result: null, error: null,
    })) return false;
    pending.set(item.id, item);
    seen.add(item.id);
    return true;
  }
  const start = pending.get(item.id);
  if (!start || event !== "item.completed" || item.status !== "failed" ||
      typeof item.error?.message !== "string" || !item.error.message.endsWith(": Mcp error: -32601: Method not found") ||
      !isDeepStrictEqual(item, { ...start, status: "failed", error: { message: item.error.message } })) return false;
  pending.delete(item.id);
  return true;
}

async function* streamThread(thread: ReturnType<CodexClient["startThread"]>, prompt: string, signal: AbortSignal) {
  // SDK cleanup removes its child process error listener. Never forward a late
  // abort to a process whose stream has already closed, including early returns.
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener("abort", cancel, { once: true });
  try {
    const { events } = await thread.runStreamed(prompt, { signal: controller.signal });
    yield* events;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function createCodexRunner(createClient: (options: ConstructorParameters<typeof Codex>[0]) => CodexClient): AgentRunner {
  return async (request) => {
    const reportPhase = createAgentActivity(request);
    request.signal.throwIfAborted();
    const root = await mkdtemp(join(tmpdir(), "baton-codex-review-"));
    try {
      const provider = {
        name: "Baton review provider",
        base_url: request.baseUrl.replace(/\/responses\/?$/, ""),
        wire_api: "responses",
        requires_openai_auth: false,
        ...(request.authMode === "x-api-key"
          ? { env_http_headers: { "x-api-key": "BATON_REVIEW_API_KEY" } }
          : { env_key: "BATON_REVIEW_API_KEY" }),
      };
      const mcp = request.mcp?.tools.length ? request.mcp : undefined;
      const toolInstructions = mcp
        ? [
          `Use only these baton_review tools directly: ${mcp.tools.join(", ")}.`,
          "Use the advertised mcp__baton_review namespace and exact tool name separately. Never invent aliases or concatenate them.",
          "Do not list or read MCP resources or templates, or use other tools.",
          "If a call is unsupported, correct it using the advertised schema or continue with available evidence. Do not repeat the same failed call.",
          "Always return the requested output records as assistant text, even after tool errors. Never call output records as tools.",
        ].join(" ")
        : "Do not call any tools. Return the requested output as assistant text.";
      const codex = createClient({
        env: {
          PATH: process.env.PATH || "",
          HOME: root,
          CODEX_HOME: root,
          BATON_REVIEW_API_KEY: request.apiKey,
          ...(mcp ? { BATON_REVIEW_MCP_TOKEN: mcp.token } : {}),
        },
        config: {
          model_provider: "baton_review",
          model_providers: { baton_review: provider },
          approval_policy: "never",
          developer_instructions: `${request.system}\n\n${toolInstructions}`,
          web_search: "disabled",
          features: {
            shell_tool: false,
            goals: false,
            unified_exec: false,
            apps: false,
            plugins: false,
            browser_use: false,
            browser_use_external: false,
            computer_use: false,
            in_app_browser: false,
            image_generation: false,
            multi_agent: false,
            multi_agent_v2: false,
            view_image: false,
            code_mode_host: false,
            skip_host_skill_discovery: true,
          },
          ...(mcp ? { mcp_servers: { baton_review: {
            url: mcp.url,
            bearer_token_env_var: "BATON_REVIEW_MCP_TOKEN",
            enabled_tools: mcp.tools,
            required: true,
          } } } : {}),
        },
      });
      const thread = codex.startThread({
        model: request.model,
        workingDirectory: root,
        skipGitRepoCheck: true,
        sandboxMode: "read-only",
        approvalPolicy: "never",
        networkAccessEnabled: false,
        webSearchMode: "disabled",
      });
      const events = streamThread(thread, request.prompt, request.signal);
      let answer = "";
      let completed = false;
      let toolCalls = 0;
      let rejectedAttempts = 0;
      function countRejectedAttempt(id: string, name: string) {
        if (++rejectedAttempts > maxRejectedAttempts) {
          request.trace?.event("tool.rejection_limit", { id, name, limit: maxRejectedAttempts });
          throw new Error("Codex review exceeded the rejected tool attempt limit");
        }
      }
      const pendingMethods = new Map<string, McpToolCallItem>();
      const pendingDiscovery = new Map<string, string>();
      function requireResolvedMethods(event: string) {
        if (!pendingMethods.size) return;
        request.trace?.event("tool.incomplete", { ids: [...pendingMethods.keys()], event });
        throw new Error("Codex review attempted a prohibited MCP tool");
      }
      const tracedTools = new Set<string>();
      const activity = new Map<string, string>();
      for await (const event of events) {
        request.signal.throwIfAborted();
        if (event.type === "thread.started") request.trace?.event("thread.start", { id: event.thread_id });
        if (event.type === "turn.started") request.trace?.event("turn.start", {});
        if (event.type === "turn.failed") {
          request.trace?.event("turn.end", { status: "failed", error: event.error.message });
          throw new Error(event.error.message);
        }
        if (event.type === "error") {
          request.trace?.event("sdk.error", { error: event.message });
          throw new Error(event.message);
        }
        if (event.type === "item.started" || event.type === "item.updated" || event.type === "item.completed") {
          const item = event.item;
          if (pendingMethods.size && (pendingMethods.has(item.id) || item.type === "agent_message") && item.type !== "mcp_tool_call") {
            requireResolvedMethods(event.type);
          }
          if (item.type === "reasoning") reportPhase("reasoning");
          if (item.type === "agent_message") reportPhase("generating");
          if (item.type === "tool_call") {
            request.trace?.event("tool.rejected", { id: item.id, name: item.tool, availableTools: mcp?.tools ?? [] });
            // In the isolated 0.179 SDK, unsupported functions produce only this
            // terminal attempt. The SDK sends the error back to the model itself.
            // Actual MCP dispatches have their own mcp_tool_call events below.
            if (event.type === "item.completed" && typeof item.id === "string" && item.id && !tracedTools.has(item.id) &&
                typeof item.tool === "string" && item.tool.trim() &&
                isDeepStrictEqual(item, { id: item.id, type: "tool_call", tool: item.tool })) {
              countRejectedAttempt(item.id, item.tool);
              tracedTools.add(item.id);
              if (request.maxTurns !== undefined && ++toolCalls >= request.maxTurns) {
                throw new Error("Codex review exceeded the review turn limit");
              }
              continue;
            }
            throw new Error("Codex review attempted a prohibited operation: tool_call");
          }
          if (item.type === "command_execution" || item.type === "file_change" || item.type === "web_search" || item.type === "collab_tool_call") {
            throw new Error(`Codex review attempted a prohibited operation: ${item.type}`);
          }
          if (item.type === "mcp_tool_call") {
            if (mcp && item.server === "baton_review" && !mcp.tools.includes(item.tool) &&
                (await import("./mcp.js")).isActiveReviewMcp(mcp) &&
                unsupportedMethod(item, event.type, pendingMethods, tracedTools)) {
              if (event.type === "item.started") countRejectedAttempt(item.id, item.tool);
              if (event.type === "item.completed") {
                request.trace?.event("tool.rejected", { id: item.id, name: item.tool, server: item.server,
                  code: -32601, attemptsStarted: rejectedAttempts, availableTools: mcp.tools });
                if (request.maxTurns !== undefined && ++toolCalls >= request.maxTurns) {
                  throw new Error("Codex review exceeded the review turn limit");
                }
              }
              continue;
            }
            const reviewTool = item.server === "baton_review" && mcp?.tools.includes(item.tool) && !pendingDiscovery.has(item.id) && !pendingMethods.has(item.id);
            if (!reviewTool && !(mcp && acceptDiscovery(item, event.type, pendingDiscovery, tracedTools))) {
              request.trace?.event("tool.rejected", { id: item.id, name: item.tool, server: item.server,
                event: event.type, status: item.status, pending: pendingMethods.has(item.id), hasResult: item.result != null });
              throw new Error("Codex review attempted a prohibited MCP tool");
            }
            if (!tracedTools.has(item.id)) {
              tracedTools.add(item.id);
              request.trace?.event("tool.start", { id: item.id, name: item.tool, arguments: item.arguments });
            }
            if (event.type === "item.completed") {
              request.trace?.event("tool.end", {
                id: item.id, name: item.tool, status: item.status,
                result: item.result?.content, structuredContent: item.result?.structured_content, error: item.error?.message,
              });
            }
            if (event.type === "item.completed" && request.maxTurns !== undefined && ++toolCalls >= request.maxTurns) {
              throw new Error("Codex review exceeded the review turn limit");
            }
          }
          const progress = item.type === "agent_message" || item.type === "reasoning"
            ? item.text
            : item.type === "mcp_tool_call" ? item.status : "";
          if (progress && activity.get(item.id) !== progress) {
            if (item.type === "agent_message") {
              const previous = activity.get(item.id) ?? "";
              if (progress.startsWith(previous)) {
                const delta = progress.slice(previous.length);
                request.trace?.event("text.delta", { id: item.id, phase: item.phase, text: delta });
                request.onTextDelta?.(delta, item.phase);
              }
            }
            activity.set(item.id, progress);
            request.onActivity?.();
          }
          if (event.type === "item.completed" && item.type === "agent_message") {
            request.onTextBlockEnd?.();
            request.trace?.event("text.complete", { id: item.id, phase: item.phase, text: item.text });
          }
          if (event.type === "item.completed" && item.type === "agent_message" &&
              (!item.phase || item.phase === "final_answer")) {
            answer = item.text;
          }
        }
        if (event.type === "turn.completed") {
          requireResolvedMethods(event.type);
          if (pendingDiscovery.size) throw new Error("Codex review did not complete resource discovery");
          completed = true;
          request.onOutputUsage?.(event.usage.output_tokens, event.usage.reasoning_output_tokens);
          request.trace?.event("usage", { ...event.usage });
          request.trace?.event("turn.end", { status: "completed" });
        }
      }
      request.signal.throwIfAborted();
      requireResolvedMethods("stream.end");
      if (pendingDiscovery.size) throw new Error("Codex review did not complete resource discovery");
      if (!completed || !answer.trim()) throw new Error("Codex review returned no completed response");
      request.onText?.(answer);
      return answer;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
}

export const runCodex = createCodexRunner((options) => new Codex(options));
