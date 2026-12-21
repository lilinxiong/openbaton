export const PACKAGE_NAME = "@zhouliuya/openbaton";
export const DEFAULT_REGISTRY_URL = "https://registry.npmjs.org";
export const DEFAULT_UPDATE_CHECK_TTL_MS = 60 * 60 * 1000;
export const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
export const LOCAL_CHECKOUT_UPDATE_HINT = "python3 scripts/update_local_baton.py";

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

export interface UpdateProgressEvent {
  stage: UpdateStage;
  message: string;
  logLine?: string;
  stream?: "stdout" | "stderr" | "info";
  timestamp: string;
  currentVersion?: string;
  targetVersion?: string | null;
}

export interface UpdateCheckResult {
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
}

export interface PackageManagerCommand {
  manager: "npm" | "bun" | "pnpm";
  command: string;
  args: string[];
  specifier: string;
}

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
  command?: PackageManagerCommand | null;
  synced: boolean;
  appRefreshed: boolean;
  appRefreshWarning?: string;
  newBatonPath?: string | null;
  logs: string[];
  message: string;
  hint?: string;
  error?: string;
  check?: UpdateCheckResult;
}

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  statusText?: string;
  json(): Promise<unknown>;
  text?(): Promise<string>;
}

export type UpdateFetchLike = (
  url: string,
  init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<FetchResponseLike>;

export interface SubprocessRequest {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
}

export interface SubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type SubprocessRunner = (req: SubprocessRequest) => Promise<SubprocessResult>;

export interface DetectInstallMethodOptions {
  packageRoot?: string;
  binPath?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface CheckForUpdateOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  packageRoot?: string;
  binPath?: string;
  currentVersion?: string;
  version?: string;
  force?: boolean;
  registryUrl?: string;
  cacheTtlMs?: number;
  now?: () => number;
  fetchImpl?: UpdateFetchLike;
}

export interface ApplySelfUpdateOptions extends CheckForUpdateOptions {
  onProgress?: (event: UpdateProgressEvent) => void;
  spawnImpl?: SubprocessRunner;
  newBatonPath?: string;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export interface UpdateCheckCachePayload {
  packageName: string;
  currentVersion: string;
  latestVersion: string | null;
  targetVersion: string | null;
  targetSpecifier: string;
  registryUrl: string;
  checkedAt: string;
  distTags?: Record<string, string>;
}

export interface ResolvedUpdateContext {
  cwd: string;
  baseEnv: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  pkgRoot: string;
  installMethod: InstallMethod;
  currentVersion: string;
  effectiveEnv: NodeJS.ProcessEnv;
  preferredRegistry: string;
  candidates: string[];
}
