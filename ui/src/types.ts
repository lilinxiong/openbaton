export type UiLang = "zh-CN" | "en";
export type UiTheme = "system" | "light" | "dark";
export type SseStatus = "connecting" | "open" | "error" | "closed";
export type BannerType = "info" | "success" | "error";

export const ALLOWED_REFRESH_SECS = [0, 15, 30, 60, 300] as const;
export const ALLOWED_PAGE_SIZES = [5, 10, 20, 50] as const;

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

export interface CodeRabbitPluginConfig {
  enabled: boolean;
  disclaimer_accepted_at?: string;
  allowed_hosts: string[];
}

export interface PluginsConfig {
  coderabbit?: CodeRabbitPluginConfig;
}

export type PluginJobAction =
  | "install"
  | "update"
  | "uninstall"
  | "doctor"
  | "auth_login"
  | "auth_api_key"
  | "auth_logout";

export interface PluginJobState {
  id: string;
  pluginId: string;
  action: PluginJobAction;
  status: "running" | "succeeded" | "completed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  exitCode?: number | null;
  logs: string[];
  message?: string;
  error?: string | null;
}

export type CodeRabbitInstallSource = "official-script" | "homebrew" | "path" | "none";

export interface CodeRabbitAuthStatus {
  authenticated: boolean;
  user?: string | null;
  currentOrg?: string | null;
  region?: string | null;
  provider?: string | null;
  error?: string | null;
}

export interface CodeRabbitPluginStatus {
  installed: boolean;
  binaryPath?: string | null;
  installSource: CodeRabbitInstallSource;
  version?: string | null;
  auth: CodeRabbitAuthStatus | null;
  config: CodeRabbitPluginConfig;
  doctor?: {
    ok: boolean;
    summary?: string;
    checkedAt?: string;
  } | null;
  job: PluginJobState | null;
}

export interface PluginsStatusResponse {
  ok?: boolean;
  thirdPartyDisclaimerAcceptedAt?: string | null;
  plugins: {
    coderabbit: CodeRabbitPluginStatus;
  };
}

export interface UpdateCodeRabbitAddHostRequest {
  host: string;
  confirmRiskAccepted: boolean;
  confirmHostMatch: string;
}

export interface UpdateCodeRabbitConfigRequest {
  enabled?: boolean;
  acceptDisclaimer?: boolean;
  addHost?: UpdateCodeRabbitAddHostRequest;
  removeHost?: string;
}

export interface UpdateCodeRabbitConfigResponse {
  ok: boolean;
  plugin: CodeRabbitPluginStatus;
}

export interface RunCodeRabbitActionRequest {
  action: PluginJobAction;
  apiKey?: string;
  region?: "us" | "eu";
  purgeData?: boolean;
}

export interface StartPluginActionResponse {
  ok?: boolean;
  started: boolean;
  job: PluginJobState;
}

export interface PluginJobSseEvent {
  type: "started" | "log" | "done";
  pluginId?: string;
  job: PluginJobState;
  line?: string;
  stream?: "stdout" | "stderr" | "info";
  plugin?: CodeRabbitPluginStatus;
  timestamp?: string;
}

export type ApiProviderProtocol = "openai-compatible" | "anthropic" | "gemini";

export type ApiProviderPresetId =
  | "deepseek"
  | "kimi"
  | "mimo"
  | "openai"
  | "anthropic"
  | "gemini"
  | "custom";

export type ApiProviderWorkMode =
  | "execution"
  | "implementation"
  | "investigation"
  | "review"
  | "triage";

export interface ApiProviderConfig {
  id: string;
  name: string;
  preset: ApiProviderPresetId;
  protocol: ApiProviderProtocol;
  base_url: string;
  models: string[];
  execution_models: string[];
  implementation_models: string[];
  investigation_models: string[];
  review_models: string[];
  triage_models: string[];
  disclaimer_accepted_at?: string;
  enabled?: boolean;
  mr_enabled?: boolean;
  allowed_hosts: string[];
}

