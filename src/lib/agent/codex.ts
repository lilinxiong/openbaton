import { createAgentActivity } from "./activity.js";
import { Codex } from "@openai/codex-sdk";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRunner } from "./types.js";

type CodexClient = {
  startThread(options: Parameters<Codex["startThread"]>[0]): Pick<ReturnType<Codex["startThread"]>, "runStreamed">;
};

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
      const codex = createClient({
        env: {
          PATH: process.env.PATH || "",
          HOME: root,
          CODEX_HOME: root,
          BATON_REVIEW_API_KEY: request.apiKey,
          ...(request.mcp ? { BATON_REVIEW_MCP_TOKEN: request.mcp.token } : {}),
        },
        config: {
          model_provider: "baton_review",
          model_providers: { baton_review: provider },
          approval_policy: "never",
          developer_instructions: request.system,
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
          ...(request.mcp ? { mcp_servers: { baton_review: {
            url: request.mcp.url,
            bearer_token_env_var: "BATON_REVIEW_MCP_TOKEN",
            enabled_tools: request.mcp.tools,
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
      const { events } = await thread.runStreamed(request.prompt, {
        signal: request.signal,
      });
      let answer = "";
      let completed = false;
      let toolCalls = 0;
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
          if (item.type === "reasoning") reportPhase("reasoning");
          if (item.type === "agent_message") reportPhase("generating");
          if (item.type === "command_execution" || item.type === "file_change" || item.type === "web_search" || item.type === "collab_tool_call") {
            throw new Error(`Codex review attempted a prohibited operation: ${item.type}`);
          }
          if (item.type === "mcp_tool_call") {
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
            if (item.server !== "baton_review" || !request.mcp?.tools.includes(item.tool)) {
              throw new Error("Codex review attempted a prohibited MCP tool");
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
                request.onTextDelta?.(delta);
              }
            }
            activity.set(item.id, progress);
            request.onActivity?.();
          }
          if (event.type === "item.completed" && item.type === "agent_message") {
            request.trace?.event("text.complete", { id: item.id, phase: item.phase, text: item.text });
          }
          if (event.type === "item.completed" && item.type === "agent_message" &&
              (!item.phase || item.phase === "final_answer")) {
            answer = item.text;
          }
        }
        if (event.type === "turn.completed") {
          completed = true;
          request.onOutputUsage?.(event.usage.output_tokens, event.usage.reasoning_output_tokens);
          request.trace?.event("usage", { ...event.usage });
          request.trace?.event("turn.end", { status: "completed" });
        }
      }
      request.signal.throwIfAborted();
      if (!completed || !answer.trim()) throw new Error("Codex review returned no completed response");
      request.onText?.(answer);
      return answer;
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
}

export const runCodex = createCodexRunner((options) => new Codex(options));
