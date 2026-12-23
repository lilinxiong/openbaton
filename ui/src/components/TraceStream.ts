import { useEffect, useRef, useState } from "preact/hooks";
import { traceHistory, watchTraces, type TraceEventSummary as Event } from "../api/traces.js";
import type { TranslateFn } from "../types";

interface Window {
  events: Event[];
  truncated: boolean;
}

export function useTraceStream(token: string, id: string, t: TranslateFn) {
  const [page, setPage] = useState<Window>({ events: [], truncated: false });
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState("");
  const [connection, setConnection] = useState("");
  const history = useRef<AbortController | null>(null);

  useEffect(() => {
    let pending: Event[] = [];
    let timer: ReturnType<typeof setTimeout>;
    const stop = watchTraces(token, {
      id, update(frame) {
        setLoading(false);
        if (frame.type === "snapshot") {
          setPage({ events: frame.events, truncated: frame.truncated });
          return;
        }
        pending.push(frame.event);
        if (pending.length === 1) {
          timer = setTimeout(() => {
            const batch = pending;
            pending = [];
            setPage(prev => ({ ...prev, events: prev.events.concat(batch) }));
          }, 150);
        }
      },
    }, (error, retry) => {
      if (error) setLoading(false);
      setConnection(retry ? t("traceReconnect", { error }) : error);
    });
    return () => { stop(); clearTimeout(timer); history.current?.abort(); };
  }, [token, id]);

  async function older() {
    if (history.current || !page.events.length) return;
    const controller = new AbortController();
    history.current = controller;
    setHistoryLoading(true);
    setHistoryError("");
    try {
      const result = await traceHistory(token, id, page.events[0].cursor, controller.signal);
      if (!controller.signal.aborted) {
        setPage(prev => ({ events: result.events.concat(prev.events), truncated: result.truncated }));
      }
    } catch (error) {
      if (!controller.signal.aborted) setHistoryError(String(error));
    } finally {
      if (!controller.signal.aborted) {
        history.current = null;
        setHistoryLoading(false);
      }
    }
  }
  return { ...page, loading, older, historyLoading, error: connection || historyError };
}
