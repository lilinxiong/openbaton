import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { traceEvent, type TraceSummary, type TraceEventSummary as Event } from "../api/traces.js";
import type { TranslateFn, UiLang } from "../types";
import { elapsed, failed, intervals, latestUsage, overview, title, trajectory, type Row } from "./TraceModel.js";
import { useTraceStream } from "./TraceStream.js";

interface Props {
  token: string;
  trace: TraceSummary;
  t: TranslateFn;
  lang: UiLang;
  openTrace: (id: string) => void;
}

function Inspector({ token, trace, t, lang, openTrace, row, full }: Props & { row: Row; full: boolean }) {
  const { event, label } = row;
  const [content, setContent] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    if (!full) return;
    const controller = new AbortController();
    traceEvent(token, trace.id, event.cursor, controller.signal).then(result => {
      if (!controller.signal.aborted) setContent(JSON.stringify(result.event.data, null, 2));
    }).catch(err => {
      if (!controller.signal.aborted) setError(String(err));
    });
    return () => controller.abort();
  }, [token, trace.id, event.cursor, full]);
  const child = event.data.traceId;
  return (
    <aside class="trace-inspector" aria-label={t("traceInspector")}>
      <div class="trace-bar trace-meta">{t("traceInspector")} · #{event.seq}<time class="trace-right">{new Date(event.time).toLocaleTimeString(lang)}</time></div>
      <strong data-lane={row.lane}>{label}</strong>
      <div class="trace-meta mono">{event.type} · +{elapsed(event.time - trace.startedAt)}</div>
      {typeof child === "string" && child && <button class="btn btn-sm" onClick={() => openTrace(child)}>{t("traceOpenSdk")} ↗</button>}
      {event.data.preview && typeof event.data.preview === "string" ? <p class="trace-preview" data-lane={row.lane}>{event.data.preview}</p> : null}
      {error && <p class="notice error" role="alert">{error}</p>}
      {!full && <small class="trace-meta">{t("tracePreview")}</small>}
      <pre class="mono">{content || (full && !error ? t("traceLoading") : JSON.stringify(event.data, null, 2))}</pre>
    </aside>
  );
}

function Timeline({ events, rows, start, end, current, select, t }: {
  events: Event[]; rows: Row[]; start: number; end: number; current?: number; select: (row: Row) => void; t: TranslateFn;
}) {
  const bins = overview(rows, start, end, current);
  const bars = intervals(events, rows, end);
  const duration = Math.max(1, end - start);
  return (
    <section class="trace-timeline" aria-label={t("traceTimeline")}>
      {["Workflow", "Model", "Tools", "Errors"].map(lane => (
        <div class="trace-lane" key={lane} data-lane={lane}>
          <span>{t("trace" + lane)}</span>
          <div class="trace-track">
            {bars.filter(b => b.row.lane === lane).map(({ row, until }) => (
              <button key={"bar" + row.event.cursor} class="trace-span" onClick={() => select(row)}
                title={row.label + " · " + elapsed(until - row.event.time)} aria-pressed={row.event.cursor === current}
                style={{ left: (row.event.time - start) / duration * 100 + "%", width: (until - row.event.time) / duration * 100 + "%" }} />
            ))}
            {bins.filter(bin => bin.row.lane === lane).map(({ row, count, offset }) => (
              <button key={row.event.cursor} class="trace-mark" onClick={() => select(row)}
                aria-pressed={row.event.cursor === current} title={`+${elapsed(row.event.time - start)} · ${row.label} ×${count}`}
                style={{ left: offset * 100 + "%", height: Math.min(17, 8 + Math.log2(count) * 3) + "px" }} />
            ))}
          </div>
        </div>
      ))}
      <div class="trace-axis mono">{[0, 0.25, 0.5, 0.75, 1].map(n => <span key={n}>{elapsed(n * (end - start))}</span>)}</div>
    </section>
  );
}

