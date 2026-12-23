import type { UpdateCodeRabbitAddHostRequest } from "./plugins";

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

export type MrPrepareStage = "waiting" | "discover" | "clone_ssh" | "clone_https" | "check" | "fetch" | "checkout" | "rebase" | "readme" | "lfs" | "done";
export type MrPrepareProgressKind = "receiving" | "resolving" | "checkout" | "lfs";

export interface MrPrepareResponse {
  stage?: MrPrepareStage;
  percent?: number;
  progressKind?: MrPrepareProgressKind;
  notes?: string[];
  state: "preparing" | "ready" | "error" | "disabled";
  localRepoStatus?: MrLocalRepoStatus;
  error?: string;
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
  providerBaseSha?: string;
  head: MrCommitRef;
  files: MrFileDiff[];
  fetchedAt: number;
  source: "local-git" | "remote-api" | "hybrid";
  localRepoStatus?: MrLocalRepoStatus;
}

export type ReviewRisk = "none" | "unknown" | "low" | "medium" | "high";

export type SynthesisVerdict = "adopted" | "rejected" | "needs_verification";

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
  verdict?: SynthesisVerdict;
  sourceEngines?: string[];
  originalRisk?: ReviewRisk;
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
  | "expand_context_before"
  | "expand_context_after"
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
  planner_enabled?: boolean;
  planner_provider_id?: string;
  planner_model?: string;
  planner_custom_prompt?: string;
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
  l1AgentRuntime?: string;
  plannerConfigHash?: string;
  l1CustomPromptHash: string;
  mode: MrCollaborationMode;
  engines: Array<{ id: string; model: string | null; agentRuntime?: string }>;
  customPromptHash: string;
  synthesizerEnabled: boolean;
  synthesizerEngineId: string | null;
  synthesizerModel: string | null;
  synthesizerAgentRuntime?: string;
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
  defaultPlannerPrompt?: string;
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
  providerBaseSha?: string;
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
  riskReview?: true;
  reason?: "deadline" | "needs_verification";
  pendingPaths?: string[];
  status: "in_progress" | "cancelled" | "error" | "completed";
  headSha: string;
  totalFiles: number;
  reviewedPaths: string[];
  remainingCount: number;
  updatedAt: string;
}

export interface MrLoadResponse {
  reviewPlan?: import("./mr-stream").ReviewPlan;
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

export type {
  MrFunnelL1Status,
  MrLoadStreamEvent,
  ReviewStreamEvent,
  SynthesisConfirmationFailedEngine,
  SynthesisConfirmationSucceededEngine,
} from "./mr-stream";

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