export interface ApiProviderPreset {
  id: ApiProviderPresetId;
  preset?: ApiProviderPresetId;
  label: string;
  protocol: ApiProviderProtocol;
  base_url?: string;
  baseUrl?: string;
  defaultModel?: string;
  default_model?: string;
  defaultModels?: string[];
  default_models?: string[];
  defaultTriageModel?: string;
  default_triage_model?: string;
  supportsBalance?: boolean;
  consoleUrl?: string;
}

export interface ApiProviderStatus extends ApiProviderConfig {
  hasApiKey: boolean;
  apiKeyHint: string;
  maskedApiKey?: string;
  supportsBalance?: boolean;
  consoleUrl?: string;
}

export interface ProviderBalanceEntry {
  currency: string;
  totalBalance: string;
  grantedBalance?: string;
  toppedUpBalance?: string;
}

export interface ProviderQuotaWindow {
  name: string;
  usedPercent: number;
  used?: number;
  limit?: number;
  remaining?: number;
  unit?: string;
  resetsAt?: string;
}

export interface ProviderBalanceResult {
  ok: boolean;
  supported: boolean;
  isAvailable?: boolean;
  balances?: ProviderBalanceEntry[];
  planCode?: string;
  quotas?: ProviderQuotaWindow[];
  consoleUrl?: string;
  fetchedAt: string;
  latencyMs?: number;
  error?: string;
}

export interface FetchProviderBalanceRequest {
  apiKey?: string;
  base_url?: string;
  protocol?: ApiProviderProtocol;
  preset?: ApiProviderPresetId;
}

export interface ProviderQuotaWindow {
  label: string;
  used?: number;
  remaining?: number;
  limit?: number;
  percentRemaining?: number;
  resetAt?: string;
}

export interface ProviderQuotaInfo {
  supported: boolean;
  ok: boolean;
  kind: "balance" | "usage" | "unsupported";
  summary: string;
  detail?: string;
  currency?: string;
  availableBalance?: number;
  windows?: ProviderQuotaWindow[];
  consoleUrl?: string;
  checkedAt: string;
  error?: string;
}

export interface ProviderQuotaResponse {
  ok: boolean;
  providerId: string;
  quota: ProviderQuotaInfo;
}

export interface ProvidersListResponse {
  ok?: boolean;
  thirdPartyDisclaimerAcceptedAt?: string | null;
  presets: ApiProviderPreset[] | Record<string, ApiProviderPreset>;
  providers: ApiProviderStatus[] | Record<string, ApiProviderStatus>;
}

