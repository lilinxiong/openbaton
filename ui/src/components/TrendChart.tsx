/** @jsxImportSource preact */
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import uPlot from "uplot";

export interface InsightTrendPoint {
  day: string;
  light_runs: number;
  heavy_runs: number;
  light_tokens: number;
  heavy_tokens: number;
  by_mode_runs?: Record<string, number>;
  by_mode_tokens?: Record<string, number>;
  by_mode_models?: Record<string, Array<{ model: string; runs: number; tokens: number }>>;
  by_host_runs?: Record<string, number>;
  by_host_tokens?: Record<string, number>;
  by_model_runs?: Record<string, number>;
  by_model_tokens?: Record<string, number>;
}

export interface TrendSeriesDef {
  key: string;
  label: string;
  color: string;
  source: "mode" | "tier" | "model";
}

export interface TrendChartProps {
  trend: InsightTrendPoint[];
  trendHosts?: string[];
  series: TrendSeriesDef[];
  metric: "dispatches" | "tokens";
  chartType?: "line" | "bar";
  height?: number;
  t: (key: string, vars?: Record<string, string | number>) => string;
}

export interface TooltipHostRow {
  host: string;
  runs: number;
  tokens: number;
  value: number;
  pct: number | null;
}

const EXTRA_HOST_PALETTE = ["#0ea5e9", "#ec4899", "#14b8a6", "#eab308", "#f97316", "#6366f1"];

export function getTrendHostColor(hostKey: string, index: number): string {
  if (hostKey === "agy" || hostKey === "antigravity") return "var(--accent)";
  if (hostKey === "codex") return "var(--success)";
  if (hostKey === "claude") return "var(--warning)";
  if (hostKey === "unknown" || hostKey === "other") return "var(--text-muted)";
  return EXTRA_HOST_PALETTE[index % EXTRA_HOST_PALETTE.length];
}

export function getTrendHostLabel(
  hostKey: string,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  if (hostKey === "agy" || hostKey === "antigravity") return t("insightsHostAgy");
  if (hostKey === "codex") return t("insightsHostCodex");
  if (hostKey === "claude") return "Claude";
  if (!hostKey || hostKey === "unknown") return t("insightsHostUnknown");
  return hostKey;
}

export function getTooltipHostRows(
  pt: InsightTrendPoint | undefined,
  trendHosts: readonly string[] | undefined,
  metric: "dispatches" | "tokens",
): { total: number; rows: TooltipHostRow[] } {
  if (!pt) return { total: 0, rows: [] };
  const runsMap = pt.by_host_runs || {};
  const tokensMap = pt.by_host_tokens || {};
  const hostOrder = Array.isArray(trendHosts) ? trendHosts.filter(Boolean) : [];
  const keySet = new Set<string>(hostOrder);
  for (const k of Object.keys(runsMap)) {
    if (k) keySet.add(k);
  }
  for (const k of Object.keys(tokensMap)) {
    if (k) keySet.add(k);
  }
  if (keySet.size === 0) return { total: 0, rows: [] };

  const allEntries = [...keySet].map((host) => {
    const runs = Math.max(0, Number(runsMap[host] || 0));
    const tokens = Math.max(0, Number(tokensMap[host] || 0));
    const value = metric === "tokens" ? tokens : runs;
    return { host, runs, tokens, value };
  });

  const total = allEntries.reduce((sum, item) => sum + item.value, 0);
  const totalRuns = allEntries.reduce((sum, item) => sum + item.runs, 0);

  let selected: typeof allEntries;
  if (total > 0) {
    selected = allEntries
      .filter((item) => (metric === "tokens" ? item.value > 0 || item.runs > 0 : item.value > 0))
      .sort((a, b) => b.value - a.value || b.runs - a.runs || a.host.localeCompare(b.host));
  } else if (metric === "tokens" && totalRuns > 0) {
    selected = allEntries
      .filter((item) => item.runs > 0)
      .sort((a, b) => b.runs - a.runs || a.host.localeCompare(b.host));
  } else if (hostOrder.length > 0) {
    const orderSet = new Set(hostOrder);
    selected = hostOrder.map((host) => {
      const found = allEntries.find((item) => item.host === host);
      return found || { host, runs: 0, tokens: 0, value: 0 };
    });
    for (const item of allEntries) {
      if (!orderSet.has(item.host)) selected.push(item);
    }
  } else {
    selected = allEntries.sort((a, b) => a.host.localeCompare(b.host));
  }

  return {
    total,
    rows: selected.map((item) => ({
      ...item,
      pct: total > 0 ? Math.round((item.value / total) * 100) : null,
    })),
  };
}

