import { useEffect, useState } from "preact/hooks";
import type { TranslateFn, UiLang } from "../types";
import { downloadTrace, fetchTraceEvents, fetchTraces, type TraceEvent, type TraceFormat, type TraceSummary } from "../api/traces";

interface TraceViewProps {
  token: string;
  lang: UiLang;
  t: TranslateFn;
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function eventLabel(event: TraceEvent) {
  const { name, status, failed } = event.data;
  return [event.type, name, failed ? "failed" : status].filter(value => typeof value === "string").join(" · ");
}

export function TraceView({ token, lang, t }: TraceViewProps) {
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [downloadError, setDownloadError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const [downloadPath, setDownloadPath] = useState("");
  const [eventQuery, setEventQuery] = useState("");
  const [eventPage, setEventPage] = useState(0);
  const [openEvents, setOpenEvents] = useState<Set<number>>(new Set());
  const pageSize = 50;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void fetchTraces(token, controller.signal).then(({ traces: result }) => {
      if (controller.signal.aborted) return;
      setTraces(result);
      setSelectedId((id) => result.some((trace) => trace.id === id) ? id : result[0]?.id || "");
    }).catch((err) => {
      if (!controller.signal.aborted) setError(formatError(err));
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [token, refresh]);

  useEffect(() => {
    const controller = new AbortController();
    setEvents([]);
    setEventQuery("");
    setEventPage(0);
    setOpenEvents(new Set());
    setDetailError("");
    setDetailLoading(Boolean(selectedId));
    if (selectedId) {
      void fetchTraceEvents(token, selectedId, controller.signal).then((result) => {
        if (!controller.signal.aborted) setEvents(result);
      }).catch((err) => {
        if (!controller.signal.aborted) setDetailError(formatError(err));
      }).finally(() => {
        if (!controller.signal.aborted) setDetailLoading(false);
      });
    }
    return () => controller.abort();
  }, [token, selectedId, refresh]);

  const search = eventQuery.trim().toLowerCase();
  const matches = search ? events.filter(event => eventLabel(event).toLowerCase().includes(search)) : events;
  const selected = traces.find((trace) => trace.id === selectedId);
  const filtered = traces.filter((trace) => Object.values(trace).join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  const date = (time: number) => new Date(time).toLocaleString(lang);
  const handleDownload = async (format: TraceFormat) => {
    if (!selected) return;
    setDownloading(true);
    setDownloadPath("");
    setDownloadError("");
    try {
      const path = await downloadTrace(token, selected.id, format);
      setDownloadPath(path || "");
    } catch (err) {
      setDownloadError(formatError(err));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div class="content-container trace-view">
      <div class="trace-heading">
        <h1>{t("navTraces")}</h1>
        <button class="btn" disabled={loading} onClick={() => setRefresh((value) => value + 1)}>{t("traceRefresh")}</button>
      </div>
      <p class="field-hint">{t("traceDescription")}</p>
      {error && <div class="notice error" role="alert">{error}</div>}
      <div class="trace-layout">
        <section class="trace-list" aria-label={t("traceSessions")}>
          <input class="trace-search" type="search" aria-label={t("traceSearch")} placeholder={t("traceSearch")} value={query} onInput={(e) => setQuery(e.currentTarget.value)} />
          {loading && <p class="field-hint">{t("traceLoading")}</p>}
          {!loading && !filtered.length && <p class="field-hint">{t("traceEmpty")}</p>}
          {filtered.map((trace) => (
            <button key={trace.id} type="button" class={`trace-row ${selectedId === trace.id ? "active" : ""}`} aria-pressed={selectedId === trace.id} onClick={() => {
              setSelectedId(trace.id);
              setDownloadError("");
              setDownloadPath("");
            }}>
              <strong>{trace.model || trace.runtime}</strong>
              <span class="trace-meta">{trace.runtime} · {trace.status}{trace.stage ? ` · ${trace.stage}` : ""}</span>
              <span class="trace-meta">{date(trace.startedAt)}</span>
              <span class="trace-meta mono">{trace.id}</span>
            </button>
          ))}
        </section>
        <section class="trace-detail" aria-label={t("traceDetails")}>
          {selected && (
            <>
              <h2>{selected.model || selected.runtime}</h2>
              <dl class="trace-summary">
                {[
                  [t("traceSessionId"), selected.id],
                  [t("traceRuntime"), selected.runtime],
                  [t("traceStatus"), selected.status],
                  [t("traceStarted"), date(selected.startedAt)],
                  [t("traceEnded"), selected.endedAt === undefined ? "—" : date(selected.endedAt)],
                  [t("traceStage"), selected.stage],
                  [t("traceEngine"), selected.engineId],
                  [t("traceHead"), selected.headSha],
                  [t("traceCall"), selected.callId],
                ].filter(([, value]) => value !== undefined).map(([label, value]) => (
                  <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
                ))}
              </dl>
              <p class="notice info">{t("traceDownloadNotice")}</p>
              <div class="trace-download">
                <button class="btn" disabled={downloading} onClick={() => void handleDownload("jsonl")}>{t("traceDownloadJsonl")}</button>
                <button class="btn" disabled={downloading} onClick={() => void handleDownload("perfetto")}>{t("traceDownloadPerfetto")}</button>
              </div>
              {downloadPath && <p class="notice success" role="status">{t("traceDownloadedTo", { path: downloadPath })}</p>}
              {downloadError && <p class="notice error" role="alert">{downloadError}</p>}
              <h3>{t("traceEvents", { count: matches.length })}</h3>
              <input class="trace-search" type="search" aria-label={t("traceEventSearch")} placeholder={t("traceEventSearch")}
                value={eventQuery} onInput={e => { setEventQuery(e.currentTarget.value); setEventPage(0); }} />
              {detailLoading && <p class="field-hint">{t("traceLoading")}</p>}
              {detailError && <p class="notice error" role="alert">{detailError}</p>}
              {!detailLoading && !detailError && !matches.length && <p class="field-hint">{t("traceNoEvents")}</p>}
              {matches.length > pageSize && (
                <div class="trace-download">
                  <button class="btn btn-sm" disabled={eventPage === 0} onClick={() => setEventPage(page => page - 1)}>{t("tracePrevious")}</button>
                  <span class="field-hint">{t("tracePage", { current: eventPage + 1, total: Math.ceil(matches.length / pageSize) })}</span>
                  <button class="btn btn-sm" disabled={(eventPage + 1) * pageSize >= matches.length} onClick={() => setEventPage(page => page + 1)}>{t("traceNext")}</button>
                </div>
              )}
              <ol class="trace-events">
                {matches.slice(eventPage * pageSize, (eventPage + 1) * pageSize).map((event) => (
                  <li key={event.seq}>
                    <details open={openEvents.has(event.seq)} onToggle={(e) => {
                      const open = e.currentTarget.open;
                      setOpenEvents(current => {
                        if (current.has(event.seq) === open) return current;
                        const next = new Set(current);
                        if (open) next.add(event.seq);
                        else next.delete(event.seq);
                        return next;
                      });
                    }}>
                      <summary><span class="trace-event-time mono">+{event.time - selected.startedAt} ms</span><strong>{eventLabel(event)}</strong><span class="trace-meta">#{event.seq}</span></summary>
                      {openEvents.has(event.seq) && <pre>{JSON.stringify(event.data, null, 2)}</pre>}
                    </details>
                  </li>
                ))}
              </ol>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
