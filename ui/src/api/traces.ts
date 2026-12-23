import { apiFetch, ApiHttpError, readHttpErrorResponse, readNdjsonStream } from "./client";

export interface TraceSummary {
  id: string;
  runtime: string;
  provider?: string;
  title?: string;
  sessionId?: string;
  totalFiles?: number;
  model: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  stage?: string;
  engineId?: string;
  headSha?: string;
  callId?: string;
  parentTraceId?: string;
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

export interface TraceEventSummary extends TraceEvent {
  cursor: number;
}

export interface TraceSnapshot {
  type: "snapshot";
  events: TraceEventSummary[];
  cursor: number;
  truncated: boolean;
}

type TraceUpdate = TraceSnapshot | { type: "event"; event: TraceEventSummary; cursor: number };
type TraceListUpdate = { type: "snapshot"; traces: TraceSummary[] };
type Control = { type: "end" } | { type: "error"; error: string };

const tracePath = (id: string) => `/api/traces/${encodeURIComponent(id)}`;

export function traceHistory(token: string, id: string, before: number, signal: AbortSignal) {
  return apiFetch<TraceSnapshot>(token, `${tracePath(id)}/history?before=${before}`, { signal });
}

export function traceEvent(token: string, id: string, cursor: number, signal: AbortSignal) {
  return apiFetch<{ event: TraceEvent }>(token, `${tracePath(id)}/event?cursor=${cursor}`, { signal });
}

// One subscription owns its reconnect timer and checkpoint. A completed run sends
// an explicit end frame. An EOF without one is a transport interruption.
export function watchTraces(
  token: string,
  target: { id: string; update: (frame: TraceUpdate) => void } | { list: (traces: TraceSummary[]) => void },
  connection: (error: string, retrying: boolean) => void,
) {
  const controller = new AbortController();
  const { signal } = controller;
  let timer: ReturnType<typeof setTimeout>;
  let cursor: number | undefined;
  let delay = 1000;
  async function connect() {
    const path = "id" in target ? `${tracePath(target.id)}/live` : "/api/traces/live";
    try {
      const res = await fetch(cursor === undefined ? path : `${path}?cursor=${cursor}`, {
        headers: { "X-Baton-Token": token }, signal, cache: "no-store",
      });
      if (!res.ok) throw await readHttpErrorResponse(res, "Trace stream");
      if (!res.body) throw new Error("Empty trace stream");
      if (signal.aborted) return;
      connection("", false);
      let ended = false;
      await readNdjsonStream<TraceUpdate | TraceListUpdate | Control>(res.body, frame => {
        if (signal.aborted || ended) return;
        if (frame.type === "end") { ended = true; return; }
        if (frame.type === "error") throw new Error(frame.error);
        delay = 1000;
        if ("traces" in frame) {
          if ("list" in target) target.list(frame.traces);
        } else if ("update" in target) {
          if (frame.type === "event" && cursor !== undefined && frame.cursor <= cursor) return;
          target.update(frame);
          cursor = frame.cursor;
        }
      });
      if (ended) return;
      throw new Error("EOF");
    } catch (error) {
      if (signal.aborted) return;
      const retrying = !(error instanceof ApiHttpError && error.status >= 400 && error.status < 500 && error.status !== 429);
      connection(error instanceof Error ? error.message : String(error), retrying);
      if (retrying) {
        timer = setTimeout(connect, delay);
        delay = Math.min(delay * 2, 15000);
      }
    }
  }
  void connect();
  return () => { controller.abort(); clearTimeout(timer); };
}
