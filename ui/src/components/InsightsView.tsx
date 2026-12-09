import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  INSIGHTS_FETCH_TIMEOUT_MS,
  RETURN_REFRESH_MIN_GAP_MS,
  shouldRefreshOnReturn,
} from "../api";
import TrendChart, {
  formatCompactTokens,
  type InsightTrendPoint,
  type TrendSeriesDef,
} from "./TrendChart";

type ModelTier = "light" | "balanced" | "flagship";
type InsightsRange = "7d" | "30d" | "all";
type InsightsHostFilter = "all" | "codex" | "agy" | (string & {});
type TrendDimension = "mode" | "host" | "agent";

interface TokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

interface EquivalentSaving {
  actual_usd: number | null;
  baseline_usd: number | null;
  saved_usd: number | null;
  saved_pct: number | null;
  baseline_model: string | null;
}

interface InsightTask {
  id: string;
  role: "root" | "worker";
  model: string;
  tier: ModelTier;
  effort: string | null;
  status: "completed" | "retry" | "failed" | "unknown";
  note: string;
  usage: TokenUsage | null;
  agent_name?: string | null;
  work_mode?: string | null;
  timestamp?: string | null;
}

interface InsightRun {
  id: string;
  timestamp: string;
  host: string;
  cwd: string | null;
  title: string;
  source: "baton+host" | "host-session" | "baton-dispatch";
  work_mode: string | null;
  root_model: string | null;
  worker_model: string;
  worker_tier: ModelTier;
  effort: string | null;
  brief_chars: number | null;
  accepted: boolean;
  retries: number;
  elapsed_ms: number | null;
  usage: TokenUsage | null;
  worker_usage: TokenUsage | null;
  saving: EquivalentSaving;
  tasks: InsightTask[];
}

interface InsightDistItem {
  key: string;
  runs: number;
  tokens: number;
  pct: number;
}

interface InsightTuningHint {
  host: string;
  work_mode: string;
  retry_rate_pct: number;
  sample_count: number;
}

interface InsightsReport {
  generated_at: string;
  range: InsightsRange;
  host: InsightsHostFilter;
  usage_available: boolean;
  hosts_with_usage: string[];
  kpis: {
    total_dispatches: number;
    offload_pct: number;
    avg_brief_chars: number | null;
    total_tokens: number | null;
    worker_tokens: number | null;
    cached_tokens: number | null;
    cache_hit_pct: number | null;
    accepted_rate_pct: number | null;
    est_saved_pct: number | null;
    est_saved_usd: number | null;
  };
  tuning_hint: InsightTuningHint | null;
  distribution: {
    by_tier: InsightDistItem[];
    by_mode: InsightDistItem[];
    by_model?: InsightDistItem[];
  };
  trend_modes?: string[];
  trend_hosts?: string[];
  trend_agents?: string[];
  trend: InsightTrendPoint[];
  runs: InsightRun[];
}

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

const ALLOWED_PAGE_SIZES = [5, 10, 20, 50] as const;
const DIST_DEFAULT_LIMIT = 6;
const MODEL_PALETTE = [
  "var(--accent)",
  "var(--success)",
  "var(--chart-purple)",
  "var(--warning)",
  "#0ea5e9",
  "#ec4899",
  "#14b8a6",
  "var(--text-muted)",
];
const EXTRA_MODE_PALETTE = ["#0ea5e9", "#ec4899", "#14b8a6", "#eab308", "#f97316", "#6366f1"];

function normalizePageSize(raw: number): number {
  const num = Number(raw);
  return (ALLOWED_PAGE_SIZES as readonly number[]).includes(num) ? num : 10;
}

function normalizeRefreshSec(raw: number): number {
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const num = Number(value);
  if (num >= 100) return `$${num.toFixed(0)}`;
  if (num >= 1) return `$${num.toFixed(2)}`;
  if (num > 0) return `$${num.toFixed(3)}`;
  return "$0.00";
}

function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "";
  const num = Number(ms);
  if (num < 1000) return `${Math.round(num)}ms`;
  if (num < 60_000) return `${Number((num / 1000).toFixed(1))}s`;
  return `${Math.floor(num / 60_000)}m ${Math.round((num % 60_000) / 1000)}s`;
}

