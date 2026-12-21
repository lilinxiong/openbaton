import type { MrPlatform } from "./mr";
import type { PluginsConfig } from "./plugins";
import type { ApiProviderConfig } from "./providers";

export type UiLang = "zh-CN" | "en";
export type UiTheme = "system" | "light" | "dark";
export type SseStatus = "connecting" | "open" | "error" | "closed";
export type BannerType = "info" | "success" | "error";

export type WorkModePoolKey =
  | "execution_models"
  | "implementation_models"
  | "investigation_models"
  | "review_models";

export type ModelPoolKey = WorkModePoolKey | "fallback_models";

export type WatchdogIntervalSec = 0 | 60 | 90 | 120 | 180 | 300;

export type CliProxyMode = "inherit" | "custom" | "direct";

export interface BootstrapConfig {
  token: string;
  version: string;
  lang?: UiLang | "";
  theme?: UiTheme;
  insightsRefreshSec?: number;
  insightsPageSize?: number;
  activeTab?: string;
  initialTab?: string;
  webInspector?: boolean;
  initialMrUrl?: string;
}

export type UiBootstrap = BootstrapConfig;

export interface UiPrefs {
  lang?: UiLang;
  theme?: UiTheme;
  insightsRefreshSec?: number;
  insightsPageSize?: number;
  lastActiveTab?: string;
  webInspector?: boolean;
}

export interface UiAdapterSummary {
  id: string;
  display_name: string;
  supports_subagent_test: boolean;
}

export interface CliModel {
  id: string;
  model?: string;
  display_name?: string;
  description?: string;
  hidden?: boolean;
  is_default?: boolean;
}

export interface CachedCliModelCatalog {
  version: string | null;
  models: CliModel[];
  fetchedAt: string;
}

export interface ProxyFields {
  http_proxy?: string;
  https_proxy?: string;
  all_proxy?: string;
  no_proxy?: string;
}

export interface GlobalProxySettings extends ProxyFields {
  enabled: boolean;
}

export interface CliProxySettings extends ProxyFields {
  mode: CliProxyMode;
}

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

export interface BatonConfig {
  schema_version: number;
  proxy?: GlobalProxySettings;
  cli: Record<string, CliProfileSettings>;
  plugins?: PluginsConfig;
  providers?: Record<string, ApiProviderConfig>;
  third_party_disclaimer_accepted_at?: string;
  cloud_allowed_hosts?: string[];
}

export type Config = BatonConfig;

/** Normalized UI form draft types (controlled input fields). */
export interface UiGlobalProxy {
  enabled: boolean;
  http_proxy: string;
  https_proxy: string;
  all_proxy: string;
  no_proxy: string;
}

export interface UiCliProxy {
  mode: CliProxyMode;
  http_proxy: string;
  https_proxy: string;
  all_proxy: string;
  no_proxy: string;
}

export interface UiCliProfile {
  enabled: boolean;
  auto_trigger: boolean;
  max_concurrent_subagents: number | "";
  execution_models: string[];
  implementation_models: string[];
  investigation_models: string[];
  review_models: string[];
  fallback_models: string[];
  fallback_to_root: boolean;
  watchdog_interval_sec: WatchdogIntervalSec;
  proxy: UiCliProxy;
}

export interface UiDraftConfig {
  schema_version: number;
  proxy: UiGlobalProxy;
  cli: Record<string, UiCliProfile>;
}

export interface UiStatePayload {
  initialized: boolean;
  version: string;
  homeDir: string;
  configPath: string;
  config: BatonConfig | null;
  adapters: UiAdapterSummary[];
  uiPrefs: UiPrefs;
  modelCatalogCache: Record<string, CachedCliModelCatalog>;
}

export interface SaveConfigResponse {
  ok: boolean;
  config: BatonConfig;
  configPath: string;
}

export interface SaveUiPrefsResponse {
  ok: boolean;
  uiPrefs: UiPrefs;
}

export interface DiscoverModelsRequest {
  cliProxy?: CliProxySettings;
  proxy?: GlobalProxySettings;
}

export interface DiscoverModelsResponse {
  cli: string;
  version: string | null;
  models: CliModel[];
  fetchedAt: string;
}

export interface StartProbeResponse {
  ok?: boolean;
  cli: string;
  status: string;
  capacity?: number;
  ceiling_reached?: boolean;
}

export interface CancelProbeResponse {
  ok: boolean;
  cli: string;
  cancelled: boolean;
  status: string;
}

export interface SubagentTestEventPayload {
  cli?: string;
  adapter_id?: string;
  status?: string;
  state?: string;
  capacity?: number;
  ceiling_reached?: boolean;
  current?: number;
  message?: string;
  error?: string;
}

