import type { AgentActivityPhase, AgentRequest } from "./types.js";

export function createAgentActivity(request: AgentRequest) {
  let previous: AgentActivityPhase | undefined;
  return (phase: AgentActivityPhase) => {
    if (phase === previous) return;
    previous = phase;
    request.trace?.event("sdk.activity", { phase });
    request.onAgentActivity?.(phase);
  };
}