export function TraceTrajectory(props: Props) {
  const { trace, token, t, lang } = props;
  const [query, setQuery] = useState("");
  const [errors, setErrors] = useState(false);
  const [pinned, setPinned] = useState<number>();
  const [now, setNow] = useState(Date.now());
  const list = useRef<HTMLDivElement>(null);
  const scrollTop = useRef(0);
  const manual = useRef(false);
  const stream = useTraceStream(token, trace.id, t);
  const { events } = stream;
  const last = events.at(-1);
  const running = trace.status === "running" && last?.type !== "run.end";
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  const end = Math.max(last?.time || 0, trace.endedAt ?? (running ? now : trace.startedAt));
  const rows = useMemo(() => trajectory(events, query, errors, t), [events, query, errors, t]);
  const usage = useMemo(() => latestUsage(events), [events]);
  const newest = useMemo(() => events.slice().reverse(), [events]);
  const sdk = newest.find(e => e.type === "plan.sdk" && typeof e.data.traceId === "string")?.data.traceId;
  const phase = newest.find(e => e.type.startsWith("plan.") || e.type === "sdk.activity");
  const failure = newest.find(failed);
  const index = pinned === undefined ? rows.length - 1 : rows.findIndex(row => row.event.cursor === pinned);
  const selected = rows[index];
  const select = (row: Row) => setPinned(row.event.cursor);
  const cursor = selected?.event.cursor;
  // Appending rows must not shift the window while a historical event is pinned.
  const start = useMemo(() => Math.max(0, Math.min(index - 40, rows.length - 100)), [index, cursor, query, errors]);
  useEffect(() => {
    const parent = list.current;
    const item = parent?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!parent || !item) return;
    if (manual.current) { manual.current = false; return; }
    const top = item.offsetTop;
    // Keep following the tail, but never scroll the whole workspace.
    if (pinned === undefined) {
      parent.scrollTop = parent.scrollHeight;
    } else if (top < parent.scrollTop || top + item.offsetHeight > parent.scrollTop + parent.clientHeight) {
      parent.scrollTop = top - parent.clientHeight / 2;
    }
    scrollTop.current = parent.scrollTop;
  }, [cursor, start, pinned === undefined]);
  function pauseOnScroll(element: HTMLDivElement) {
    if (pinned === undefined && element.scrollTop + 1 < scrollTop.current) {
      // Freeze the row window without pulling the viewport back to the tail.
      manual.current = true;
      setPinned(cursor);
    }
    scrollTop.current = element.scrollTop;
  }
  function jump(event: Event) {
    setQuery("");
    setErrors(false);
    setPinned(event.cursor);
  }
  return (
    <>
      {stream.error && <p class="notice error" role="alert">{stream.error}</p>}
      <div class="trace-overview">
        <div class="trace-bar">
          <strong class="mono">{elapsed(end - trace.startedAt)}</strong>
          {phase && <button class="trace-jump" onClick={() => jump(phase)}>{title(phase, t)}</button>}
          {running && last && <span class="trace-meta">{t("traceSince", { time: elapsed(now - last.time) })}</span>}
          {typeof sdk === "string" && <button class="trace-jump trace-right" onClick={() => props.openTrace(sdk)}>{t("traceOpenSdk")} ↗</button>}
        </div>
        <Timeline events={events} rows={rows} start={trace.startedAt} end={end} current={cursor} select={select} t={t} />
        <div class="trace-bar trace-meta">
          <span>{t("traceTokens")}</span>
          {Object.entries({ Input: usage.input, Output: usage.output, Reasoning: usage.reasoning }).map(([kind, count]) => (
            <span key={kind}>{t("trace" + kind)} <b class="mono">{count?.toLocaleString(lang) ?? "—"}</b></span>
          ))}
          {failure && <button class="trace-jump trace-right" data-lane="Errors" onClick={() => jump(failure)}>{t("traceLastError")} · #{failure.seq}</button>}
        </div>
      </div>
      <div class="trace-bar">
        <input class="trace-search" type="search" aria-label={t("traceEventSearch")} placeholder={t("traceEventSearch")}
          value={query} onInput={e => { setQuery(e.currentTarget.value); setPinned(undefined); }} />
        <button class="btn btn-sm" aria-pressed={errors} onClick={() => { setErrors(!errors); setPinned(undefined); }}>{t("traceErrors")}</button>
        <button class="btn btn-sm" disabled={!selected} aria-pressed={pinned === undefined}
          onClick={() => setPinned(pinned === undefined ? cursor : undefined)}>
          {t(pinned !== undefined ? "traceFollow" : running ? "tracePause" : "traceInspect")}
        </button>
      </div>
      <div class="trace-bar trace-meta">
        {t("traceEvents", { count: rows.length })}
        {stream.truncated && <button class="trace-jump" disabled={stream.historyLoading} onClick={() => void stream.older()}>{t("traceOlder")}</button>}
        {selected && <span class="trace-right">{index + 1} / {rows.length}</span>}
        <button class="btn btn-sm" disabled={index <= 0} aria-label={t("tracePrevious")} onClick={() => select(rows[index - 1])}>↑</button>
        <button class="btn btn-sm" disabled={index < 0 || index + 1 >= rows.length} aria-label={t("traceNext")} onClick={() => select(rows[index + 1])}>↓</button>
      </div>
      {stream.loading && <p class="trace-meta">{t("traceLoading")}</p>}
      {!stream.loading && !selected && <p class="trace-meta">{t("traceNoEvents")}</p>}
      {selected && (
        <div class="trace-split">
          <div class="trace-events" ref={list} onScroll={e => pauseOnScroll(e.currentTarget)}>
            {start > 0 && <button class="trace-jump" onClick={() => select(rows[start - 1])}>{t("tracePrevious")}</button>}
            {rows.slice(start, start + 100).map((row, i) => (
              <div key={row.event.cursor}>
                {row.group && (!i || row.group !== rows[start + i - 1].group) && <div class="trace-group">{row.group}</div>}
                <button class="trace-step" data-lane={row.lane} aria-pressed={row.event.cursor === cursor} onClick={() => select(row)}>
                  <span class="mono">+{elapsed(row.event.time - trace.startedAt)}</span>
                  <strong>{row.label}</strong>
                  <span class="mono">#{row.event.seq}</span>
                </button>
              </div>
            ))}
            {start + 100 < rows.length && <button class="trace-jump" onClick={() => select(rows[start + 100])}>{t("traceNext")}</button>}
          </div>
          <Inspector {...props} key={cursor} row={selected} full={pinned !== undefined || !running} />
        </div>
      )}
    </>
  );
}
