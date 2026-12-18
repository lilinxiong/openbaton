import { ALLOWED_PAGE_SIZES } from "../../types";
import type { InsightTrendPoint, TrendSeriesDef } from "../TrendChart";

export type ModelTier = "light" | "balanced" | "flagship";
export type InsightsRange = "7d" | "30d" | "all";
export type InsightsHostFilter = "all" | "codex" | "agy" | (string & {});

export interface TokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface EquivalentSaving {
  actual_usd: number | null;
  baseline_usd: number | null;
  saved_usd: number | null;
  saved_pct: number | null;
  baseline_model: string | null;
}

export interface InsightTask {
  id: string;
  role: "root" | "worker";
  model: string;
  tier: ModelTier;
  effort: string | null;
  status: "completed" | "retry" | "failed" | "unknown";
  note: string;
  usage: TokenUsage | null;
  work_mode?: string | null;
  timestamp?: string | null;
}

export interface InsightRun {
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

export interface InsightDistItem {
  key: string;
  runs: number;
  tokens: number;
  pct: number;
}

export interface InsightTuningHint {
  host: string;
  work_mode: string;
  retry_rate_pct: number;
  sample_count: number;
}

export interface InsightsKpis {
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
}

export interface InsightsReport {
  generated_at: string;
  range: InsightsRange;
  host: InsightsHostFilter;
  usage_available: boolean;
  hosts_with_usage: string[];
  kpis: InsightsKpis;
  tuning_hint: InsightTuningHint | null;
  distribution: {
    by_tier: InsightDistItem[];
    by_mode: InsightDistItem[];
    by_model?: InsightDistItem[];
  };
  trend_modes?: string[];
  trend_hosts?: string[];
  trend: InsightTrendPoint[];
  runs: InsightRun[];
}

export type InsightsTranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export const DIST_DEFAULT_LIMIT = 6;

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

export function normalizePageSize(raw: number): number {
  const num = Number(raw);
  return (ALLOWED_PAGE_SIZES as readonly number[]).includes(num) ? num : 10;
}

export function normalizeRefreshSec(raw: number): number {
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

export function formatUsd(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
  const num = Number(value);
  if (num >= 100) return `$${num.toFixed(0)}`;
  if (num >= 1) return `$${num.toFixed(2)}`;
  if (num > 0) return `$${num.toFixed(3)}`;
  return "$0.00";
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "";
  const num = Number(ms);
  if (num < 1000) return `${Math.round(num)}ms`;
  if (num < 60_000) return `${Number((num / 1000).toFixed(1))}s`;
  return `${Math.floor(num / 60_000)}m ${Math.round((num % 60_000) / 1000)}s`;
}

export function computeCacheHitPct(usage: TokenUsage | null | undefined): number | null {
  if (!usage || !Number.isFinite(Number(usage.input_tokens)) || Number(usage.input_tokens) <= 0) {
    return null;
  }
  const cached = Number(usage.cached_input_tokens || 0);
  const input = Number(usage.input_tokens);
  return Math.max(0, Math.min(100, Math.round((cached / input) * 100)));
}

export function formatPctLabel(pct: number): string {
  return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

export function getDistColor(mode: "model" | "tier" | "mode", key: string, index: number): string {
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

export function getDistLabel(
  t: InsightsTranslateFn,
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

export function resolveTrendSeries(
  report: InsightsReport | null,
  t: InsightsTranslateFn,
): TrendSeriesDef[] {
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

export function getStatusInfo(status: InsightTask["status"], t: InsightsTranslateFn) {
  if (status === "completed") return { cls: "enabled", label: t("insightsStatusCompleted") };
  if (status === "retry") return { cls: "warn", label: t("insightsStatusRetry") };
  if (status === "failed") return { cls: "direct", label: t("insightsStatusFailed") };
  return { cls: "", label: t("insightsStatusUnknown") };
}

export function buildFallbackTasks(run: InsightRun): InsightTask[] {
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
