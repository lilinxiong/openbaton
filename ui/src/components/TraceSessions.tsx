import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { TraceSummary } from "../api/traces.js";
import type { TranslateFn, UiLang } from "../types";
import { groupTraceSessions, traceSessionTime, traceSessionTitle, traceSessionStatus, type TraceSessionGroup } from "./TraceSessionsModel.js";

interface Props {
  traces: TraceSummary[];
  selectedId: string;
  query: string;
  loading: boolean;
  lang: UiLang;
  t: TranslateFn;
  onQuery: (query: string) => void;
  onSelect: (id: string) => void;
}

export function TraceSessions({ traces, selectedId, query, loading, lang, t, onQuery, onSelect }: Props) {
  const groups = useMemo(() => groupTraceSessions(traces, lang, t), [traces, lang, t]);
  const [overrides, setOverrides] = useState<Record<string, boolean>>({});
  const selectedRow = useRef<HTMLButtonElement>(null);
  const searching = !!query.trim();
  useEffect(() => {
    setOverrides(current => {
      const expanded = { ...current };
      function openPath(group: TraceSessionGroup) {
        if (!group.ids.includes(selectedId)) return;
        delete expanded[group.key];
        group.groups.forEach(openPath);
      }
      groups.forEach(openPath);
      return expanded;
    });
  }, [selectedId]);
  useEffect(() => {
    if (searching) selectedRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [query, selectedId]);

  function renderGroup(group: TraceSessionGroup, depth: number) {
    const open = overrides[group.key] ?? (searching || group.ids.includes(selectedId));
    return <div key={group.key} class={`trace-session-group trace-session-depth-${depth}`}>
      <button type="button" class="trace-session-toggle" aria-expanded={open}
        onClick={() => setOverrides(current => ({ ...current, [group.key]: !open }))}>
        <span class="trace-session-chevron" aria-hidden="true" />
        <span class="trace-session-label" title={group.label}>{group.label}</span>
        <span class="trace-session-count">{group.count}</span>
      </button>
      {open && <div class="trace-session-children">
        {group.groups.map(child => renderGroup(child, depth + 1))}
        {group.traces.map(trace => {
          const title = traceSessionTitle(trace, t);
          return <button key={trace.id} class="trace-row" ref={trace.id === selectedId ? selectedRow : undefined}
            aria-pressed={trace.id === selectedId} onClick={() => onSelect(trace.id)} title={title}>
            <strong>{title}</strong>
            <span class="trace-meta"><i class="trace-dot" data-status={trace.status} />{traceSessionTime(trace, lang)} · {traceSessionStatus(trace, t)}</span>
          </button>;
        })}
      </div>}
    </div>;
  }

  return <section class="trace-sessions" aria-label={t("traceSessions")}>
    <input class="trace-search" type="search" aria-label={t("traceSearch")} placeholder={t("traceSearch")}
      value={query} onInput={e => { setOverrides({}); onQuery(e.currentTarget.value); }} />
    <div class="trace-list">
      {loading && <p class="trace-meta">{t("traceLoading")}</p>}
      {!loading && !groups.length && <p class="trace-meta">{t("traceEmpty")}</p>}
      {groups.map(group => renderGroup(group, 0))}
    </div>
  </section>;
}