interface HoverState {
  idx: number;
  clientX: number;
  clientY: number;
}

const DEFAULT_LIGHT_TEXT_MUTED = "#7a8396";
const DEFAULT_DARK_TEXT_MUTED = "#7c8699";
const DEFAULT_LIGHT_BORDER = "#dcdfe6";
const DEFAULT_DARK_BORDER = "#2c323d";
const DEFAULT_ACCENT = "#0b63ce";

export function formatCompactTokens(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const num = Number(value);
  if (num >= 1_000_000) return `${Number((num / 1_000_000).toFixed(2))}M`;
  if (num >= 1_000) return `${Number((num / 1_000).toFixed(1))}K`;
  return Math.round(num).toLocaleString();
}

export function getTrendPointValue(
  pt: InsightTrendPoint | undefined,
  def: TrendSeriesDef,
  metric: "dispatches" | "tokens",
): number {
  if (!pt) return 0;
  if (def.source === "model") {
    const map = metric === "tokens" ? pt.by_model_tokens : pt.by_model_runs;
    return Math.max(0, Number(map?.[def.key] || 0));
  }
  if (def.source === "mode") {
    const map = metric === "tokens" ? pt.by_mode_tokens : pt.by_mode_runs;
    return Math.max(0, Number(map?.[def.key] || 0));
  }
  if (def.key === "light") {
    return Math.max(0, metric === "tokens" ? Number(pt.light_tokens || 0) : Number(pt.light_runs || 0));
  }
  return Math.max(0, metric === "tokens" ? Number(pt.heavy_tokens || 0) : Number(pt.heavy_runs || 0));
}

function isDarkThemeActive(): boolean {
  if (typeof document === "undefined") return false;
  const attr = document.documentElement.getAttribute("data-theme");
  if (attr === "dark") return true;
  if (attr === "light") return false;
  return typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: dark)").matches;
}

function resolveCssColor(el: HTMLElement | null, color: string, fallback: string): string {
  const trimmed = color.trim();
  if (!trimmed.startsWith("var(")) return trimmed || fallback;
  const match = /^var\(\s*(--[^,\s)]+)/.exec(trimmed);
  if (!match || typeof getComputedStyle !== "function") return fallback;
  const target = el || document.documentElement;
  const resolved = getComputedStyle(target).getPropertyValue(match[1]).trim();
  return resolved || fallback;
}

