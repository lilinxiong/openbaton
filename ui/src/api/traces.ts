import { apiFetch, readHttpErrorResponse } from "./client";

export interface TraceSummary {
  id: string;
  runtime: string;
  model: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  stage?: string;
  engineId?: string;
  headSha?: string;
  callId?: string;
}

export interface TraceEvent {
  id: string;
  time: number;
  seq: number;
  type: string;
  data: Record<string, unknown>;
}

export type TraceFormat = "jsonl" | "perfetto";

export function fetchTraces(token: string, signal?: AbortSignal) {
  return apiFetch<{ traces: TraceSummary[] }>(token, "/api/traces", { signal });
}

export async function fetchTrace(token: string, id: string, format: TraceFormat, signal?: AbortSignal): Promise<Response> {
  const response = await fetch(`/api/traces/${encodeURIComponent(id)}?format=${format}`, {
    headers: { "X-Baton-Token": token },
    signal,
  });
  if (!response.ok) throw await readHttpErrorResponse(response, "Trace request failed");
  return response;
}

export async function fetchTraceEvents(token: string, id: string, signal?: AbortSignal): Promise<TraceEvent[]> {
  const response = await fetchTrace(token, id, "jsonl", signal);
  const lines = (await response.text()).split("\n");
  const events: TraceEvent[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as TraceEvent);
    } catch (error) {
      if (index < lines.length - 1) throw error;
    }
  }
  return events;
}

export async function downloadTrace(token: string, id: string, format: TraceFormat): Promise<string | undefined> {
  if (typeof window.webkit?.messageHandlers?.openbatonTheme?.postMessage === "function") {
    const result = await apiFetch<{ path: string }>(token, `/api/traces/${encodeURIComponent(id)}/download?format=${format}`, { method: "POST" });
    return result.path;
  }
  const response = await fetchTrace(token, id, format);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = `agent-trace-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.${format === "jsonl" ? "jsonl" : "json"}`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
