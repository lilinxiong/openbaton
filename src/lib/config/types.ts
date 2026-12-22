import type { CliId } from "../../adapters/registry.js";
import type {
  FileTriageEntry,
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCollaborationMode,
  MrConfig,
  MrDiffMode,
  MrFunnelConfig,
  MrLocalCliPreset,
  MrReviewEngineConfig,
  MrReviewEngineKind,
  MrShortcutAction,
  MrShortcutsConfig,
  MrTreeViewMode,
  MrTriageCategory,
  MrViewPrefs,
} from "../mr/types.js";
import type {
  CliProxyMode,
  CliProxySettings,
  GlobalProxySettings,
  ProxySettings,
} from "../proxy.js";

export type {
  CliProxyMode,
  CliProxySettings,
  FileTriageEntry,
  GlobalProxySettings,
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCollaborationMode,
  MrConfig,
  MrDiffMode,
  MrFunnelConfig,
  MrLocalCliPreset,
  MrReviewEngineConfig,
  MrReviewEngineKind,
  MrShortcutAction,
  MrShortcutsConfig,
  MrTreeViewMode,
  MrTriageCategory,
  MrViewPrefs,
  ProxySettings,
};

export const CONFIG_SCHEMA_VERSION = 4;
export const DEFAULT_SUBAGENTS = 3;
export const MAX_SUBAGENTS = 20;
export const WATCHDOG_INTERVAL_OPTIONS = [0, 60, 90, 120, 180, 300] as const;
export type WatchdogIntervalSec = (typeof WATCHDOG_INTERVAL_OPTIONS)[number];
export const DEFAULT_WATCHDOG_INTERVAL_SEC: WatchdogIntervalSec = 90;

export interface CliProfileSettings {
  enabled: boolean;
  auto_trigger?: boolean;
  max_concurrent_subagents?: number;
  execution_models?: string[];
  implementation_models?: string[];
  investigation_models?: string[];
  review_models?: string[];
  fallback_models?: string[];
  fallback_to_root?: boolean;
  watchdog_interval_sec?: WatchdogIntervalSec;
  proxy?: CliProxySettings;
}

export type CliProfiles = Partial<Record<CliId, CliProfileSettings>>;

export type ApiProviderProtocol = "openai-compatible" | "anthropic" | "gemini";
export type ApiProviderPresetId =
  | "deepseek"
  | "kimi"
  | "mimo"
  | "openai"
  | "anthropic"
  | "gemini"
  | "custom";

export interface ApiProviderConfig {
  id: string;
  name: string;
  preset: ApiProviderPresetId;
  protocol: ApiProviderProtocol;
  agent_runtime?: "codex" | "claude" | "google";
  anthropic_auth?: "x-api-key" | "bearer";
  base_url: string;
  proxy?: CliProxySettings;
  enabled?: boolean;
  max_concurrency?: number;
  models: string[];
  execution_models: string[];
  implementation_models: string[];
  investigation_models: string[];
  review_models: string[];
  triage_models: string[];
  disclaimer_accepted_at?: string;
  mr_enabled?: boolean;
  allowed_hosts: string[];
}

export const DEFAULT_CODERABBIT_BATCH_SIZE = 120;
export const MIN_CODERABBIT_BATCH_SIZE = 20;
export const MAX_CODERABBIT_BATCH_SIZE = 140;

export interface CodeRabbitPluginConfig {
  enabled: boolean;
  disclaimer_accepted_at?: string;
  allowed_hosts: string[];
  batch_review?: boolean;
  batch_size?: number;
}

export interface PluginsConfig {
  coderabbit?: CodeRabbitPluginConfig;
}

export interface Config {
  schema_version: number;
  proxy?: GlobalProxySettings;
  cli: CliProfiles;
  providers?: Record<string, ApiProviderConfig>;
  mr?: MrConfig;
  plugins?: PluginsConfig;
  third_party_disclaimer_accepted_at?: string;
  cloud_allowed_hosts?: string[];
}

export interface ConfigEnvOptions {
  env?: NodeJS.ProcessEnv;
}

export const MR_COLLABORATION_MODES = ["cross_review", "load_balance"] as const;
export const MR_ENGINE_KINDS = ["builtin-cli", "local-cli", "api-key", "plugin"] as const;
export const MR_LOCAL_CLI_PRESETS = ["gemini-api", "custom"] as const;
export const MR_API_PROTOCOLS = ["openai-compatible", "gemini", "anthropic"] as const;
export const MR_API_PRESETS = [
  "deepseek",
  "kimi",
  "mimo",
  "gemini",
  "openai",
  "anthropic",
  "custom",
] as const;
export const API_PROVIDER_PRESETS_IDS = [
  "deepseek",
  "kimi",
  "mimo",
  "openai",
  "anthropic",
  "gemini",
  "custom",
] as const satisfies readonly ApiProviderPresetId[];
export const MR_FUNNEL_FILTER_CATEGORIES = [
  "doc_only",
  "rename_or_move",
  "generated_or_noise",
] as const satisfies readonly Exclude<MrTriageCategory, "real_code">[];

export const DEFAULT_MR_SYNTHESIZER_ENGINE_ID = "codex";
export const DEFAULT_MR_MAX_CONCURRENCY = 2;
export const DEFAULT_MR_TIMEOUT_SEC = 90;
export const MIN_MR_DIFF_FONT_SIZE = 11;
export const MAX_MR_DIFF_FONT_SIZE = 22;
export const DEFAULT_MR_DIFF_FONT_SIZE = 13;

export const MR_SHORTCUT_ACTIONS = [
  "search",
  "next_file",
  "prev_file",
  "toggle_read",
  "file_comment",
  "toggle_wrap",
  "font_increase",
  "font_decrease",
  "font_reset",
  "expand_context_before",
  "expand_context_after",
  "save_comment",
] as const satisfies readonly MrShortcutAction[];

export const DEFAULT_MR_SHORTCUTS: MrShortcutsConfig = {
  search: "/",
  next_file: "j",
  prev_file: "k",
  toggle_read: "r",
  file_comment: "c",
  toggle_wrap: "w",
  font_increase: "Mod+=",
  font_decrease: "Mod+-",
  font_reset: "Mod+0",
  expand_context_before: "u",
  expand_context_after: "d",
  save_comment: "Mod+Enter",
};

export const MR_DIFF_MODES = ["split", "unified"] as const satisfies readonly MrDiffMode[];
export const MR_TREE_VIEW_MODES = ["tree", "flat"] as const satisfies readonly MrTreeViewMode[];