export interface SaveProviderRequest {
  name?: string;
  preset?: ApiProviderPresetId;
  protocol?: ApiProviderProtocol;
  base_url?: string;
  models?: string[];
  execution_models?: string[];
  implementation_models?: string[];
  investigation_models?: string[];
  review_models?: string[];
  triage_models?: string[];
  acceptDisclaimer?: boolean;
  enabled?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface SaveProviderResponse {
  ok: boolean;
  provider: ApiProviderStatus;
}

export interface FetchProviderModelsRequest {
  save?: boolean;
  apiKey?: string;
  base_url?: string;
  protocol?: ApiProviderProtocol;
}

export interface FetchProviderModelsResponse {
  ok: boolean;
  models: string[];
  latencyMs?: number;
  provider?: ApiProviderStatus;
  error?: string;
}

export interface TestProviderConnectionRequest {
  apiKey?: string;
  base_url?: string;
  protocol?: ApiProviderProtocol;
  model?: string;
}

export interface TestProviderConnectionResponse {
  ok: boolean;
  latencyMs?: number;
  modelsCount?: number;
  models?: string[];
  balance?: ProviderBalanceResult;
  error?: string;
}

export interface UpdateProviderMrAccessRequest {
  mrEnabled?: boolean;
  acceptDisclaimer?: boolean;
  addHost?: UpdateCodeRabbitAddHostRequest;
  removeHost?: string;
  importFromCodeRabbit?: {
    confirmRiskAccepted: boolean;
    hosts?: string[];
  };
}

export interface UpdateProviderMrAccessResponse {
  ok: boolean;
  provider: ApiProviderStatus;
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
  newBatonPath?: string | null;
  logs: string[];
  message: string;
  hint?: string;
  error?: string;
}

export interface UiUpdateJob {
  id: string;
  status: "running" | "completed" | "failed";
  stage: UpdateStage;
  message: string;
  startedAt: string;
  finishedAt: string | null;
  targetVersion: string | null;
  logs: string[];
  result: ApplyUpdateResult | null;
  error: string | null;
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
  message?: string;
  logLine?: string;
  stream?: "stdout" | "stderr" | "info";
  currentVersion?: string;
  targetVersion?: string | null;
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

export type MrPlatform = "gitlab" | "github";

export type MrFileStatus = "A" | "M" | "D" | "R" | "T" | (string & {});

export interface MrFileDiff {
  path: string;
  oldPath: string;
  status: MrFileStatus;
  plus: number;
  minus: number;
  patch: string;
  isLfsPointer?: boolean;
  lfs?: "expanded";
}

export interface MrCommitRef {
  sha: string;
  ref?: string;
}

export type MrLocalRepoAlignmentState =
  | "not_found"
  | "aligned"
  | "behind_or_diverged"
  | "other_branch";

export interface MrLocalRepoStatus {
  state: MrLocalRepoAlignmentState;
  repoDir?: string;
  currentBranch?: string;
  sourceBranch?: string;
  localHeadSha?: string;
  remoteHeadSha?: string;
  dirty?: boolean;
  behindCount?: number;
  aheadCount?: number;
}

export interface MrSnapshot {
  url: string;
  canonicalUrl: string;
  platform: MrPlatform;
  host: string;
  projectPath: string;
  iid: number | string;
  title: string;
  webUrl: string;
  base: MrCommitRef;
  head: MrCommitRef;
  files: MrFileDiff[];
  fetchedAt: number;
  source: "local-git" | "remote-api" | "hybrid";
  localRepoStatus?: MrLocalRepoStatus;
}

export type ReviewRisk = "none" | "unknown" | "low" | "medium" | "high";

export interface ReviewHunkItem {
  id?: string;
  path?: string;
  hunk: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  endOldLine?: number;
  endNewLine?: number;
  codeSnippet?: string;
  title?: string;
  risk: ReviewRisk;
  reason: string;
  suggestion: string;
}

export type MrReviewEngineKind = "builtin-cli" | "local-cli" | "api-key" | "plugin";

export type MrLocalCliPreset = "gemini-api" | "custom";

export type MrApiEngineProtocol = "openai-compatible" | "gemini" | "anthropic";

export type MrApiEnginePreset =
  | "deepseek"
  | "kimi"
  | "mimo"
  | "gemini"
  | "openai"
  | "anthropic"
  | "custom";

export interface EngineReviewContextMeta {
  mode: string;
  complete: boolean;
  truncated?: boolean;
}

export interface EngineReviewResult {
  engineId: string;
  engineName: string;
  engineKind: MrReviewEngineKind;
  model: string;
  items: ReviewHunkItem[];
  context?: EngineReviewContextMeta;
  durationMs?: number;
  error?: string;
  updatedAt: number;
}

export interface SynthesizedReviewResult {
  synthesizerEngineId: string;
  synthesizerName: string;
  model: string;
  items: ReviewHunkItem[];
  inputsHash: string;
  updatedAt: number;
}

export interface MrReviewEngineConfig {
  id: string;
  name: string;
  kind: MrReviewEngineKind;
  enabled: boolean;
  cli?: string;
  cliPreset?: MrLocalCliPreset;
  command?: string;
  args?: string[];
  protocol?: MrApiEngineProtocol;
  preset?: MrApiEnginePreset;
  baseUrl?: string;
  model?: string;
  useProxy?: boolean;
}

export type MrCollaborationMode = "cross_review" | "load_balance";

export type MrShortcutAction =
  | "search"
  | "next_file"
  | "prev_file"
  | "toggle_read"
  | "file_comment"
  | "toggle_wrap"
  | "font_increase"
  | "font_decrease"
  | "font_reset"
  | "save_comment";

export type MrShortcutsConfig = Record<MrShortcutAction, string>;

export interface MrViewPrefs {
  diff_mode?: "split" | "unified";
  wrap_lines?: boolean;
  view_mode?: "tree" | "flat";
  unread_only?: boolean;
  hide_pure_move?: boolean;
  sort_by_churn?: boolean;
  sidebar_width?: number;
  main_sidebar_collapsed?: boolean;
  show_none_findings?: boolean;
}

export type MrFunnelFilterCategory =
  | "doc_only"
  | "rename_or_move"
  | "generated_or_noise";

export type MrTriageCategory =
  | "real_code"
  | MrFunnelFilterCategory
  | "custom_exclusion";

export interface MrFunnelConfig {
  l0_enabled: boolean;
  l1_enabled: boolean;
  l1_provider_id?: string;
  l1_model?: string;
  custom_prompt?: string;
  filter_categories: Array<Exclude<MrTriageCategory, "real_code">>;
}

export interface FileTriageEntry {
  canonicalUrl?: string;
  path: string;
  fingerprint?: string;
  layer: "l0" | "l1";
  category: MrTriageCategory;
  priority?: "high" | "medium" | "low" | "skip";
  skipDeepCr: boolean;
  reason?: string;
  summary?: string;
  providerId?: string;
  model?: string;
  updatedAt?: number;
}

export interface MrConfig {
  enabled: boolean;
  auto_review: boolean;
  mode: MrCollaborationMode;
  synthesizer_enabled: boolean;
  synthesizer_engine_id: string;
  max_concurrency: number;
  timeout_sec: number;
  diff_font_size?: number;
  view_prefs?: MrViewPrefs;
  shortcuts?: MrShortcutsConfig;
  workspace_dirs: string[];
  engines: MrReviewEngineConfig[];
  funnel?: MrFunnelConfig;
  custom_prompt?: string;
}

export type MrCommentSide = "old" | "new" | "file";

export interface MrReviewComment {
  id: string;
  canonicalUrl: string;
  path: string;
  hunkIndex?: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  codeSnippet?: string;
  body: string;
  sourceEngine?: string;
  sourceEngineId?: string;
  sourceModel?: string;
  risk?: ReviewRisk;
  headSha?: string;
  fileFingerprint?: string;
  createdAt: number;
  updatedAt: number;
}

export interface BrowserCookieEntry {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: "Strict" | "Lax" | "None" | string;
}

export interface HostAuthSessionSummary {
  host: string;
  platform?: MrPlatform;
  hasCookies: boolean;
  cookieCount: number;
  hasToken: boolean;
  updatedAt?: number;
  source?: "browser" | "token" | "cli";
}

export interface ApiEnginePresetMeta {
  preset: MrApiEnginePreset;
  label: string;
  protocol: MrApiEngineProtocol;
  baseUrl: string;
  defaultModel: string;
}

export interface LocalCliPresetMeta {
  preset: MrLocalCliPreset;
  label: string;
  command: string;
  defaultModel: string;
  suggestedModels: string[];
  detectedAvailable: boolean;
}

export interface ResolvedEngineSummary {
  id: string;
  name: string;
  kind: MrReviewEngineKind;
  enabled: boolean;
  cli?: string;
  cliPreset?: MrLocalCliPreset;
  command?: string;
  args?: string[];
  protocol?: MrApiEngineProtocol;
  preset?: MrApiEnginePreset;
  baseUrl?: string;
  model?: string;
  useProxy?: boolean;
  hasApiKey: boolean;
  maskedApiKey: string;
  batonReviewModels: string[];
  fallbackModels: string[];
  cliAvailable: boolean;
  available: boolean;
  unavailableReason?: string;
}

export interface MrHistoryEntry {
  canonicalUrl: string;
  platform: MrPlatform;
  host: string;
  projectPath: string;
  iid: string;
  title: string;
  baseSha: string;
  headSha: string;
  lastOpenedAt: number;
}

export interface MrReadFileEntry {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  readAt: number;
}

export interface StoredEngineReview {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  isLfs: boolean;
  engineId: string;
  model: string;
  result: EngineReviewResult;
  updatedAt: number;
}

export interface StoredSynthesis {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  isLfs: boolean;
  synthesizerId: string;
  inputsHash: string;
  result: SynthesizedReviewResult;
  updatedAt: number;
}

export interface MrRefreshStats {
  retainedRead: number;
  unchangedCount: number;
  modifiedCount: number;
  addedCount: number;
  removedCount: number;
  prunedCommentsCount?: number;
  retainedCommentsCount?: number;
  prunedCommentIds?: string[];
}

export interface MrReviewConfigSnapshot {
  l0Enabled: boolean;
  l0Categories: string[];
  l1Enabled: boolean;
  l1ProviderId: string | null;
  l1Model: string | null;
  l1CustomPromptHash: string;
  mode: MrCollaborationMode;
  engines: Array<{ id: string; model: string | null }>;
  customPromptHash: string;
  synthesizerEnabled: boolean;
  synthesizerEngineId: string | null;
  synthesizerModel: string | null;
  updatedAt?: string;
}

export type MrReviewDriftKind =
  | "l0_changed"
  | "l1_toggled"
  | "l1_config_changed"
  | "engines_added"
  | "engines_removed"
  | "engine_model_changed"
  | "mode_changed"
  | "custom_prompt_changed"
  | "synthesis_changed";

export interface MrReviewDriftSummary {
  hasDrift: boolean;
  changes: MrReviewDriftKind[];
  addedEngineIds: string[];
  removedEngineIds: string[];
  changedModelEngineIds: string[];
  willRerunL0: boolean;
  willRerunL1: boolean;
  willRerunL2: boolean;
  willRerunSynthesis: boolean;
}

export interface MrConfigResponse {
  config: MrConfig;
  engines: ResolvedEngineSummary[];
  presets: Record<MrApiEnginePreset, ApiEnginePresetMeta>;
  localCliPresets?: Record<MrLocalCliPreset, LocalCliPresetMeta>;
  authSessions: HostAuthSessionSummary[];
  history: MrHistoryEntry[];
  cloudAllowedHosts?: string[];
  thirdPartyDisclaimerAcceptedAt?: string | null;
  currentReviewConfigSnapshot?: MrReviewConfigSnapshot;
}

export interface UpdateMrCloudWhitelistRequest {
  acceptDisclaimer?: boolean;
  addHost?: UpdateCodeRabbitAddHostRequest;
  removeHost?: string;
}

export interface UpdateMrCloudWhitelistResponse extends MrConfigResponse {
  ok: boolean;
}

export interface MrAuthRequiredErrorPayload {
  error: "AUTH_REQUIRED";
  host: string;
  platform: MrPlatform;
  loginUrl: string;
  canonicalUrl: string;
  message: string;
}

export type MrLoadStage =
  | "auth"
  | "metadata"
  | "local_repo"
  | "fetching_refs"
  | "computing_diff"
  | "fetching_remote_diffs"
  | "hydrating"
  | "verifying_comments";

export interface MrLoadMeta {
  url: string;
  canonicalUrl: string;
  platform: MrPlatform;
  host: string;
  projectPath: string;
  iid: number | string;
  title: string;
  webUrl: string;
  base: MrCommitRef;
  head: MrCommitRef;
  repoFound: boolean;
  source: MrSnapshot["source"];
  localRepoStatus?: MrLocalRepoStatus;
}

export interface MrStateSnapshot {
  readFiles: MrReadFileEntry[];
  engineReviews: StoredEngineReview[];
  syntheses: StoredSynthesis[];
  comments?: MrReviewComment[];
  fileTriages?: FileTriageEntry[];
}

export interface MrReviewProgress {
  status: "in_progress" | "cancelled" | "error" | "completed";
  headSha: string;
  totalFiles: number;
  reviewedPaths: string[];
  remainingCount: number;
  updatedAt: string;
}

export interface MrLoadResponse {
  snapshot: MrSnapshot;
  fingerprints: Record<string, string>;
  markdownPath?: string;
  state: MrStateSnapshot;
  refreshSummary: MrRefreshStats | null;
  repoFound: boolean;
  reviewProgress?: MrReviewProgress | null;
  lastReviewConfigSnapshot?: MrReviewConfigSnapshot | null;
  currentReviewConfigSnapshot?: MrReviewConfigSnapshot;
  reviewDrift?: MrReviewDriftSummary | null;
}

export type MrLoadStreamEvent =
  | { type: "ping" }
  | {
      type: "progress";
      stage: MrLoadStage;
      message: string;
      loadedCount?: number;
      totalCount?: number;
    }
  | {
      type: "meta";
      meta: MrLoadMeta;
      markdownPath?: string;
      state: {
        readFiles: MrReadFileEntry[];
        comments?: MrReviewComment[];
      };
    }
  | {
      type: "files_chunk";
      files: MrFileDiff[];
      fingerprints: Record<string, string>;
      loadedCount: number;
      totalCount?: number;
    }
  | {
      type: "done";
      data: MrLoadResponse;
    }
  | ({ type: "auth_required" } & MrAuthRequiredErrorPayload)
  | { type: "error"; error: string };

export interface SaveMrCommentRequest {
  id?: string;
  canonicalUrl: string;
  path: string;
  hunkIndex?: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  codeSnippet?: string;
  body: string;
  sourceEngine?: string;
  sourceEngineId?: string;
  sourceModel?: string;
  risk?: ReviewRisk;
}

export type CreateMrCommentInput = SaveMrCommentRequest;

export interface SaveMrCommentResponse {
  ok: boolean;
  comment: MrReviewComment;
  comments: MrReviewComment[];
  markdownPath: string;
}

export interface DeleteMrCommentResponse {
  ok: boolean;
  comments: MrReviewComment[];
  markdownPath: string;
}

export interface ExportMrCommentsResponse {
  ok: boolean;
  markdownPath: string;
  commentCount: number;
}

export interface MrReadResponse {
  ok: boolean;
  readFiles: MrReadFileEntry[];
}

export interface MrLfsResponse {
  file: MrFileDiff;
  fingerprint: string;
}

export interface PickDirectoryRequest {
  prompt?: string;
  defaultPath?: string;
}

export interface PickDirectoryResponse {
  ok: boolean;
  cancelled?: boolean;
  supported?: boolean;
  path: string | null;
  error?: string;
}

export interface MrLocalSyncRequest {
  canonicalUrl: string;
  action: "pull_rebase";
}

export interface MrLocalSyncResponse {
  ok: boolean;
  localRepoStatus?: MrLocalRepoStatus;
  output?: string;
  dirty?: boolean;
  conflicted?: boolean;
  error?: string;
}

export type MrFunnelL1Status = "running" | "completed" | "skipped" | "disabled" | "error";

export type ReviewStreamEvent =
  | { type: "ping" }
  | {
      type: "funnel_stage";
      stage: "l0" | "l1_start" | "l1_progress" | "l1_done" | "l2_start";
      totalFiles: number;
      l0Filtered: number;
      l1Filtered: number;
      deepCrFiles: number;
      triages?: FileTriageEntry[];
      entries?: FileTriageEntry[];
      message?: string;
      providerId?: string;
      model?: string;
      l1Status?: MrFunnelL1Status;
      l1ProviderName?: string;
      l1Model?: string;
      l1InputCount?: number;
      l1CachedCount?: number;
      l1AnalyzedCount?: number;
      l1Done?: number;
      l1Total?: number;
      l1BatchIndex?: number;
      l1TotalBatches?: number;
      l1Reason?: string;
    }
  | {
      type: "engine_start";
      engineId: string;
      engineName: string;
      model: string;
      totalFiles?: number;
      fileCount?: number;
    }
  | {
      type: "engine_progress";
      engineId: string;
      engineName?: string;
      model?: string;
      path?: string;
      currentPath?: string;
      paths?: string[];
      clusterIndex?: number;
      totalClusters?: number;
      done?: number;
      total?: number;
      findingsCount?: number;
      message?: string;
    }
  | {
      type: "engine_finding";
      engineId: string;
      engineName?: string;
      model?: string;
      path: string;
      finding?: ReviewHunkItem;
      item?: ReviewHunkItem;
    }
  | {
      type: "engine_file_done";
      engineId: string;
      engineName?: string;
      model?: string;
      path: string;
      result: EngineReviewResult;
    }
  | { type: "engine_cached"; engineId: string; path?: string; result: EngineReviewResult }
  | {
      type: "engine_batch";
      engineId: string;
      engineName: string;
      model: string;
      path?: string;
      items: ReviewHunkItem[];
      done: number;
      total: number;
      context?: EngineReviewContextMeta;
    }
  | {
      type: "engine_done";
      engineId: string;
      engineName?: string;
      model?: string;
      path?: string;
      result?: EngineReviewResult;
      findingsCount?: number;
    }
  | { type: "engine_error"; engineId: string; engineName: string; path?: string; error: string }
  | { type: "synthesis_cached"; path?: string; result: SynthesizedReviewResult }
  | {
      type: "synthesis_start";
      synthesizerEngineId: string;
      synthesizerName: string;
      path?: string;
      totalFiles?: number;
      cachedFiles?: number;
      cleanFiles?: number;
    }
  | {
      type: "synthesis_file_done";
      path: string;
      result: SynthesizedReviewResult;
    }
  | {
      type: "synthesis_done";
      path?: string;
      result?: SynthesizedReviewResult;
      summary?: string;
    }
  | { type: "synthesis_error"; path?: string; error: string }
  | {
      type: "reviews_pruned";
      removedPaths: string[];
      removedEngineIds: string[];
      clearedSynthesis: boolean;
    }
  | {
      type: "comments_synced";
      comments: MrReviewComment[];
      markdownPath?: string;
      prunedCommentIds: string[];
    }
  | {
      type: "done";
      scope?: "file" | "mr";
      engines?: EngineReviewResult[];
      synthesis?: SynthesizedReviewResult | null;
      syntheses?: SynthesizedReviewResult[];
      skippedFiles?: string[];
      summary?: string;
      reviewedFiles?: number;
      totalFiles?: number;
      progress?: MrReviewProgress | null;
      comments?: MrReviewComment[];
      markdownPath?: string;
      prunedCommentIds?: string[];
      reviewConfigSnapshot?: MrReviewConfigSnapshot;
      byPath?: Record<
        string,
        {
          engines?: EngineReviewResult[];
          synthesis?: SynthesizedReviewResult | null;
        }
      >;
    }
  | {
      type: "cancelled";
      reviewedCount: number;
      totalFiles: number;
      remainingCount: number;
      progress?: MrReviewProgress | null;
    }
  | { type: "error"; error: string };

export interface OpenNativeHostLoginResult {
  requestId: string;
  host: string;
  platform?: string;
  cookies?: BrowserCookieEntry[];
  cancelled?: boolean;
  error?: string;
}

export interface ClearNativeHostCookiesResult {
  action: "clearCookies";
  requestId?: string;
  host: string;
  cleared?: number;
  ok: boolean;
  error?: string;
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
