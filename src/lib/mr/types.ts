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
  /** Provider target revision, distinct from the resolved GitHub merge base. */
  providerBaseSha?: string;
  head: MrCommitRef;
  files: MrFileDiff[];
  fetchedAt: number;
  source: "local-git" | "remote-api" | "hybrid";
  localRepoStatus?: MrLocalRepoStatus;
}

export type ReviewRisk = "none" | "unknown" | "low" | "medium" | "high";

export type SynthesisVerdict = "adopted" | "rejected" | "needs_verification";

export type MrCommentSide = "old" | "new" | "file";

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
  verdict?: SynthesisVerdict;
  sourceEngines?: string[];
  originalRisk?: ReviewRisk;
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

export type MrFunnelFilterCategory =
  | "doc_only"
  | "rename_or_move"
  | "generated_or_noise";

export type MrTriageCategory =
  | "real_code"
  | MrFunnelFilterCategory
  | "custom_exclusion";

export type MrTriageLayer = "l0" | "l1";

export type MrTriagePriority = "high" | "medium" | "low" | "skip";

export type MrFunnelL1Status =
  | "running"
  | "completed"
  | "skipped"
  | "disabled"
  | "error";

export interface FileTriageEntry {
  canonicalUrl?: string;
  path: string;
  fingerprint: string;
  layer: MrTriageLayer;
  category: MrTriageCategory;
  priority: MrTriagePriority;
  skipDeepCr: boolean;
  reason: string;
  summary?: string;
  semantic?: { summary: string; symbols: string[]; relations: string[]; complete: boolean };
  providerId?: string;
  model?: string;
  promptVersion?: string;
  updatedAt: number;
}

export interface MrFunnelConfig {
  l0_enabled: boolean;
  l1_enabled: boolean;
  l1_provider_id?: string;
  l1_model?: string;
  planner_enabled?: boolean;
  planner_provider_id?: string;
  planner_model?: string;
  planner_custom_prompt?: string;
  filter_categories: Exclude<MrTriageCategory, "real_code">[];
  custom_prompt?: string;
}

export interface EngineReviewContextMeta {
  /** Only incomplete risk verification rows carry evidence for explicit resume. */
  riskCheckpoint?: {
    headSha: string;
    baseSha: string;
    priority: "high" | "medium" | "low";
    summary: string;
    facts: string[];
    symbols: string[];
  };
  mode: string;
  complete: boolean;
  truncated?: boolean;
  parserVersion?: number;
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
  /** Built-in CLI identifier (e.g. "agy" | "codex") when kind is "builtin-cli". */
  cli?: string;
  /** Local CLI preset ("gemini-api" | "custom") when kind is "local-cli". */
  cliPreset?: MrLocalCliPreset;
  /** Executable or script command when kind is "local-cli". */
  command?: string;
  /** Argument list (supports {{model}} placeholder) when kind is "local-cli". */
  args?: string[];
  /** API wire protocol when kind is "api-key". */
  protocol?: MrApiEngineProtocol;
  /** Preset hint for API-key engines (e.g. "deepseek", "kimi", "gemini", "openai", "anthropic", "custom"). */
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

export type MrDiffMode = "split" | "unified";
export type MrTreeViewMode = "tree" | "flat";

export interface MrViewPrefs {
  diff_mode?: MrDiffMode;
  wrap_lines?: boolean;
  view_mode?: MrTreeViewMode;
  unread_only?: boolean;
  hide_pure_move?: boolean;
  sort_by_churn?: boolean;
  sidebar_width?: number;
  main_sidebar_collapsed?: boolean;
  show_none_findings?: boolean;
}

export interface MrConfig {
  enabled: boolean;
  auto_review: boolean;
  mode: MrCollaborationMode;
  synthesizer_enabled: boolean;
  synthesizer_engine_id: string;
  /** @deprecated Retained for configuration compatibility. Cross-review starts all eligible engines. */
  max_concurrency: number;
  timeout_sec: number;
  diff_font_size?: number;
  shortcuts?: MrShortcutsConfig;
  view_prefs?: MrViewPrefs;
  workspace_dirs: string[];
  engines: MrReviewEngineConfig[];
  funnel?: MrFunnelConfig;
  custom_prompt?: string;
}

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

export type MrReviewProgressStatus =
  | "in_progress"
  | "cancelled"
  | "error"
  | "completed";

export interface MrReviewProgress {
  riskReview?: true;
  reason?: "deadline" | "needs_verification";
  pendingPaths?: string[];
  status: MrReviewProgressStatus;
  headSha: string;
  totalFiles: number;
  reviewedPaths: string[];
  remainingCount: number;
  updatedAt: string;
}

export interface MrReviewConfigSnapshot {
  l0Enabled: boolean;
  l0Categories: string[];
  l1Enabled: boolean;
  l1ProviderId: string | null;
  l1Model: string | null;
  l1CustomPromptHash: string;
  l1AgentRuntime?: string;
  plannerConfigHash?: string;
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

export interface MrLoadResponse {
  snapshot: MrSnapshot;
  fingerprints: Record<string, string>;
  markdownPath?: string;
  state: {
    readFiles: unknown[];
    engineReviews: unknown[];
    syntheses: unknown[];
    comments: MrReviewComment[];
    fileTriages: FileTriageEntry[];
  };
  refreshSummary: unknown;
  repoFound: boolean;
  reviewProgress?: MrReviewProgress | null;
  lastReviewConfigSnapshot?: MrReviewConfigSnapshot | null;
  currentReviewConfigSnapshot?: MrReviewConfigSnapshot;
  reviewDrift?: MrReviewDriftSummary | null;
}
