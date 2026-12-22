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
  onTextDelta?: (chunk: string) => void;
  onText?: (chunk: string) => void;
  maxTurns?: number;
}

export type AgentRunner = (request: AgentRequest) => Promise<string>;
