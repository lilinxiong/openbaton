import type { ComponentChildren } from "preact";
import { useEffect, useMemo, useState } from "preact/hooks";
import type { TranslateFn, UiLang } from "../types";
import { downloadTrace, watchTraces, type TraceFormat, type TraceSummary } from "../api/traces.js";
import { TraceTrajectory } from "./TraceTrajectory.js";
import { TraceSessions } from "./TraceSessions.js";
import { filterTraceSessions, locateTraceSession, traceSessionTitle, traceSessionStatus } from "./TraceSessionsModel.js";
import { copyTextFallback } from "./mr/workspace/helpers.js";

function TraceIdentifier({ label, value, t }: { label: string; value: string; t: TranslateFn }) {
  const [feedback, setFeedback] = useState("");
  async function copy() {
    try {
      if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
      await navigator.clipboard.writeText(value);
      setFeedback(t("aboutCopied"));
    } catch {
      setFeedback(t(copyTextFallback(value, false) ? "aboutCopied" : "traceCopyFailed"));
    }
  }
  return <div class="trace-identifier"><dt>{label}</dt><dd><code>{value}</code>
    <button class="btn btn-sm" onClick={() => void copy()} aria-label={`${t("aboutCopy")} ${label}`}>{t("aboutCopy")}</button>
    {feedback && <span class="trace-meta" role="status">{feedback}</span>}
  </dd></div>;
}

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
        <TraceIdentifier label={t("traceId")} value={trace.id} t={t} />
        {trace.sessionId && <TraceIdentifier label={t("traceSessionId")} value={trace.sessionId} t={t} />}
        {[
          [t("traceRuntime"), trace.runtime], [t("traceStatus"), traceSessionStatus(trace, t)],
          [t("traceProvider"), trace.provider], [t("traceModel"), trace.model],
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

  const filtered = useMemo(() => filterTraceSessions(traces, query, lang, t), [traces, query, lang, t]);
  const selected = filtered.find(trace => trace.id === selectedId);
  const parentId = parent || selected?.parentTraceId;
  useEffect(() => {
    if (!query.trim()) return;
    const match = locateTraceSession(filtered, query, selectedId);
    if (match && match.id !== selectedId) {
      setSelectedId(match.id);
      setParent("");
    }
  }, [query, filtered]);
  function select(id: string, from = "") {
    setSelectedId(id);
    setParent(from);
  }
  function navigate(id: string, from = "") {
    setQuery("");
    select(id, from);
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
        {showSessions && <TraceSessions traces={filtered} selectedId={selectedId} query={query} loading={loading}
          lang={lang} t={t} onQuery={setQuery} onSelect={select} />}
        <section class="trace-detail" aria-label={t("traceDetails")}>
          {selected && parentId && <button class="btn btn-sm" onClick={() => navigate(parentId)}>← {t("traceBack")}</button>}
          {!selected && loading && !showSessions && <p class="trace-meta">{t("traceLoading")}</p>}
          {!selected && !loading && selectedId && !query.trim() && <p class="notice info">{t("traceMissing", { id: selectedId })}</p>}
          {selected && (
            <>
              <div class="trace-bar">
                <h2>{traceSessionTitle(selected, t)}</h2>
                <span class="trace-meta">{[selected.provider, selected.model, selected.stage, selected.runtime].filter(Boolean).join(" · ")}</span>
                <span class="trace-meta trace-right"><i class="trace-dot" data-status={selected.status} />{traceSessionStatus(selected, t)}</span>
              </div>
              <TraceInfo key={selected.id} token={token} trace={selected} t={t} lang={lang} />
              <TraceTrajectory key={selected.id + ":" + refresh} token={token} trace={selected} t={t} lang={lang}
                openTrace={id => navigate(id, selected.id)} />
            </>
          )}
        </section>
      </div>
    </div>
  );
}