function colorWithAlpha(color: string, alpha: number): string {
  const hex = color.trim();
  if (/^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(hex)) {
    const raw = hex.slice(1);
    const full = raw.length === 3 ? raw.split("").map((c) => c + c).join("") : raw;
    const r = parseInt(full.slice(0, 2), 16);
    const g = parseInt(full.slice(2, 4), 16);
    const b = parseInt(full.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(hex);
  if (rgbMatch) {
    return `rgba(${rgbMatch[1]}, ${rgbMatch[2]}, ${rgbMatch[3]}, ${alpha})`;
  }
  return hex;
}

function buildChartSeriesAndData(
  rows: InsightTrendPoint[],
  seriesDefs: TrendSeriesDef[],
  metric: "dispatches" | "tokens",
  chartType: "line" | "bar",
  resolvedColors: string[],
): { data: uPlot.AlignedData; seriesConfig: uPlot.Series[] } {
  const xData = rows.map((_, idx) => idx);
  const splinePaths = uPlot.paths.spline?.();
  const barPaths = uPlot.paths.bars?.({ size: [0.58, 28, 4], radius: 0.14 });

  if (chartType === "bar") {
    // Draw cumulative bars from top-most series down to bottom so stacked segments never mask lower layers.
    const rawPerSeries = seriesDefs.map((def) => rows.map((pt) => getTrendPointValue(pt, def, metric)));
    const cumulative: (number | null)[][] = seriesDefs.map(() => new Array<number | null>(rows.length).fill(null));
    for (let i = 0; i < rows.length; i += 1) {
      let running = 0;
      for (let s = 0; s < seriesDefs.length; s += 1) {
        const val = rawPerSeries[s][i];
        running += val;
        cumulative[s][i] = val > 0 ? running : null;
      }
    }
    const orderedSeriesIdx = seriesDefs.map((_, idx) => idx).reverse();
    const yArrays = orderedSeriesIdx.map((idx) => cumulative[idx]);
    const seriesConfig: uPlot.Series[] = [
      {},
      ...orderedSeriesIdx.map((idx) => {
        const color = resolvedColors[idx];
        return {
          label: seriesDefs[idx].label,
          stroke: color,
          fill: color,
          width: 0,
          paths: barPaths,
          points: { show: false },
        } satisfies uPlot.Series;
      }),
    ];
    return { data: [xData, ...yArrays], seriesConfig };
  }

  const yArrays = seriesDefs.map((def) => rows.map((pt) => getTrendPointValue(pt, def, metric)));
  const seriesConfig: uPlot.Series[] = [
    {},
    ...seriesDefs.map((def, idx) => {
      const color = resolvedColors[idx];
      const hasAny = yArrays[idx].some((v) => v > 0);
      return {
        label: def.label,
        stroke: hasAny ? color : colorWithAlpha(color, 0.35),
        width: hasAny ? 2 : 1.2,
        paths: splinePaths,
        fill: hasAny
          ? (self: uPlot) => {
              const top = self.bbox.top;
              const height = self.bbox.height || 180;
              const grad = self.ctx.createLinearGradient(0, top, 0, top + height);
              grad.addColorStop(0, colorWithAlpha(color, 0.22));
              grad.addColorStop(1, colorWithAlpha(color, 0));
              return grad;
            }
          : undefined,
        points: {
          show: rows.length === 1 && hasAny,
          size: 6,
          fill: color,
          stroke: color,
        },
      } satisfies uPlot.Series;
    }),
  ];

  return { data: [xData, ...yArrays], seriesConfig };
}

export function TrendChart({
  trend,
  trendHosts,
  series,
  metric,
  chartType = "line",
  height = 210,
  t,
}: TrendChartProps) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const plotRef = useRef<HTMLDivElement>(null);
  const chartRef = useRef<uPlot | null>(null);
  const [hover, setHover] = useState<HoverState | null>(null);
  const [themeTick, setThemeTick] = useState(0);

  const lightFallbackLabel = t("insightsLegendLight");
  const heavyFallbackLabel = t("insightsLegendHeavy");
  const activeSeries = useMemo<TrendSeriesDef[]>(
    () =>
      series.length > 0
        ? series
        : [
            { key: "light", label: lightFallbackLabel, color: "var(--success)", source: "tier" },
            { key: "heavy", label: heavyFallbackLabel, color: "var(--accent)", source: "tier" },
          ],
    [series, lightFallbackLabel, heavyFallbackLabel],
  );

  // Watch light/dark theme switches so canvas colors update cleanly.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const observer = new MutationObserver(() => setThemeTick((n) => n + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const onMediaChange = () => setThemeTick((n) => n + 1);
    mq?.addEventListener?.("change", onMediaChange);
    return () => {
      observer.disconnect();
      mq?.removeEventListener?.("change", onMediaChange);
    };
  }, []);

  useEffect(() => {
    const wrapEl = wrapRef.current;
    const plotEl = plotRef.current;
    if (!wrapEl || !plotEl || trend.length === 0) {
      chartRef.current?.destroy();
      chartRef.current = null;
      setHover(null);
      return;
    }

    const dark = isDarkThemeActive();
    const textColor = resolveCssColor(
      wrapEl,
      "var(--text-muted)",
      dark ? DEFAULT_DARK_TEXT_MUTED : DEFAULT_LIGHT_TEXT_MUTED,
    );
    const gridColor = colorWithAlpha(
      resolveCssColor(wrapEl, "var(--border)", dark ? DEFAULT_DARK_BORDER : DEFAULT_LIGHT_BORDER),
      0.7,
    );
    const resolvedColors = activeSeries.map((def) => resolveCssColor(wrapEl, def.color, DEFAULT_ACCENT));
    const { data, seriesConfig } = buildChartSeriesAndData(
      trend,
      activeSeries,
      metric,
      chartType,
      resolvedColors,
    );

    const initialWidth = Math.max(260, Math.floor(wrapEl.clientWidth || 720));
    const labelStep = trend.length <= 10 ? 1 : Math.max(1, Math.ceil(trend.length / 8));

    const opts: uPlot.Options = {
      width: initialWidth,
      height,
      legend: { show: false },
      padding: [12, 14, 4, 4],
      cursor: {
        x: true,
        y: false,
        drag: { x: false, y: false, setScale: false },
        points: {
          show: chartType === "line",
          size: 7,
          width: 2,
        },
      },
      scales: {
        x: {
          time: false,
          range: (_u, min, max) => (min === max ? [min - 0.5, max + 0.5] : [min - 0.25, max + 0.25]),
        },
        y: {
          auto: true,
          range: (_u, _min, max) => [0, max > 0 ? max * 1.12 : 1],
        },
      },
      axes: [
        {
          side: 2,
          stroke: textColor,
          font: '11px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          gap: 6,
          size: 26,
          grid: { show: false },
          ticks: { show: false },
          splits: () => trend.map((_, idx) => idx),
          values: (_u, splits) =>
            splits.map((rawIdx) => {
              const idx = Math.round(rawIdx);
              if (idx < 0 || idx >= trend.length) return "";
              const isVisible = idx % labelStep === 0 || idx === trend.length - 1;
              if (!isVisible) return "";
              const day = String(trend[idx]?.day || "");
              return day.length >= 10 ? day.slice(5, 10) : day;
            }),
        },
        {
          side: 3,
          stroke: textColor,
          font: '10.5px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
          size: 56,
          gap: 8,
          grid: { show: true, stroke: gridColor, width: 1, dash: [2, 3] },
          ticks: { show: false },
          values: (_u, splits) =>
            splits.map((v) => {
              if (v < 0) return "";
              if (metric === "tokens") return formatCompactTokens(v);
              return Number.isInteger(v) ? String(v) : "";
            }),
        },
      ],
      series: seriesConfig,
      hooks: {
        setCursor: [
          (u) => {
            const idx = u.cursor.idx;
            const left = u.cursor.left;
            const top = u.cursor.top;
            if (
              idx === null ||
              idx === undefined ||
              idx < 0 ||
              idx >= trend.length ||
              left === undefined ||
              left < 0 ||
              top === undefined ||
              top < 0
            ) {
              setHover(null);
              return;
            }
            const rect = u.over.getBoundingClientRect();
            setHover({
              idx,
              clientX: rect.left + left,
              clientY: rect.top + top,
            });
          },
        ],
      },
    };

    plotEl.innerHTML = "";
    const chart = new uPlot(opts, data, plotEl);
    chartRef.current = chart;

    const onLeave = () => setHover(null);
    chart.over.addEventListener("mouseleave", onLeave);

    const resizeObserver = new ResizeObserver((entries) => {
      const nextWidth = Math.floor(entries[0]?.contentRect.width || wrapEl.clientWidth || 0);
      if (nextWidth > 0 && chartRef.current) {
        chartRef.current.setSize({ width: Math.max(260, nextWidth), height });
      }
    });
    resizeObserver.observe(wrapEl);

    return () => {
      resizeObserver.disconnect();
      chart.over.removeEventListener("mouseleave", onLeave);
      chart.destroy();
      chartRef.current = null;
      setHover(null);
    };
  }, [trend, activeSeries, metric, chartType, height, themeTick]);

  if (trend.length === 0) {
    return <div class="insights-empty">{t("insightsNoData")}</div>;
  }

  const hoveredPoint = hover ? trend[hover.idx] : undefined;
  const hostBreakdown = getTooltipHostRows(hoveredPoint, trendHosts, metric);
  const tooltipRows = hoveredPoint
    ? activeSeries.map((def) => {
        const val = getTrendPointValue(hoveredPoint, def, metric);
        const rawModels = def.source === "mode" ? hoveredPoint.by_mode_models?.[def.key] : undefined;
        const models = Array.isArray(rawModels)
          ? rawModels.slice(0, 4).map((m) => ({
              model: m.model,
              val: metric === "tokens" ? Number(m.tokens || 0) : Number(m.runs || 0),
            }))
          : [];
        return { def, val, models };
      })
    : [];
  const tooltipTotal = tooltipRows.reduce((sum, row) => sum + row.val, 0);
  const formatVal = (val: number) =>
    metric === "tokens" ? `${formatCompactTokens(val)} tok` : String(Math.round(val));

  const tooltipStyle = (() => {
    if (!hover || typeof window === "undefined") return undefined;
    const vw = window.innerWidth || 1024;
    const vh = window.innerHeight || 740;
    const estW = 280;
    const estH = 260;
    const left = hover.clientX + 16 + estW > vw - 12 ? Math.max(12, hover.clientX - estW - 14) : hover.clientX + 16;
    const top = hover.clientY + 12 + estH > vh - 12 ? Math.max(12, vh - estH - 12) : Math.max(12, hover.clientY - 16);
    return { left: `${left}px`, top: `${top}px` };
  })();

  return (
    <div
      class="insights-chart-wrap"
      ref={wrapRef}
      role="img"
      aria-label={t("insightsTrendTitle")}
    >
      <div ref={plotRef} style={{ width: "100%", minHeight: `${height}px` }} />
      {hover && hoveredPoint && (
        <div
          class="insights-chart-tooltip visible"
          style={tooltipStyle}
        >
          <div class="insights-chart-tooltip-day">
            <span>{hoveredPoint.day}</span>
            <span>{`${t("insightsTrendTotal")}: ${formatVal(tooltipTotal)}`}</span>
          </div>
          {hostBreakdown.rows.length > 0 && (
            <div
              style={{
                marginBottom: "5px",
                paddingBottom: "5px",
                borderBottom: "1px solid var(--border)",
              }}
            >
              {hostBreakdown.rows.map((row, idx) => {
                const hostColor = getTrendHostColor(row.host, idx);
                const hostLabel = getTrendHostLabel(row.host, t);
                const pctStr = row.pct !== null ? ` (${row.pct}%)` : "";
                const valText =
                  metric === "tokens"
                    ? row.runs > 0
                      ? `${formatCompactTokens(row.tokens)} · ${t("insightsRunsCount", { count: row.runs })}${pctStr}`
                      : `${formatCompactTokens(row.tokens)}${pctStr}`
                    : `${Math.round(row.runs)}${pctStr}`;
                return (
                  <div class="insights-chart-tooltip-row" key={row.host}>
                    <span>
                      <span
                        class="insights-legend-dot"
                        style={{ background: hostColor, marginRight: "5px" }}
                      />
                      {hostLabel}
                    </span>
                    <strong>{valText}</strong>
                  </div>
                );
              })}
            </div>
          )}
          {tooltipRows.map(({ def, val, models }) => {
            const pct = tooltipTotal > 0 ? ` (${Math.round((val / tooltipTotal) * 100)}%)` : "";
            return (
              <div key={def.key}>
                <div class="insights-chart-tooltip-row">
                  <span>
                    <span
                      class="insights-legend-dot"
                      style={{ background: def.color, marginRight: "5px" }}
                    />
                    {def.label}
                  </span>
                  <strong>{`${formatVal(val)}${pct}`}</strong>
                </div>
                {val > 0 && models.length > 0 && (
                  <div class="insights-chart-tooltip-models">
                    {models.map((m) => (
                      <div class="insights-chart-tooltip-model" key={m.model}>
                        <span class="mono">{m.model}</span>
                        <span>{formatVal(m.val)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export default TrendChart;
