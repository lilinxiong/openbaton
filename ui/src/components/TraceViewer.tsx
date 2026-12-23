import type { ComponentChildren } from "preact";
import { useEffect, useState } from "preact/hooks";
import type { TranslateFn, UiLang } from "../types";
import { downloadTrace, watchTraces, type TraceFormat, type TraceSummary } from "../api/traces.js";
import { TraceTrajectory } from "./TraceTrajectory.js";

export interface TraceViewerProps {
  token: string;
  lang: UiLang;
  t: TranslateFn;
  initialTraceId?: string;
  showSessions?: boolean;
  headerAction?: ComponentChildren;
}

function TraceInfo({ token, lang, t, trace }: TraceViewerProps & { trace: TraceSummary }) {
  const [busy, setBusy] = useState(false);
  const [path, setPath] = useState("");
  const [error, setError] = useState("");
  async function save(format: TraceFormat) {
    setBusy(true);
    setPath("");
    setError("");
    try {
      setPath(await downloadTrace(token, trace.id, format) || "");
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details class="trace-info">
      <summary>{t("traceDetailsExport")}</summary>
      <dl class="trace-summary">
        {[
          [t("traceSessionId"), trace.id], [t("traceRuntime"), trace.runtime], [t("traceStatus"), trace.status],
          [t("traceStarted"), new Date(trace.startedAt).toLocaleString(lang)],
          [t("traceEnded"), trace.endedAt === undefined ? "—" : new Date(trace.endedAt).toLocaleString(lang)],
          [t("traceStage"), trace.stage], [t("traceEngine"), trace.engineId], [t("traceHead"), trace.headSha],
          [t("traceCall"), trace.callId],
        ].filter(([, value]) => value !== undefined).map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
        ))}
      </dl>
      <p class="notice info">{t("traceDownloadNotice")}</p>
      <div class="trace-bar">
        <button class="btn btn-sm" disabled={busy} onClick={() => void save("jsonl")}>{t("traceDownloadJsonl")}</button>
        <button class="btn btn-sm" disabled={busy} onClick={() => void save("perfetto")}>{t("traceDownloadPerfetto")}</button>
      </div>
      {path && <p class="notice success" role="status">{t("traceDownloadedTo", { path })}</p>}
      {error && <p class="notice error" role="alert">{error}</p>}
    </details>
  );
}

export function TraceViewer({ token, lang, t, initialTraceId, showSessions = true, headerAction }: TraceViewerProps) {
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [selectedId, setSelectedId] = useState(initialTraceId || "");
  const [parent, setParent] = useState("");
  const [query, setQuery] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    if (initialTraceId) {
      setSelectedId(initialTraceId);
      setParent("");
    }
  }, [initialTraceId]);

  useEffect(() => {
    setLoading(true);
    return watchTraces(token, {
      list(result) {
        setLoading(false);
        setTraces(result);
        setSelectedId(id => id || result[0]?.id || "");
      },
    }, (message, retrying) => {
      if (message) setLoading(false);
      setError(retrying ? t("traceReconnect", { error: message }) : message);
    });
  }, [token, refresh]);

  const selected = traces.find(trace => trace.id === selectedId);
  const parentId = parent || selected?.parentTraceId;
  const filtered = traces.filter(trace => Object.values(trace).join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  function select(id: string, from = "") {
    setSelectedId(id);
    setParent(from);
  }

  return (
    <div class="trace-view">
      <div class="trace-bar">
        {showSessions ? <h1>{t("navTraces")}</h1> : <h2>{t("traceDetails")}</h2>}
        <button class="btn btn-sm trace-right" disabled={loading} onClick={() => setRefresh(v => v + 1)}>{t("traceRefresh")}</button>
        {headerAction}
      </div>
      {error && <div class="notice error" role="alert">{error}</div>}
      <div class={`trace-layout${showSessions ? "" : " trace-layout-single"}`}>
        {showSessions && <section class="trace-sessions" aria-label={t("traceSessions")}>
          <input class="trace-search" type="search" aria-label={t("traceSearch")} placeholder={t("traceSearch")} value={query} onInput={e => setQuery(e.currentTarget.value)} />
          <div class="trace-list">
            {loading && <p class="trace-meta">{t("traceLoading")}</p>}
            {!loading && !filtered.length && <p class="trace-meta">{t("traceEmpty")}</p>}
            {filtered.map(trace => (
              <button key={trace.id} class="trace-row" aria-pressed={selectedId === trace.id} onClick={() => select(trace.id)} title={trace.id}>
                <strong><i class="trace-dot" data-status={trace.status} />{trace.model || trace.runtime}</strong>
                <span class="trace-meta">{[trace.runtime, trace.stage, trace.status].filter(Boolean).join(" · ")}</span>
                <span class="trace-meta">{new Date(trace.startedAt).toLocaleString(lang)}</span>
              </button>
            ))}
          </div>
        </section>}
        <section class="trace-detail" aria-label={t("traceDetails")}>
          {parentId && <button class="btn btn-sm" onClick={() => select(parentId)}>← {t("traceBack")}</button>}
          {!selected && loading && !showSessions && <p class="trace-meta">{t("traceLoading")}</p>}
          {!selected && !loading && selectedId && <p class="notice info">{t("traceMissing", { id: selectedId })}</p>}
          {selected && (
            <>
              <div class="trace-bar">
                <h2>{selected.model || selected.runtime}</h2>
                <span class="trace-meta">{[selected.stage, selected.runtime].filter(Boolean).join(" · ")}</span>
                <span class="trace-meta trace-right"><i class="trace-dot" data-status={selected.status} />{selected.status}</span>
              </div>
              <TraceInfo key={selected.id} token={token} trace={selected} t={t} lang={lang} />
              <TraceTrajectory key={selected.id + ":" + refresh} token={token} trace={selected} t={t} lang={lang}
                openTrace={id => select(id, selected.id)} />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
