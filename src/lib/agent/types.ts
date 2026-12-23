import type { TraceRecorder } from "../trace/index.js";

export type AgentActivityPhase = "reasoning" | "generating";

export interface AgentRequest {
  model: string;
  apiKey: string;
  baseUrl: string;
  authMode?: "bearer" | "x-api-key";
  system: string;
  prompt: string;
  signal: AbortSignal;
  mcp?: { url: string; token: string; tools: string[] };
  onActivity?: () => void;
  onAgentActivity?: (phase: AgentActivityPhase) => void;
  onOutputUsage?: (outputTokens: number, reasoningTokens?: number) => void;
  onTextDelta?: (chunk: string, phase?: string | null) => void;
  onTextBlockEnd?: () => void;
  onText?: (chunk: string) => void;
  maxTurns?: number;
  traceContext?: Record<string, unknown>;
  traceEnv?: NodeJS.ProcessEnv;
  trace?: TraceRecorder;
  onTraceStart?: (trace: TraceRecorder) => void;
}

export type AgentRunner = (request: AgentRequest) => Promise<string>;
