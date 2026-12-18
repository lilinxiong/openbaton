import type { CodeRabbitPluginConfig, Config } from "../../config.js";
import type { ResolvedHostAuth } from "../../mr/auth.js";
import type { CliRunnerOverride } from "../../mr/engines.js";
import type { ReviewStreamEvent } from "../../mr/reviewer/types.js";
import type { MrStore } from "../../mr/store.js";
import type { MrFileDiff } from "../../mr/types.js";

export type CodeRabbitInstallSource = "official-script" | "homebrew" | "path" | "none";

export type PluginJobAction =
  | "install"
  | "update"
  | "uninstall"
  | "doctor"
  | "auth_login"
  | "auth_api_key"
  | "auth_logout";

export interface CodeRabbitAuthStatus {
  authenticated: boolean;
  user?: string | null;
  currentOrg?: string | null;
  region?: string | null;
  provider?: string | null;
  error?: string | null;
}

export interface PluginJobState {
  id: string;
  pluginId: "coderabbit";
  action: PluginJobAction;
  status: "running" | "completed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  logs: string[];
  exitCode?: number | null;
  error: string | null;
}

export interface CodeRabbitPluginStatus {
  id: "coderabbit";
  name: "CodeRabbit Review";
  installed: boolean;
  binaryPath: string | null;
  installSource: CodeRabbitInstallSource;
  version: string | null;
  auth: CodeRabbitAuthStatus;
  config: CodeRabbitPluginConfig;
  readyForReview: boolean;
  activeJob?: PluginJobState | null;
  lastJob?: PluginJobState | null;
  job?: PluginJobState | null;
  doctor?: {
    ok: boolean;
    summary?: string;
    checkedAt?: string;
  } | null;
}

export interface PluginSubprocessRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
}

export interface PluginSubprocessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export type PluginSubprocessRunner = (
  req: PluginSubprocessRequest,
) => Promise<PluginSubprocessResult>;

export interface RunCodeRabbitPluginActionOptions {
  action: PluginJobAction;
  apiKey?: string;
  region?: string;
  purgeData?: boolean;
  config?: Config;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  onLog?: (line: string) => void;
  signal?: AbortSignal;
  timeoutMs?: number;
  subprocessRunner?: PluginSubprocessRunner;
}

export interface RunCodeRabbitPluginActionResult {
  ok: boolean;
  action: PluginJobAction;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface RunCodeRabbitMrReviewOptions {
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
  files: readonly MrFileDiff[];
  changedPaths?: readonly string[];
  excludedPaths?: readonly string[];
  repoDir?: string;
  config: Config;
  auth?: ResolvedHostAuth;
  sourceBranch?: string;
  targetBranch?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  store?: MrStore;
  fingerprintsByPath?: ReadonlyMap<string, { fingerprint: string; isLfs: boolean }>;
  onEvent?: (event: ReviewStreamEvent) => void | Promise<void>;
  cliRunnerOverride?: CliRunnerOverride;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export const STATUS_PROBE_TIMEOUT_MS = 5_000;
export const GIT_OP_TIMEOUT_MS = 15_000;
export const WORKTREE_CHECKOUT_TIMEOUT_MS = 60_000;
export const DEFAULT_PLUGIN_ACTION_TIMEOUT_MS = 120_000;
export const AUTH_LOGIN_TIMEOUT_MS = 180_000;
export const DEFAULT_REVIEW_TIMEOUT_MS = 180_000;
