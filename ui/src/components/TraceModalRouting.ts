const TRACE_EVENT = "baton:trace";

export function openTraceModal(traceId: string) {
  window.dispatchEvent(new CustomEvent(TRACE_EVENT, { detail: traceId }));
}

export function listenForTraceModal(open: (traceId: string) => void): () => void {
  const target = window;
  const listener = (event: Event) => {
    const id = (event as CustomEvent).detail;
    if (typeof id === "string" && /^[a-f0-9-]{36}$/i.test(id)) open(id);
  };
  target.addEventListener(TRACE_EVENT, listener);
  return () => target.removeEventListener(TRACE_EVENT, listener);
}
