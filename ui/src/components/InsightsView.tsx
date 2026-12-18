import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  fetchInsights,
  INSIGHTS_FETCH_TIMEOUT_MS,
  RETURN_REFRESH_MIN_GAP_MS,
  shouldRefreshOnReturn,
} from "../api";
import { formatFetchedAt } from "../i18n";
import TrendChart, { type TrendSeriesDef } from "./TrendChart";
import {
  DIST_DEFAULT_LIMIT,
  getDistColor,
  normalizePageSize,
  normalizeRefreshSec,
  resolveTrendSeries,
  type InsightDistItem,
  type InsightsHostFilter,
  type InsightsRange,
  type InsightsReport,
} from "./insights/insightsHelpers";
import { InsightsDistributionCard } from "./insights/InsightsDistributionCard";
import { InsightsKpiGrid } from "./insights/InsightsKpiGrid";
import { InsightsRunsTable } from "./insights/InsightsRunsTable";

export interface InsightsViewProps {
  lang: "zh-CN" | "en";
  t: (key: string, vars?: Record<string, string | number>) => string;
  token: string;
  initialRefreshSec: number;
  initialPageSize: number;
  onPrefsChange: (patch: { insightsRefreshSec?: number; insightsPageSize?: number }) => void;
  onJumpToWorkspace?: (host: string) => void;
  onBanner?: (type: "info" | "success" | "error", text: string) => void;
}

