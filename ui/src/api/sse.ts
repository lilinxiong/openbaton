import type {
  PluginJobSseEvent,
  SseStatus,
  SubagentTestEventPayload,
  UpdateSseEventPayload,
} from "../types";

export interface BatonEventHandlers {
  onStatusChange: (status: SseStatus) => void;
  onSubagentTest: (payload: SubagentTestEventPayload) => void;
  onUpdate?: (payload: UpdateSseEventPayload) => void;
  onPluginJob?: (event: PluginJobSseEvent) => void;
}

export function connectBatonEvents(token: string, handlers: BatonEventHandlers): () => void {
  let closed = false;
  let currentStatus: SseStatus = "connecting";
  handlers.onStatusChange("connecting");

  const setStatus = (next: SseStatus) => {
    if (closed || currentStatus === "closed" || currentStatus === next) return;
    currentStatus = next;
    handlers.onStatusChange(next);
  };

  const url = `/api/events?token=${encodeURIComponent(token)}`;
  const es = new EventSource(url);

  const closeStream = () => {
    if (closed) return;
    closed = true;
    currentStatus = "closed";
    es.close();
  };

  es.onopen = () => setStatus("open");
  es.onerror = () => setStatus("error");

  es.addEventListener("lifecycle", (event) => {
    try {
      const data = event.data ? (JSON.parse(event.data) as { type?: string }) : null;
      if (data?.type === "closing") {
        closeStream();
        handlers.onStatusChange("closed");
        return;
      }
    } catch {
      // ignore malformed lifecycle payload
    }
    setStatus("open");
  });

  es.addEventListener("heartbeat", () => setStatus("open"));

  es.addEventListener("subagent_test", (event) => {
    try {
      const payload = JSON.parse(event.data) as SubagentTestEventPayload;
      handlers.onSubagentTest(payload);
    } catch {
      // ignore malformed payload
    }
  });

  es.addEventListener("update", (event) => {
    try {
      const payload = JSON.parse(event.data) as UpdateSseEventPayload;
      handlers.onUpdate?.(payload);
    } catch {
      // ignore malformed payload
    }
  });

  es.addEventListener("plugin_job", (event) => {
    try {
      const payload = JSON.parse(event.data) as PluginJobSseEvent;
      handlers.onPluginJob?.(payload);
    } catch {
      // ignore malformed payload
    }
  });

  return closeStream;
}
