import { startTrace } from "../trace/index.js";
import type { AgentRequest } from "./types.js";

export type AgentRuntime = "codex" | "claude" | "google";
export type { AgentRequest, AgentRunner } from "./types.js";

export async function runAgent(runtime: AgentRuntime, request: AgentRequest): Promise<string> {
  const trace = startTrace({
    ...request.traceContext,
    runtime,
    model: request.model,
    tools: request.mcp?.tools,
    maxTurns: request.maxTurns,
    system: request.system,
    prompt: request.prompt,
  }, request.traceEnv, [request.apiKey, ...(request.mcp ? [request.mcp.token] : [])]);
  try {
    try { request.onTraceStart?.(trace); } catch { /* Diagnostics must not interrupt the agent. */ }
    request.signal.throwIfAborted();
    if (!request.model.trim()) throw new Error("Agent requires an explicit model");
    const tracedRequest: AgentRequest = { ...request, trace };
    let answer: string;
    switch (runtime) {
      case "codex": answer = await (await import("./codex.js")).runCodex(tracedRequest); break;
      case "claude": answer = await (await import("./claude.js")).runClaude(tracedRequest); break;
      case "google": answer = await (await import("./google.js")).runGoogle(tracedRequest); break;
      default: throw new Error("Unknown agent runtime");
    }
    request.signal.throwIfAborted();
    trace.event("response", { text: answer });
    trace.finish("success", { responseChars: answer.length });
    return answer;
  } catch (error) {
    const reason = request.signal.reason;
    const timeout = reason instanceof Error && reason.name === "TimeoutError";
    const status = request.signal.aborted ? (timeout ? "timeout" : "cancelled") : "error";
    trace.finish(status, {
      error: error instanceof Error ? error.message : String(error),
      errorName: error instanceof Error ? error.name : undefined,
      abortReason: reason === undefined ? undefined : String(reason),
    });
    throw error;
  }
}
