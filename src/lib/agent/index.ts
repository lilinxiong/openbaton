import type { AgentRequest } from "./types.js";

export type AgentRuntime = "codex" | "claude" | "google";
export type { AgentRequest, AgentRunner } from "./types.js";

export async function runAgent(runtime: AgentRuntime, request: AgentRequest): Promise<string> {
  request.signal.throwIfAborted();
  if (!request.model.trim()) throw new Error("Agent requires an explicit model");
  switch (runtime) {
    case "codex": return (await import("./codex.js")).runCodex(request);
    case "claude": return (await import("./claude.js")).runClaude(request);
    case "google": return (await import("./google.js")).runGoogle(request);
    default: throw new Error("Unknown agent runtime");
  }
}
