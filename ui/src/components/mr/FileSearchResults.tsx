/** @jsxImportSource preact */
import { Virtualizer, elementScroll, observeElementOffset, observeElementRect } from "@tanstack/virtual-core";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import type { getFileSearchMetadata } from "./fileSearch";
import type { TranslateFn } from "../../types";

export interface SearchRow {
  path: string;
  title: string;
  detail: string;
  metadata?: ReturnType<typeof getFileSearchMetadata>;
  titleMatches?: readonly number[];
  detailMatches?: readonly number[];
  onSelect: () => void;
}

export function HighlightedText({ text, indexes = [] }: { text: string; indexes?: readonly number[] }) {
  const hits = new Set(indexes);
  const segments: { text: string; matched: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const matched = hits.has(i);
    const last = segments[segments.length - 1];
    if (last?.matched === matched) last.text += text[i];
    else segments.push({ text: text[i], matched });
  }
  return <>{segments.map((segment, i) => segment.matched
    ? <mark key={i}>{segment.text}</mark>
    : segment.text)}</>;
}

const ROW_HEIGHT = 44;
const OVERSCAN = 5;

export function FileSearchResults({ rows, activeIndex, onActivate, searching, t }: {
  rows: readonly SearchRow[];
  activeIndex: number;
  onActivate: (index: number) => void;
  searching: boolean;
  t: TranslateFn;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [, rerender] = useState(0);
  const options = {
    count: rows.length,
    getScrollElement: () => ref.current,
    estimateSize: () => ROW_HEIGHT,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset,
    overscan: OVERSCAN,
    onChange: () => rerender(n => n + 1),
  };
  const [virtualizer] = useState(() => new Virtualizer<HTMLDivElement, HTMLButtonElement>(options));
  virtualizer.setOptions(options);
  useLayoutEffect(() => virtualizer._didMount(), [virtualizer]);
  useLayoutEffect(() => virtualizer._willUpdate());
  useLayoutEffect(() => {
    if (rows.length) virtualizer.scrollToIndex(activeIndex, { align: "auto" });
  }, [activeIndex, rows]);
  return <div class="mr-file-list mr-search-results" ref={ref} role="listbox"
    aria-label={t("mrSearchResults")}>
    {rows.length === 0 && <div class="mr-file-empty">
      {searching ? t("mrSearchSearching") : t("mrFilesEmpty")}
    </div>}
    <div style={{ position: "relative", height: virtualizer.getTotalSize(), flexShrink: 0 }}>
      {virtualizer.getVirtualItems().map(item => { const row = rows[item.index]; return <button
        type="button" key={item.key} role="option" aria-selected={item.index === activeIndex}
        class={`mr-search-result ${item.index === activeIndex ? "active" : ""}`}
        title={row.metadata?.tooltip ?? row.path} style={{ top: item.start }}
        onMouseDown={e => e.preventDefault()}
        onMouseMove={() => onActivate(item.index)}
        onClick={row.onSelect}>
        <span class="mr-search-result-heading">
          {row.metadata && <span class={`mr-status-badge mr-status-${row.metadata.status.toLowerCase()}`}>{row.metadata.status}</span>}
          <span class="mr-search-result-title mono"><HighlightedText text={row.title} indexes={row.titleMatches} /></span>
          {row.metadata && <span class="mr-churn mono">
            {row.metadata.plus !== undefined && <span class="mr-churn-plus">+{row.metadata.plus}</span>}
            {row.metadata.minus !== undefined && <span class="mr-churn-minus">−{row.metadata.minus}</span>}
          </span>}
        </span>
        <span class="mr-search-result-detail mono"><HighlightedText text={row.detail} indexes={row.detailMatches} /></span>
      </button>; })}
    </div>
  </div>;
}