export function InsightsView({
  lang,
  t,
  token,
  initialRefreshSec,
  initialPageSize,
  onPrefsChange,
  onJumpToWorkspace,
  onBanner,
}: InsightsViewProps) {
  const [host, setHost] = useState<InsightsHostFilter>("all");
  const [range, setRange] = useState<InsightsRange>("7d");
  const [refreshSec, setRefreshSec] = useState<number>(() => normalizeRefreshSec(initialRefreshSec));
  const [pageSize, setPageSize] = useState<number>(() => normalizePageSize(initialPageSize));
  const [page, setPage] = useState<number>(1);
  const [trendMetric, setTrendMetric] = useState<"dispatches" | "tokens">("tokens");
  const [trendChartType, setTrendChartType] = useState<"line" | "bar">("line");
  const [modelViewType, setModelViewType] = useState<"line" | "list">("line");
  const [distExpanded, setDistExpanded] = useState<boolean>(false);
  const [expandedRuns, setExpandedRuns] = useState<Record<string, boolean>>({});
  const [report, setReport] = useState<InsightsReport | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const cacheRef = useRef<Record<string, InsightsReport>>({});
  const activeKeyRef = useRef<string>(`${range}|${host}`);
  const requestSeqRef = useRef<number>(0);
  const loadingRef = useRef<boolean>(false);
  const lastLoadedAtRef = useRef<number>(0);
  const onBannerRef = useRef(onBanner);
  const tRef = useRef(t);
  onBannerRef.current = onBanner;
  tRef.current = t;

  useEffect(() => {
    setRefreshSec(normalizeRefreshSec(initialRefreshSec));
  }, [initialRefreshSec]);

  useEffect(() => {
    setPageSize(normalizePageSize(initialPageSize));
  }, [initialPageSize]);

  const loadInsights = useCallback(
    async (
      nextRange: InsightsRange,
      nextHost: InsightsHostFilter,
      opts: { force?: boolean; silent?: boolean } = {},
    ) => {
      const key = `${nextRange}|${nextHost}`;
      activeKeyRef.current = key;

      if (!opts.force && cacheRef.current[key]) {
        const cached = cacheRef.current[key];
        setReport(cached);
        setError(null);
        if (!cached.usage_available) {
          setTrendMetric("dispatches");
        }
        return;
      }

      if (opts.force) {
        cacheRef.current = {};
      }

      const seq = ++requestSeqRef.current;
      loadingRef.current = true;
      setLoading(true);
      if (!opts.silent) setError(null);

      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), INSIGHTS_FETCH_TIMEOUT_MS);
      try {
        const data = await fetchInsights<InsightsReport>(token, nextRange, nextHost, {
          cache: "no-store",
          signal: controller.signal,
        });
        cacheRef.current[key] = data;
        if (activeKeyRef.current === key && requestSeqRef.current === seq) {
          lastLoadedAtRef.current = Date.now();
          setReport(data);
          setError(null);
          if (!data.usage_available) {
            setTrendMetric("dispatches");
          }
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (activeKeyRef.current === key && requestSeqRef.current === seq) {
          if (opts.silent) {
            console.warn("[insights] background refresh failed", msg);
          } else {
            setError(msg);
            onBannerRef.current?.("error", tRef.current("insightsLoadError", { err: msg }));
          }
        }
      } finally {
        window.clearTimeout(timeoutId);
        if (requestSeqRef.current === seq) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    },
    [token],
  );

  useEffect(() => {
    void loadInsights(range, host);
  }, [range, host, loadInsights]);

  useEffect(() => {
    if (refreshSec <= 0) return;
    const requestReturnRefresh = () => {
      if (
        !shouldRefreshOnReturn({
          refreshSec,
          now: Date.now(),
          lastLoadedAt: lastLoadedAtRef.current,
          loading: loadingRef.current,
          hidden: document.visibilityState === "hidden",
          minGapMs: RETURN_REFRESH_MIN_GAP_MS,
        })
      ) {
        return;
      }
      void loadInsights(range, host, { force: true, silent: true });
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        requestReturnRefresh();
      }
    };
    const onFocus = () => requestReturnRefresh();
    const onWindowShown = () => requestReturnRefresh();

    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("focus", onFocus);
    window.addEventListener("openbaton:window-shown", onWindowShown);
    const timer = window.setInterval(() => {
      if (!loadingRef.current && document.visibilityState !== "hidden") {
        void loadInsights(range, host, { force: true, silent: true });
      }
    }, refreshSec * 1000);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("openbaton:window-shown", onWindowShown);
      window.clearInterval(timer);
    };
  }, [refreshSec, range, host, loadInsights]);

  const usageAvailable = Boolean(report?.usage_available);
  const activeTrendMetric = trendMetric === "tokens" && usageAvailable ? "tokens" : "dispatches";

  const kpis = report?.kpis || {
    total_dispatches: 0,
    offload_pct: 0,
    avg_brief_chars: null,
    total_tokens: null,
    worker_tokens: null,
    cached_tokens: null,
    cache_hit_pct: null,
    accepted_rate_pct: null,
    est_saved_pct: null,
    est_saved_usd: null,
  };

  const runs = Array.isArray(report?.runs) ? report.runs : [];
  const hasModelDist = Array.isArray(report?.distribution?.by_model) && report.distribution.by_model.length > 0;
  const distMode: "model" | "tier" = hasModelDist ? "model" : "tier";
  const distItems: InsightDistItem[] = hasModelDist
    ? report?.distribution?.by_model || []
    : report?.distribution?.by_tier || [];

  const topModelSeries = useMemo<TrendSeriesDef[]>(() => {
    if (!hasModelDist) return [];
    return distItems.slice(0, DIST_DEFAULT_LIMIT).map((it, idx) => ({
      key: it.key,
      label: it.key,
      color: getDistColor("model", it.key, idx),
      source: "model",
    }));
  }, [hasModelDist, distItems]);

  const trendSeries = useMemo(() => resolveTrendSeries(report, t), [report, t]);

  const totalPages = Math.max(1, Math.ceil(runs.length / pageSize));
  const currentPage = Math.max(1, Math.min(totalPages, page));
  const pageStart = (currentPage - 1) * pageSize;
  const pagedRuns = runs.slice(pageStart, pageStart + pageSize);
  const showHostBadge = host === "all";

  const refreshOptions = [
    { val: 0, label: t("insightsAutoRefreshOff") },
    { val: 15, label: t("insightsAutoRefreshEvery", { label: "15s" }) },
    { val: 30, label: t("insightsAutoRefreshEvery", { label: "30s" }) },
    { val: 60, label: t("insightsAutoRefreshEvery", { label: "1m" }) },
    { val: 300, label: t("insightsAutoRefreshEvery", { label: "5m" }) },
  ];

  const handleHostChange = (nextHost: InsightsHostFilter) => {
    if (nextHost === host) return;
    setHost(nextHost);
    setPage(1);
  };

  const handleRangeChange = (nextRange: InsightsRange) => {
    if (nextRange === range) return;
    setRange(nextRange);
    setPage(1);
  };

  const handleRefreshIntervalChange = (nextVal: number) => {
    const normalized = normalizeRefreshSec(nextVal);
    setRefreshSec(normalized);
    onPrefsChange({ insightsRefreshSec: normalized });
  };

  const handlePageSizeChange = (nextSize: number) => {
    const normalized = normalizePageSize(nextSize);
    setPageSize(normalized);
    setPage(1);
    onPrefsChange({ insightsPageSize: normalized });
  };

  const toggleRun = (runId: string) => {
    setExpandedRuns((prev) => ({ ...prev, [runId]: !prev[runId] }));
  };

  const hint = report?.tuning_hint;

  return (
    <div class="content-container" id="insights-view">
      <div class="card">
        <div class="card-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 class="card-title">{t("insightsTitle")}</h2>
            <div class="card-subtitle">
              {t("insightsSubtitle")}
              {report?.generated_at ? ` · ${t("insightsUpdatedAt", { time: formatFetchedAt(report.generated_at, lang) })}` : ""}
            </div>
          </div>
          <div class="insights-toolbar">
            <div class="segmented" role="group" aria-label="Host filter">
              {(["all", "codex", "agy"] as const).map((h) => (
                <button
                  key={h}
                  type="button"
                  data-insights-host={h}
                  class={host === h ? "active" : ""}
                  onClick={() => handleHostChange(h)}
                >
                  {t(h === "all" ? "insightsHostAll" : h === "codex" ? "insightsHostCodex" : "insightsHostAgy")}
                </button>
              ))}
            </div>
            <div class="segmented" role="group" aria-label="Time range">
              {(["7d", "30d"] as const).map((r) => (
                <button
                  key={r}
                  type="button"
                  data-insights-range={r}
                  class={range === r ? "active" : ""}
                  onClick={() => handleRangeChange(r)}
                >
                  {t(r === "7d" ? "insightsRange7d" : "insightsRange30d")}
                </button>
              ))}
            </div>
            <select
              id="insights-refresh-select"
              class="insights-inline-select"
              aria-label="Auto refresh interval"
              value={String(refreshSec)}
              onChange={(e) => handleRefreshIntervalChange(Number((e.currentTarget as HTMLSelectElement).value))}
            >
              {refreshOptions.map((opt) => (
                <option key={opt.val} value={String(opt.val)}>
                  {opt.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              class="btn btn-sm"
              id="btn-insights-refresh"
              disabled={loading}
              onClick={() => void loadInsights(range, host, { force: true })}
            >
              {loading ? t("insightsRefreshing") : t("insightsRefresh")}
            </button>
          </div>
        </div>
        {error && (
          <div class="notice error" style={{ marginTop: "12px" }}>
            <span>{t("insightsLoadError", { err: error })}</span>
            <button
              type="button"
              class="btn btn-sm"
              id="btn-insights-retry"
              onClick={() => void loadInsights(range, host, { force: true })}
            >
              {t("insightsRetry")}
            </button>
          </div>
        )}
      </div>

      {!report && loading ? (
        <div class="card">
          <div class="insights-empty">{t("insightsRefreshing")}</div>
        </div>
      ) : (
        <>
          <InsightsKpiGrid
            kpis={kpis}
            runsCount={runs.length}
            usageAvailable={usageAvailable}
            t={t}
          />

          {hint && (
            <div class="notice info insights-tuning-banner" id="insights-tuning-banner">
              <span>
                {t("insightsTuningTip", {
                  host: hint.host,
                  mode: hint.work_mode,
                  rate: Math.round(Number(hint.retry_rate_pct || 0)),
                  count: Number(hint.sample_count || 0),
                })}
              </span>
              {onJumpToWorkspace && (
                <button
                  type="button"
                  class="btn btn-sm"
                  data-insights-goto-host={hint.host}
                  onClick={() => onJumpToWorkspace(hint.host)}
                >
                  {t("insightsConfigureHost", { host: hint.host })}
                </button>
              )}
            </div>
          )}

          <InsightsDistributionCard
            hasModelDist={hasModelDist}
            distMode={distMode}
            distItems={distItems}
            topModelSeries={topModelSeries}
            trend={report?.trend || []}
            usageAvailable={usageAvailable}
            modelViewType={modelViewType}
            distExpanded={distExpanded}
            t={t}
            onModelViewTypeChange={setModelViewType}
            onToggleDistExpanded={() => setDistExpanded((v) => !v)}
          />

          <div class="card">
            <div class="card-header">
              <div>
                <h3 class="card-title">{t("insightsTrendTitle")}</h3>
                <div class="card-subtitle">{t("insightsTrendSubtitle")}</div>
              </div>
              <div class="insights-toolbar">
                <div class="segmented" role="group" aria-label="Chart type">
                  <button
                    type="button"
                    data-insights-chart-type="line"
                    class={trendChartType === "line" ? "active" : ""}
                    onClick={() => setTrendChartType("line")}
                  >
                    {t("insightsChartLine")}
                  </button>
                  <button
                    type="button"
                    data-insights-chart-type="bar"
                    class={trendChartType === "bar" ? "active" : ""}
                    onClick={() => setTrendChartType("bar")}
                  >
                    {t("insightsChartBar")}
                  </button>
                </div>
                <div class="segmented" role="group" aria-label={t("insightsTrendTitle")}>
                  <button
                    type="button"
                    data-insights-metric="dispatches"
                    class={activeTrendMetric === "dispatches" ? "active" : ""}
                    onClick={() => setTrendMetric("dispatches")}
                  >
                    {t("insightsMetricDispatches")}
                  </button>
                  <button
                    type="button"
                    data-insights-metric="tokens"
                    class={activeTrendMetric === "tokens" ? "active" : ""}
                    disabled={!usageAvailable}
                    title={usageAvailable ? undefined : t("insightsTokensDisabledTip")}
                    onClick={() => {
                      if (usageAvailable) setTrendMetric("tokens");
                    }}
                  >
                    {t("insightsMetricTokens")}
                  </button>
                </div>
              </div>
            </div>

            <div class="insights-chart-legend">
              {trendSeries.map((def) => (
                <span key={def.key} class="insights-legend-title">
                  <span class="insights-legend-dot" style={{ background: def.color }} />
                  {def.label}
                </span>
              ))}
              {!usageAvailable && <span class="field-hint">{t("insightsTokensDisabledTip")}</span>}
            </div>

            <TrendChart
              trend={report?.trend || []}
              trendHosts={report?.trend_hosts}
              series={trendSeries}
              metric={activeTrendMetric}
              chartType={trendChartType}
              t={t}
            />
          </div>

          <InsightsRunsTable
            runs={runs}
            pagedRuns={pagedRuns}
            pageStart={pageStart}
            currentPage={currentPage}
            totalPages={totalPages}
            pageSize={pageSize}
            showHostBadge={showHostBadge}
            expandedRuns={expandedRuns}
            lang={lang}
            t={t}
            onToggleRun={toggleRun}
            onPageChange={setPage}
            onPageSizeChange={handlePageSizeChange}
          />
        </>
      )}
    </div>
  );
}

export default InsightsView;