function formatFetchedAt(raw: string | null | undefined, lang: "zh-CN" | "en"): string {
  if (!raw) return "";
  const d = new Date(raw);
  if (Number.isNaN(d.getTime())) return String(raw);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return d.toLocaleTimeString(lang === "en" ? "en-US" : "zh-CN", { hour12: false });
  }
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

function computeCacheHitPct(usage: TokenUsage | null | undefined): number | null {
  if (!usage || !Number.isFinite(Number(usage.input_tokens)) || Number(usage.input_tokens) <= 0) {
    return null;
  }
  const cached = Number(usage.cached_input_tokens || 0);
  const input = Number(usage.input_tokens);
  return Math.max(0, Math.min(100, Math.round((cached / input) * 100)));
}

function formatPctLabel(pct: number): string {
  return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

function getDistColor(mode: "model" | "tier" | "mode", key: string, index: number): string {
  if (mode === "model") return MODEL_PALETTE[index % MODEL_PALETTE.length];
  if (mode === "tier") {
    if (key === "light") return "var(--success)";
    if (key === "balanced") return "var(--accent)";
    if (key === "flagship") return "var(--warning)";
    return "var(--text-muted)";
  }
  if (key === "execution") return "var(--success)";
  if (key === "implementation") return "var(--accent)";
  if (key === "investigation") return "var(--chart-purple)";
  if (key === "review") return "var(--warning)";
  return "var(--text-muted)";
}

function getDistLabel(
  t: InsightsViewProps["t"],
  mode: "model" | "tier" | "mode",
  key: string,
): string {
  if (mode === "model") return key || "unknown";
  if (mode === "tier") {
    if (key === "light") return t("insightsTierLight");
    if (key === "balanced") return t("insightsTierBalanced");
    if (key === "flagship") return t("insightsTierFlagship");
    return key;
  }
  if (key === "execution") return t("insightsModeExecution");
  if (key === "implementation") return t("insightsModeImplementation");
  if (key === "investigation") return t("insightsModeInvestigation");
  if (key === "review") return t("insightsModeReview");
  return !key || key === "unknown" || key === "unspecified" ? t("insightsModeUnknown") : key;
}

function getTrendSeriesColor(modeKey: string, index: number): string {
  if (modeKey === "execution" || modeKey === "light") return "var(--success)";
  if (modeKey === "implementation" || modeKey === "heavy") return "var(--accent)";
  if (modeKey === "investigation") return "var(--chart-purple)";
  if (modeKey === "review") return "var(--warning)";
  if (modeKey === "other") return "var(--text-muted)";
  return EXTRA_MODE_PALETTE[index % EXTRA_MODE_PALETTE.length];
}

const AGENT_PALETTE = [
  "var(--accent)",
  "var(--success)",
  "var(--chart-purple)",
  "var(--warning)",
  "#0ea5e9",
  "#ec4899",
  "#14b8a6",
];

function getTrendHostColor(hostKey: string, index: number): string {
  if (hostKey === "agy" || hostKey === "antigravity") return "var(--accent)";
  if (hostKey === "codex") return "var(--success)";
  if (hostKey === "claude") return "var(--warning)";
  if (hostKey === "unknown" || hostKey === "other") return "var(--text-muted)";
  return EXTRA_MODE_PALETTE[index % EXTRA_MODE_PALETTE.length];
}

function getTrendHostLabel(hostKey: string, t: InsightsViewProps["t"]): string {
  if (hostKey === "agy" || hostKey === "antigravity") return t("insightsHostAgy");
  if (hostKey === "codex") return t("insightsHostCodex");
  if (hostKey === "claude") return "Claude";
  if (!hostKey || hostKey === "unknown") return t("insightsHostUnknown");
  return hostKey;
}

function getTrendAgentColor(agentKey: string, index: number): string {
  if (agentKey === "other") return "var(--text-muted)";
  if (agentKey === "unnamed") return "#94a3b8";
  return AGENT_PALETTE[index % AGENT_PALETTE.length];
}

function getTrendAgentLabel(agentKey: string, t: InsightsViewProps["t"]): string {
  if (!agentKey || agentKey === "unnamed") return t("insightsAgentUnnamed");
  if (agentKey === "other") return t("insightsAgentOther");
  return agentKey;
}

function collectTrendKeys(
  report: InsightsReport | null,
  explicitKeys: string[] | undefined,
  runSelector: (pt: InsightTrendPoint) => Record<string, number> | undefined,
  tokenSelector: (pt: InsightTrendPoint) => Record<string, number> | undefined,
): string[] {
  if (Array.isArray(explicitKeys) && explicitKeys.length > 0) {
    return explicitKeys.filter(Boolean);
  }
  const seen = new Set<string>();
  for (const pt of report?.trend || []) {
    for (const map of [runSelector(pt), tokenSelector(pt)]) {
      if (!map) continue;
      for (const k of Object.keys(map)) {
        if (k) seen.add(k);
      }
    }
  }
  return [...seen];
}

function resolveTrendSeries(
  report: InsightsReport | null,
  dimension: TrendDimension,
  hostFilter: InsightsHostFilter,
  t: InsightsViewProps["t"],
): TrendSeriesDef[] {
  if (dimension === "host") {
    const observed = collectTrendKeys(
      report,
      report?.trend_hosts,
      (pt) => pt.by_host_runs,
      (pt) => pt.by_host_tokens,
    );
    const hosts =
      observed.length > 0
        ? observed
        : hostFilter !== "all"
          ? [hostFilter]
          : ["codex", "agy"];
    return hosts.map((key, idx) => ({
      key,
      label: getTrendHostLabel(key, t),
      color: getTrendHostColor(key, idx),
      source: "host",
    }));
  }

  if (dimension === "agent") {
    const observed = collectTrendKeys(
      report,
      report?.trend_agents,
      (pt) => pt.by_agent_runs,
      (pt) => pt.by_agent_tokens,
    );
    const agents = observed.length > 0 ? observed : ["unnamed"];
    let namedIdx = 0;
    return agents.map((key) => {
      const color =
        key === "other" || key === "unnamed"
          ? getTrendAgentColor(key, 0)
          : getTrendAgentColor(key, namedIdx++);
      return {
        key,
        label: getTrendAgentLabel(key, t),
        color,
        source: "agent",
      };
    });
  }

  const modes = Array.isArray(report?.trend_modes) ? report.trend_modes.filter(Boolean) : [];
  if (modes.length > 0) {
    return modes.map((key, idx) => ({
      key,
      label:
        key === "light"
          ? t("insightsLegendLight")
          : key === "heavy"
            ? t("insightsLegendHeavy")
            : key === "other"
              ? t("insightsModeUnknown")
              : getDistLabel(t, "mode", key),
      color: getTrendSeriesColor(key, idx),
      source: "mode",
    }));
  }
  return [
    { key: "light", label: t("insightsLegendLight"), color: "var(--success)", source: "tier" },
    { key: "heavy", label: t("insightsLegendHeavy"), color: "var(--accent)", source: "tier" },
  ];
}

function getStatusInfo(status: InsightTask["status"], t: InsightsViewProps["t"]) {
  if (status === "completed") return { cls: "enabled", label: t("insightsStatusCompleted") };
  if (status === "retry") return { cls: "warn", label: t("insightsStatusRetry") };
  if (status === "failed") return { cls: "direct", label: t("insightsStatusFailed") };
  return { cls: "", label: t("insightsStatusUnknown") };
}

function ModelBrandIcon({ modelId, color }: { modelId: string; color: string }) {
  const lower = String(modelId || "").toLowerCase();
  if (lower.includes("gemini") || lower.includes("gemma")) {
    return (
      <svg class="model-brand-icon" style={{ color }} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
        <path d="M8 1.2c.4 3.4 1.9 5.3 6.8 6.8-4.9 1.5-6.4 3.4-6.8 6.8-.4-3.4-1.9-5.3-6.8-6.8C6.1 6.5 7.6 4.6 8 1.2z" />
      </svg>
    );
  }
  if (lower.includes("gpt") || lower.includes("codex") || /(^|[^a-z])o[134]([-_.]|$)/.test(lower)) {
    return (
      <svg
        class="model-brand-icon"
        style={{ color }}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.35"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <path d="M8 2.2a2.7 2.7 0 0 1 2.5 1.7l2.2 1.3a2.7 2.7 0 0 1 1 3.7l-1.3 2.2a2.7 2.7 0 0 1-3.7 1L6.5 13.4a2.7 2.7 0 0 1-3.7-1l-1.3-2.2a2.7 2.7 0 0 1 1-3.7l1.3-2.2a2.7 2.7 0 0 1 3.7-1Z" />
        <circle cx="8" cy="8" r="1.9" />
      </svg>
    );
  }
  if (lower.includes("claude")) {
    return (
      <svg
        class="model-brand-icon"
        style={{ color }}
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        stroke-width="1.5"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8" />
      </svg>
    );
  }
  return <span class="insights-legend-dot" style={{ background: color || "var(--text-muted)" }} />;
}

function buildFallbackTasks(run: InsightRun): InsightTask[] {
  const tasks: InsightTask[] = [];
  if (run.root_model) {
    tasks.push({
      id: `${run.id}:root`,
      role: "root",
      model: run.root_model,
      tier: "flagship",
      effort: null,
      status: "completed",
      note: "",
      usage: null,
    });
  }
  tasks.push({
    id: `${run.id}:worker`,
    role: "worker",
    model: run.worker_model,
    tier: run.worker_tier || "balanced",
    effort: run.effort || null,
    status: run.accepted ? "completed" : run.retries > 0 ? "retry" : "unknown",
    note: "",
    usage: run.worker_usage || run.usage || null,
  });
  return tasks;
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
  const [trendDimension, setTrendDimension] = useState<TrendDimension>("mode");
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
        const res = await fetch(
          `/api/insights?range=${encodeURIComponent(nextRange)}&host=${encodeURIComponent(nextHost)}`,
          {
            headers: token ? { "X-Baton-Token": token } : undefined,
            cache: "no-store",
            signal: controller.signal,
          },
        );
        const body = (await res.json().catch(() => null)) as InsightsReport | { error?: string; message?: string } | null;
        if (!res.ok) {
          const msg =
            (body && "error" in body && body.error) ||
            (body && "message" in body && body.message) ||
            `HTTP ${res.status}`;
          throw new Error(String(msg));
        }
        const data = body as InsightsReport;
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
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("openbaton:window-shown", onWindowShown);
    };
  }, [refreshSec, range, host, loadInsights]);

  useEffect(() => {
    if (refreshSec <= 0) return;
    const timer = window.setInterval(() => {
      if (!loadingRef.current && document.visibilityState !== "hidden") {
        void loadInsights(range, host, { force: true, silent: true });
      }
    }, refreshSec * 1000);
    return () => window.clearInterval(timer);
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
  const rawDispatchCount = Number(kpis.total_dispatches || 0);
  const displayDispatchCount = rawDispatchCount > 0 ? rawDispatchCount : runs.length;
  const dispatchesSub =
    rawDispatchCount === 0 && runs.length > 0
      ? t("insightsCollabRuns")
      : kpis.accepted_rate_pct !== null && kpis.accepted_rate_pct !== undefined
        ? t("insightsAcceptedRate", { pct: Math.round(kpis.accepted_rate_pct) })
        : t("insightsNoDispatches");

  const hasIsolation = rawDispatchCount > 0 || runs.length > 0;
  const isolationVal = hasIsolation ? `${Math.round(Number(kpis.offload_pct || 0))}%` : "—";
  const isolationSub =
    kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
      ? t("insightsAvgBriefChars", { chars: Math.round(kpis.avg_brief_chars).toLocaleString() })
      : t("insightsIsolationSub");

  const rawWorkerTokens =
    kpis.worker_tokens !== null && kpis.worker_tokens !== undefined ? kpis.worker_tokens : kpis.total_tokens;
  const tokensVal = usageAvailable ? formatCompactTokens(rawWorkerTokens) : "—";
  const tokensSubParts: string[] = [];
  if (usageAvailable) {
    if (kpis.cache_hit_pct !== null && kpis.cache_hit_pct !== undefined) {
      tokensSubParts.push(t("insightsCacheHit", { pct: Math.round(kpis.cache_hit_pct) }));
    }
    if (kpis.total_tokens !== null && kpis.total_tokens !== undefined && kpis.total_tokens !== rawWorkerTokens) {
      tokensSubParts.push(t("insightsTotalTokensSub", { total: formatCompactTokens(kpis.total_tokens) }));
    }
  }
  const tokensSub = usageAvailable
    ? tokensSubParts.join(" · ") || t("insightsTotalTokensSub", { total: formatCompactTokens(rawWorkerTokens) })
    : t("insightsNoUsageHint");

  const hasSaving =
    usageAvailable &&
    ((kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined) ||
      (kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined));
  const savingVal = hasSaving
    ? kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined
      ? `${Math.round(kpis.est_saved_pct)}%`
      : formatUsd(kpis.est_saved_usd)
    : "—";
  const savingSub = hasSaving
    ? kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined
      ? t("insightsEstSavedUsd", { usd: formatUsd(kpis.est_saved_usd) })
      : t("insightsSavingDesc")
    : t("insightsSavingUnavailable");

  // Model / tier distribution calculations
  const hasModelDist = Array.isArray(report?.distribution?.by_model) && report.distribution.by_model.length > 0;
  const distMode: "model" | "tier" = hasModelDist ? "model" : "tier";
  const distItems: InsightDistItem[] = hasModelDist
    ? report?.distribution?.by_model || []
    : report?.distribution?.by_tier || [];
  const distTotalPct = distItems.reduce((sum, it) => sum + Number(it.pct || 0), 0);
  const distTotalRuns = distItems.reduce((sum, it) => sum + Number(it.runs || 0), 0);
  const visibleDistItems = distExpanded ? distItems : distItems.slice(0, DIST_DEFAULT_LIMIT);
  const hiddenDistCount = Math.max(0, distItems.length - visibleDistItems.length);
  const maxDistValue = distItems.reduce(
    (max, it) => Math.max(max, usageAvailable ? Number(it.tokens || 0) : Number(it.runs || 0)),
    0,
  );

  const topModelSeries = useMemo<TrendSeriesDef[]>(() => {
    if (!hasModelDist) return [];
    return distItems.slice(0, DIST_DEFAULT_LIMIT).map((it, idx) => ({
      key: it.key,
      label: it.key,
      color: getDistColor("model", it.key, idx),
      source: "model",
    }));
  }, [hasModelDist, distItems]);

  const trendSeries = useMemo(
    () => resolveTrendSeries(report, trendDimension, host, t),
    [report, trendDimension, host, t],
  );

  // Pagination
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
    if (nextHost !== "all" && trendDimension === "host") {
      setTrendDimension("mode");
    }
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
      {/* Header & Controls */}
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
          {/* KPI Cards */}
          <div class="insights-kpi-grid">
            <div class="kpi-card">
              <div class="kpi-top">
                <span class="kpi-label">{t("insightsKpiDispatches")}</span>
                <span class={`badge ${usageAvailable ? "observed" : "route-only"}`}>
                  {t(usageAvailable ? "insightsBadgeObserved" : "insightsBadgeRouteOnly")}
                </span>
              </div>
              <div class="kpi-value">{displayDispatchCount.toLocaleString()}</div>
              <div class="kpi-sub">{dispatchesSub}</div>
            </div>

            <div class="kpi-card">
              <div class="kpi-top">
                <span class="kpi-label">{t("insightsKpiIsolation")}</span>
                <span
                  class={`badge ${
                    kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined ? "observed" : "route-only"
                  }`}
                >
                  {t(
                    kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
                      ? "insightsBadgeObserved"
                      : "insightsBadgeRouteOnly",
                  )}
                </span>
              </div>
              <div class="kpi-value">{isolationVal}</div>
              <div class="kpi-sub">{isolationSub}</div>
            </div>

            <div class={`kpi-card ${usageAvailable ? "" : "dimmed"}`}>
              <div class="kpi-top">
                <span class="kpi-label">{t("insightsKpiTokens")}</span>
                <span class={`badge ${usageAvailable ? "observed" : "route-only"}`}>
                  {t(usageAvailable ? "insightsBadgeObserved" : "insightsBadgeRouteOnly")}
                </span>
              </div>
              <div class="kpi-value">{tokensVal}</div>
              <div class="kpi-sub">{tokensSub}</div>
            </div>

            <div class={`kpi-card ${hasSaving ? "" : "dimmed"}`}>
              <div class="kpi-top">
                <span class="kpi-label">{t("insightsKpiSaving")}</span>
                <span class={`badge ${hasSaving ? "estimated" : "route-only"}`}>
                  {t(hasSaving ? "insightsBadgeEstimated" : "insightsBadgeRouteOnly")}
                </span>
              </div>
              <div class="kpi-value">{savingVal}</div>
              <div class="kpi-sub">{savingSub}</div>
            </div>
          </div>

          {/* Tuning Hint Banner */}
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

          {/* Model Distribution Card */}
          <div class="card">
            <div class="card-header">
              <div>
                <h3 class="card-title">{t("insightsDistTitle")}</h3>
                <div class="card-subtitle">{t("insightsDistSubtitle")}</div>
              </div>
              {hasModelDist && (
                <div class="segmented" role="group" aria-label="Model view type">
                  <button
                    type="button"
                    data-insights-model-view="line"
                    class={modelViewType === "line" ? "active" : ""}
                    onClick={() => setModelViewType("line")}
                  >
                    {t("insightsChartLine")}
                  </button>
                  <button
                    type="button"
                    data-insights-model-view="list"
                    class={modelViewType === "list" ? "active" : ""}
                    onClick={() => setModelViewType("list")}
                  >
                    {t("insightsViewList")}
                  </button>
                </div>
              )}
            </div>

            {distItems.length === 0 ? (
              <div class="insights-empty">{t("insightsNoData")}</div>
            ) : (
              <>
                <div class="insights-dist-bar">
                  {distItems
                    .filter((it) => Number(it.pct || 0) > 0 || (distTotalPct === 0 && Number(it.runs || 0) > 0))
                    .map((it, idx) => {
                      const widthPct =
                        Number(it.pct || 0) > 0
                          ? Number(it.pct)
                          : distTotalRuns > 0
                            ? (Number(it.runs || 0) / distTotalRuns) * 100
                            : 0;
                      const color = getDistColor(distMode, it.key, idx);
                      const label = getDistLabel(t, distMode, it.key);
                      return (
                        <div
                          key={it.key}
                          class="insights-dist-seg"
                          style={{ width: `${widthPct.toFixed(1)}%`, background: color }}
                          title={`${label}: ${Math.round(widthPct)}%`}
                        />
                      );
                    })}
                </div>

                {hasModelDist && modelViewType === "line" ? (
                  <>
                    <div class="insights-chart-legend">
                      {topModelSeries.map((def, idx) => {
                        const pctNum = Number(distItems[idx]?.pct || 0);
                        return (
                          <span
                            key={def.key}
                            class="insights-legend-title mono"
                            style={{ fontSize: "11.5px" }}
                          >
                            <ModelBrandIcon modelId={def.key} color={def.color} />
                            <span>{def.label}</span>
                            <span style={{ color: "var(--text-muted)" }}>{formatPctLabel(pctNum)}</span>
                          </span>
                        );
                      })}
                    </div>
                    <TrendChart
                      trend={report?.trend || []}
                      series={topModelSeries}
                      metric={usageAvailable ? "tokens" : "dispatches"}
                      chartType="line"
                      t={t}
                    />
                  </>
                ) : (
                  <>
                    <div class="insights-rank-list">
                      {visibleDistItems.map((it, idx) => {
                        const color = getDistColor(distMode, it.key, idx);
                        const label = getDistLabel(t, distMode, it.key);
                        const pctText = formatPctLabel(Number(it.pct || 0));
                        const val = usageAvailable ? Number(it.tokens || 0) : Number(it.runs || 0);
                        const barPct = maxDistValue > 0 ? Math.max(1.5, (val / maxDistValue) * 100) : 0;
                        const metaParts: string[] = [];
                        if (usageAvailable && Number(it.tokens || 0) > 0) {
                          metaParts.push(`${formatCompactTokens(it.tokens)} tok`);
                        }
                        metaParts.push(t("insightsRunsCount", { count: Number(it.runs || 0) }));
                        return (
                          <div class="insights-rank-row" key={it.key}>
                            <span class={`insights-rank-name ${distMode === "model" ? "mono" : ""}`} title={label}>
                              {distMode === "model" ? (
                                <ModelBrandIcon modelId={it.key} color={color} />
                              ) : (
                                <span class="insights-legend-dot" style={{ background: color }} />
                              )}
                              <span class="insights-rank-name-text">{label}</span>
                            </span>
                            <div class="insights-rank-track">
                              <div
                                class="insights-rank-fill"
                                style={{ width: `${barPct.toFixed(1)}%`, background: color }}
                              />
                            </div>
                            <span class="insights-rank-meta">
                              <span>{metaParts.join(" · ")}</span>
                              <span class="insights-rank-pct">{pctText}</span>
                            </span>
                          </div>
                        );
                      })}
                    </div>
                    {(hiddenDistCount > 0 || (distExpanded && distItems.length > DIST_DEFAULT_LIMIT)) && (
                      <div class="insights-rank-toggle">
                        <button
                          type="button"
                          class="btn btn-sm"
                          data-insights-dist-toggle="1"
                          onClick={() => setDistExpanded((v) => !v)}
                        >
                          {distExpanded
                            ? t("insightsShowLessDist")
                            : t("insightsShowMoreDist", { count: hiddenDistCount })}
                        </button>
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </div>

          {/* Daily Trend Card */}
          <div class="card">
            <div class="card-header">
              <div>
                <h3 class="card-title">{t("insightsTrendTitle")}</h3>
                <div class="card-subtitle">
                  {t(
                    trendDimension === "mode"
                      ? "insightsTrendSubtitleMode"
                      : trendDimension === "host"
                        ? "insightsTrendSubtitleHost"
                        : "insightsTrendSubtitleAgent",
                  )}
                </div>
              </div>
              <div class="insights-toolbar">
                <div class="segmented" role="group" aria-label={t("insightsTrendDimAria")}>
                  {(["mode", "host", "agent"] as const).map((dim) => (
                    <button
                      key={dim}
                      type="button"
                      data-insights-trend-dim={dim}
                      class={trendDimension === dim ? "active" : ""}
                      onClick={() => setTrendDimension(dim)}
                    >
                      {t(
                        dim === "mode"
                          ? "insightsTrendDimMode"
                          : dim === "host"
                            ? "insightsTrendDimHost"
                            : "insightsTrendDimAgent",
                      )}
                    </button>
                  ))}
                </div>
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
              series={trendSeries}
              metric={activeTrendMetric}
              chartType={trendChartType}
              t={t}
            />
          </div>

          {/* Recent Runs & Collaboration Tree */}
          <div class="card">
            <div class="card-header">
              <div>
                <h3 class="card-title">
                  {t("insightsRunsTitle")} <span class="badge">{runs.length}</span>
                </h3>
                <div class="card-subtitle">{t("insightsRunsSubtitle")}</div>
              </div>
            </div>

            {pagedRuns.length === 0 ? (
              <div class="insights-empty">{t("insightsNoRuns")}</div>
            ) : (
              <div class="insights-runs-list">
                {pagedRuns.map((run) => {
                  const expanded = Boolean(expandedRuns[run.id]);
                  const runUsage = run.worker_usage || run.usage;
                  const cacheHit = computeCacheHitPct(runUsage || run.usage);
                  const savedVal =
                    run.saving?.saved_pct !== null && run.saving?.saved_pct !== undefined
                      ? `${Math.round(run.saving.saved_pct)}%`
                      : run.saving?.saved_usd !== null && run.saving?.saved_usd !== undefined
                        ? formatUsd(run.saving.saved_usd)
                        : null;
                  const durationStr = formatDurationMs(run.elapsed_ms);
                  const tasks =
                    Array.isArray(run.tasks) && run.tasks.length > 0 ? run.tasks : buildFallbackTasks(run);

                  const metaItems: string[] = [];
                  if (run.cwd) metaItems.push(`${t("insightsMetaCwd")}: ${run.cwd}`);
                  if (durationStr) metaItems.push(`${t("insightsMetaElapsed")}: ${durationStr}`);
                  if (run.brief_chars !== null && run.brief_chars !== undefined) {
                    metaItems.push(`${t("insightsMetaBrief")}: ${run.brief_chars} chars`);
                  }
                  if (run.saving?.baseline_model) {
                    metaItems.push(`${t("insightsMetaBaseline")}: ${run.saving.baseline_model}`);
                  }
                  if (
                    run.saving?.actual_usd !== null &&
                    run.saving?.actual_usd !== undefined &&
                    run.saving?.baseline_usd !== null &&
                    run.saving?.baseline_usd !== undefined
                  ) {
                    metaItems.push(
                      t("insightsCostBreakdown", {
                        actual: formatUsd(run.saving.actual_usd),
                        baseline: formatUsd(run.saving.baseline_usd),
                      }),
                    );
                  }

                  return (
                    <div class="insights-run-item" key={run.id}>
                      <button
                        type="button"
                        class="insights-run-summary"
                        data-insights-toggle-run={run.id}
                        aria-expanded={expanded}
                        onClick={() => toggleRun(run.id)}
                      >
                        <span class="insights-run-left">
                          <span class="insights-run-chevron">{expanded ? "▾" : "▸"}</span>
                          <span class="insights-run-title" title={run.title || run.id}>
                            {run.title || run.id}
                          </span>
                          {showHostBadge && <span class="badge mono">{run.host}</span>}
                          {run.work_mode && <span class="badge mono">{run.work_mode}</span>}
                          {run.retries > 0 && (
                            <span class="badge warn">{t("insightsRetriesBadge", { count: run.retries })}</span>
                          )}
                        </span>
                        <span class="insights-run-right">
                          <span class="mono" style={{ fontSize: "11.5px" }}>
                            {run.worker_model}
                          </span>
                          {runUsage && <span>{`${formatCompactTokens(runUsage.total_tokens)} tok`}</span>}
                          {cacheHit !== null && (
                            <span class="badge observed">{t("insightsCacheHitShort", { pct: cacheHit })}</span>
                          )}
                          {savedVal !== null && (
                            <span class="badge estimated">{t("insightsSavedShort", { val: savedVal })}</span>
                          )}
                          <span class="field-hint">{formatFetchedAt(run.timestamp, lang)}</span>
                        </span>
                      </button>

                      {expanded && (
                        <div class="insights-run-detail">
                          {metaItems.length > 0 && (
                            <div class="insights-run-meta">
                              {metaItems.map((item) => (
                                <span key={item} class="mono">
                                  {item}
                                </span>
                              ))}
                            </div>
                          )}
                          <div class="insights-task-tree">
                            {tasks.map((task) => {
                              const isWorker = task.role === "worker";
                              const st = getStatusInfo(task.status, t);
                              const taskCache = computeCacheHitPct(task.usage);
                              const taskTokens = task.usage ? formatCompactTokens(task.usage.total_tokens) : "";
                              return (
                                <div
                                  key={task.id}
                                  class={`insights-task-node ${isWorker ? "worker" : "root"}`}
                                >
                                  <div class="insights-task-left">
                                    <span class={`badge ${isWorker ? "custom" : ""}`}>
                                      {t(isWorker ? "insightsRoleWorker" : "insightsRoleRoot")}
                                    </span>
                                    <span class="mono" style={{ fontSize: "12px", fontWeight: 600 }}>
                                      {task.model || "—"}
                                    </span>
                                    <span class="badge">{task.tier || "balanced"}</span>
                                    {task.effort && <span class="badge mono">{task.effort}</span>}
                                    <span class={`badge ${st.cls}`}>{st.label}</span>
                                    {task.note && <span class="field-hint">{task.note}</span>}
                                  </div>
                                  <div class="insights-task-right">
                                    {taskTokens && <span>{`${taskTokens} tok`}</span>}
                                    {taskCache !== null && (
                                      <span class="badge observed">
                                        {t("insightsCacheHitShort", { pct: taskCache })}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {runs.length > 0 && (
              <div class="insights-pagination">
                <span>
                  {t("insightsPageSummary", {
                    from: pageStart + 1,
                    to: Math.min(runs.length, pageStart + pagedRuns.length),
                    total: runs.length,
                  })}
                </span>
                <div class="insights-pagination-controls">
                  <select
                    id="insights-page-size-select"
                    class="insights-inline-select"
                    aria-label="Page size"
                    value={String(pageSize)}
                    onChange={(e) => handlePageSizeChange(Number((e.currentTarget as HTMLSelectElement).value))}
                  >
                    {ALLOWED_PAGE_SIZES.map((sz) => (
                      <option key={sz} value={String(sz)}>
                        {t("insightsPageSizeLabel", { size: sz })}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-insights-page={currentPage - 1}
                    disabled={currentPage <= 1}
                    onClick={() => setPage(currentPage - 1)}
                  >
                    {t("insightsPrevPage")}
                  </button>
                  <span>{t("insightsPageOf", { page: currentPage, total: totalPages })}</span>
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-insights-page={currentPage + 1}
                    disabled={currentPage >= totalPages}
                    onClick={() => setPage(currentPage + 1)}
                  >
                    {t("insightsNextPage")}
                  </button>
                </div>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default InsightsView;
