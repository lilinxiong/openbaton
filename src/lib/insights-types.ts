import type { WorkMode } from "./native.js";

export type ModelTier = "light" | "balanced" | "flagship";

export type InsightsRange = "7d" | "30d" | "all";

export type InsightsHostFilter = "all" | "codex" | "agy" | (string & {});

export interface DispatchRecord {
  id: string;
  timestamp: string;
  cwd: string;
  host: string;
  work_mode: WorkMode;
  model_id: string;
  reasoning_effort: string | null;
  brief_chars: number;
  goal: string;
  batch_size: number;
}

export interface TokenUsage {
  input_tokens: number;
  cached_input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface ModelPricing {
  matched_key: string;
  tier: ModelTier;
  input_per_1m: number;
  cached_input_per_1m: number;
  output_per_1m: number;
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
  agent_name?: string | null;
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
  by_host_models?: Record<string, Array<{ model: string; runs: number; tokens: number }>>;
  by_agent_runs?: Record<string, number>;
  by_agent_tokens?: Record<string, number>;
  by_agent_models?: Record<string, Array<{ model: string; runs: number; tokens: number }>>;
  by_model_runs?: Record<string, number>;
  by_model_tokens?: Record<string, number>;
}

export interface InsightTuningHint {
  host: string;
  work_mode: string;
  retry_rate_pct: number;
  sample_count: number;
}

export interface InsightsReport {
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

export interface BuildInsightsOptions {
  env?: NodeJS.ProcessEnv;
  range?: InsightsRange;
  host?: InsightsHostFilter;
  now?: Date;
  maxRuns?: number;
}