export interface ModelCatalogState {
  loading: boolean;
  version: string | null;
  models: CliModel[];
  error: string | null;
  fetchedAt: string | null;
}

export interface SubagentProbeState {
  status: "idle" | "running" | "completed" | "cancelled" | "failed";
  message?: string;
  capacity?: number;
  ceiling_reached?: boolean;
}

export interface BannerState {
  type: BannerType;
  text: string;
}

export type TranslateFn = (key: string, vars?: Record<string, string | number>) => string;

export interface AboutAdapterInfo {
  id: string;
  command: string | null;
}

export type InstallMethod =
  | "npm-global"
  | "bun-global"
  | "pnpm-global"
  | "local-checkout"
  | "unknown";

export type UpdateStage =
  | "checking"
  | "installing"
  | "syncing"
  | "refreshing_app"
  | "completed"
  | "failed";

export type ApplyUpdateStatus =
  | "updated"
  | "up_to_date"
  | "local_checkout"
  | "unsupported"
  | "failed";

export interface ApplyUpdateResult {
  ok: boolean;
  status: ApplyUpdateStatus;
  installMethod: InstallMethod;
  packageRoot: string;
  previousVersion: string;
  targetVersion: string | null;
  installedVersion: string | null;
  registryUrl: string;
  synced: boolean;
  appRefreshed: boolean;
  appRefreshWarning?: string;
  newBatonPath?: string | null;
  logs: string[];
  message: string;
  hint?: string;
  error?: string;
}

export type UpdateStageStatus = "running" | "completed" | "failed" | "skipped";

export interface UpdateStageEntry {
  stage: UpdateStage;
  startedAt: string;
  finishedAt: string | null;
  status: UpdateStageStatus;
}

export interface UiUpdateJob {
  id: string;
  status: "running" | "completed" | "failed";
  stage: UpdateStage;
  stageStartedAt?: string;
  message: string;
  startedAt: string;
  finishedAt: string | null;
  targetVersion: string | null;
  stages?: UpdateStageEntry[];
  logs: string[];
  result: ApplyUpdateResult | null;
  error: string | null;
}

export interface UpdateStatusResponse {
  job: UiUpdateJob | null;
}

export interface UpdateCheckResponse {
  packageName: string;
  currentVersion: string;
  latestVersion: string | null;
  targetVersion: string | null;
  targetSpecifier: string;
  updateAvailable: boolean;
  installMethod: InstallMethod;
  packageRoot: string;
  registryUrl: string;
  checkedAt: string;
  fromCache: boolean;
  distTags?: Record<string, string>;
  canSelfUpdate: boolean;
  localCheckoutHint: string;
  releasesUrl: string;
  job: UiUpdateJob | null;
}

export interface UpdateSseEventPayload {
  jobId?: string;
  status?: "running" | "completed" | "failed";
  stage?: UpdateStage;
  stageStartedAt?: string;
  startedAt?: string;
  finishedAt?: string | null;
  message?: string;
  logLine?: string;
  stream?: "stdout" | "stderr" | "info";
  currentVersion?: string;
  targetVersion?: string | null;
  stages?: UpdateStageEntry[];
  result?: ApplyUpdateResult | null;
  error?: string | null;
  timestamp?: string;
}

export interface StartUpdateResponse {
  started: boolean;
  job: UiUpdateJob;
}

export interface RestartServerResponse {
  ok: boolean;
  mode: "redirect";
  url: string;
}

export interface AboutInfo {
  name: string;
  packageName: string;
  version: string;
  license: string;
  homepage: string;
  issuesUrl: string;
  docsUrlEn: string;
  docsUrlZh: string;
  licenseUrl: string;
  configDir: string;
  configFile: string;
  dispatchesFile: string;
  resultsFile: string;
  serverOrigin: string;
  platform: string;
  arch: string;
  runtime: string;
  cliPath: string | null;
  adapters: AboutAdapterInfo[];
}

declare global {
  interface Window {
    __BATON_BOOTSTRAP__?: Partial<BootstrapConfig>;
    webkit?: {
      messageHandlers?: {
        openbatonTheme?: {
          postMessage: (theme: UiTheme) => void;
        };
        openbatonInspector?: {
          postMessage: (enabled: boolean) => void;
        };
        openbatonHost?: {
          postMessage: (message: { action: "restartServer" | "retry" }) => void;
        };
        openbatonAuth?: {
          postMessage: (message: {
            action: "login" | "clearCookies";
            requestId?: string;
            url?: string;
            host: string;
            platform?: MrPlatform | string;
          }) => void;
        };
      };
    };
  }
}
