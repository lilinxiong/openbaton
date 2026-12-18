import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../../types.js";
import {
  defaultCodeRabbitPluginConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  loadConfig,
  saveConfig,
  type CodeRabbitPluginConfig,
  type Config,
} from "../config.js";
import { resolveHostAuth, type ResolvedHostAuth } from "../mr/auth.js";
import { snapFindingToDiff } from "../mr/context.js";
import {
  canonicalPath,
  createLineBuffer,
  defaultCliRunner,
  isExecutableFile,
  pathExecutableCandidates,
  stripMrAuthEnv,
  type CliRunnerOverride,
} from "../mr/engines.js";
import { ensureCommitsInBareRepo, normalizeGitRemoteUrl } from "../mr/git-diff.js";
import type { ReviewStreamEvent } from "../mr/reviewer.js";
import type { MrStore } from "../mr/store.js";
import type {
  EngineReviewResult,
  MrCommentSide,
  MrFileDiff,
  ReviewHunkItem,
  ReviewRisk,
} from "../mr/types.js";
import { parseMrUrl } from "../mr/url.js";
import { configPath, hostHome } from "../paths.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
  resolveEffectiveProxyFromParts,
} from "../proxy.js";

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

const STATUS_PROBE_TIMEOUT_MS = 5_000;
const GIT_OP_TIMEOUT_MS = 15_000;
const WORKTREE_CHECKOUT_TIMEOUT_MS = 60_000;
const DEFAULT_PLUGIN_ACTION_TIMEOUT_MS = 120_000;
const AUTH_LOGIN_TIMEOUT_MS = 180_000;
const DEFAULT_REVIEW_TIMEOUT_MS = 180_000;

function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const msg =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "Operation aborted";
  return Object.assign(new Error(msg), { name: "AbortError" });
}

export function defaultPluginSubprocessRunner(
  req: PluginSubprocessRequest,
): Promise<PluginSubprocessResult> {
  if (req.signal?.aborted) {
    return Promise.reject(makeAbortError(req.signal.reason));
  }

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(req.command, req.args, {
        cwd: req.cwd,
        env: req.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new Error(
          `Failed to spawn ${req.command}: ${redactProxyCredentials(
            error instanceof Error ? error.message : String(error),
          )}`,
        ),
      );
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let aborted = false;
    let timedOutMessage: string | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const killChild = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
        forceKillTimer = setTimeout(() => {
          if (!child.killed) child.kill("SIGKILL");
        }, 1_000);
      }
    };

    const timeoutMs = req.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOutMessage = `${req.command} timed out after ${timeoutMs}ms`;
            killChild();
          }, timeoutMs)
        : undefined;

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      req.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutChunks.push(buf);
      if (req.onStdoutChunk) {
        try {
          req.onStdoutChunk(buf.toString("utf8"));
        } catch {
          // ignore streaming callback errors
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrChunks.push(buf);
      if (req.onStderrChunk) {
        try {
          req.onStderrChunk(buf.toString("utf8"));
        } catch {
          // ignore streaming callback errors
        }
      }
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        new Error(
          `${req.command} process error: ${redactProxyCredentials(error.message)}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(makeAbortError(req.signal?.reason));
        return;
      }
      if (timedOutMessage) {
        reject(new Error(timedOutMessage));
        return;
      }
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function buildPluginProxyEnv(
  config: Config | undefined,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const effectiveProxy = resolveEffectiveProxyFromParts(config?.proxy, undefined);
  if (effectiveProxy && hasProxyUrlFields(effectiveProxy)) {
    return applyProxyEnv(baseEnv, effectiveProxy);
  }
  return { ...baseEnv };
}

function codeRabbitExeNames(): string[] {
  return process.platform === "win32"
    ? ["coderabbit.exe", "coderabbit.cmd", "coderabbit"]
    : ["coderabbit"];
}

/**
 * Resolve the CodeRabbit CLI binary across explicit override, standard user/homebrew paths, and PATH.
 */
export function resolveCodeRabbitBinary(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = (env.BATON_CODERABBIT_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names = codeRabbitExeNames();
  const home = hostHome(env);
  const candidates: string[] = [];

  if (home) {
    for (const name of names) {
      candidates.push(path.join(home, ".local", "bin", name));
    }
  }
  if (process.platform !== "win32") {
    candidates.push("/opt/homebrew/bin/coderabbit", "/usr/local/bin/coderabbit");
  }
  candidates.push(...pathExecutableCandidates(env, names));

  for (const raw of candidates) {
    const candidate = path.resolve(raw);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Detect how a resolved CodeRabbit binary was installed.
 */
export function detectCodeRabbitInstallSource(
  binaryPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
): CodeRabbitInstallSource {
  if (!binaryPath || !binaryPath.trim()) {
    return "none";
  }
  const resolved = path.resolve(binaryPath);
  const real = canonicalPath(resolved);
  const home = hostHome(env);

  if (home) {
    const localBinDir = path.resolve(home, ".local", "bin");
    const coderabbitDir = path.resolve(home, ".coderabbit");
    if (
      isInsideDir(resolved, localBinDir) ||
      isInsideDir(real, localBinDir) ||
      isInsideDir(resolved, coderabbitDir) ||
      isInsideDir(real, coderabbitDir)
    ) {
      return "official-script";
    }
  }

  if (
    resolved.startsWith("/opt/homebrew/") ||
    real.startsWith("/opt/homebrew/") ||
    real.includes("/Caskroom/coderabbit") ||
    real.includes("/Cellar/coderabbit")
  ) {
    return "homebrew";
  }

  return "path";
}

function parseVersionText(stdout: string): string | null {
  const firstLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return null;
  const semverMatch = /\bv?(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/.exec(firstLine);
  if (semverMatch) return semverMatch[1];
  return firstLine.replace(/^coderabbit\s+/i, "").trim() || null;
}

function extractFirstJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return isRecord(parsed) ? parsed : null;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start !== -1 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
        return isRecord(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseAuthStatusOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): CodeRabbitAuthStatus {
  const obj = extractFirstJsonObject(stdout) ?? extractFirstJsonObject(stderr);
  if (obj) {
    const authenticated = obj.authenticated === true;
    const errorText = nullableString(obj.error ?? obj.message);
    return {
      authenticated,
      user: nullableString(obj.user ?? obj.username ?? obj.email),
      currentOrg: nullableString(obj.currentOrg ?? obj.current_org ?? obj.org),
      region: nullableString(obj.region),
      provider: nullableString(obj.provider),
      ...(errorText ? { error: redactProxyCredentials(errorText) } : {}),
    };
  }

  const rawErr = redactProxyCredentials((stderr || stdout).trim());
  return {
    authenticated: false,
    ...(exitCode !== 0 && rawErr ? { error: rawErr } : {}),
  };
}

/**
 * Probe CodeRabbit CLI binary, version, and authentication status without throwing on probe failures.
 */
export async function getCodeRabbitStatus(options: {
  config?: Config;
  env?: NodeJS.ProcessEnv;
  subprocessRunner?: PluginSubprocessRunner;
} = {}): Promise<CodeRabbitPluginStatus> {
  const env = options.env ?? process.env;
  const runner = options.subprocessRunner ?? defaultPluginSubprocessRunner;
  const binaryPath = resolveCodeRabbitBinary(env);
  const installSource = detectCodeRabbitInstallSource(binaryPath, env);
  const pluginConfig: CodeRabbitPluginConfig = options.config?.plugins?.coderabbit
    ? {
        enabled: options.config.plugins.coderabbit.enabled,
        ...(options.config.plugins.coderabbit.disclaimer_accepted_at
          ? { disclaimer_accepted_at: options.config.plugins.coderabbit.disclaimer_accepted_at }
          : {}),
        allowed_hosts: [...options.config.plugins.coderabbit.allowed_hosts],
      }
    : defaultCodeRabbitPluginConfig();

  if (!binaryPath) {
    return {
      id: "coderabbit",
      name: "CodeRabbit Review",
      installed: false,
      binaryPath: null,
      installSource: "none",
      version: null,
      auth: { authenticated: false },
      config: pluginConfig,
      readyForReview: false,
    };
  }

  const probeEnv = buildPluginProxyEnv(options.config, env);
  let version: string | null = null;
  let auth: CodeRabbitAuthStatus = { authenticated: false };

  try {
    const versionRes = await runner({
      command: binaryPath,
      args: ["--version"],
      env: probeEnv,
      timeoutMs: STATUS_PROBE_TIMEOUT_MS,
    });
    if (versionRes.exitCode === 0) {
      version = parseVersionText(versionRes.stdout);
    }
  } catch {
    // Probe never throws
  }

  try {
    const authRes = await runner({
      command: binaryPath,
      args: ["auth", "status", "--agent"],
      env: probeEnv,
      timeoutMs: STATUS_PROBE_TIMEOUT_MS,
    });
    auth = parseAuthStatusOutput(authRes.stdout, authRes.stderr, authRes.exitCode);
  } catch (error) {
    auth = {
      authenticated: false,
      error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
    };
  }

  const effectiveDisclaimer =
    pluginConfig.disclaimer_accepted_at?.trim() ||
    getGlobalThirdPartyDisclaimerAcceptedAt(options.config);
  const unifiedHosts = options.config ? getUnifiedCloudAllowedHosts(options.config) : [];
  const hasAllowedHosts = pluginConfig.allowed_hosts.length > 0 || unifiedHosts.length > 0;
  const readyForReview = Boolean(
    pluginConfig.enabled &&
      effectiveDisclaimer &&
      hasAllowedHosts &&
      auth.authenticated,
  );

  return {
    id: "coderabbit",
    name: "CodeRabbit Review",
    installed: true,
    binaryPath,
    installSource,
    version,
    auth,
    config: pluginConfig,
    readyForReview,
  };
}

/**
 * Execute a CodeRabbit plugin lifecycle or authentication action with secret-redacted streaming logs.
 */
export async function runCodeRabbitPluginAction(
  options: RunCodeRabbitPluginActionOptions,
): Promise<RunCodeRabbitPluginActionResult> {
  const env = options.env ?? process.env;
  const runner = options.subprocessRunner ?? defaultPluginSubprocessRunner;
  const trimmedApiKey = options.apiKey?.trim() || "";

  const redact = (text: string): string => {
    let out = redactProxyCredentials(text);
    if (trimmedApiKey) {
      out = out.split(trimmedApiKey).join("***");
    }
    return out;
  };

  const emitLogLine = (line: string) => {
    const clean = redact(line.replace(/\r$/, ""));
    if (clean.trim()) {
      options.onLog?.(clean);
    }
  };

  const runCommandWithLogs = async (
    command: string,
    args: string[],
    timeoutMs: number,
  ): Promise<PluginSubprocessResult> => {
    let sawStream = false;
    const outBuf = createLineBuffer((line) => {
      emitLogLine(line);
    });
    const errBuf = createLineBuffer((line) => {
      emitLogLine(line);
    });

    const res = await runner({
      command,
      args,
      cwd: options.cwd,
      env: buildPluginProxyEnv(options.config, env),
      timeoutMs,
      signal: options.signal,
      onStdoutChunk: (chunk) => {
        sawStream = true;
        outBuf.push(chunk);
      },
      onStderrChunk: (chunk) => {
        sawStream = true;
        errBuf.push(chunk);
      },
    });
    outBuf.flush();
    errBuf.flush();

    if (!sawStream) {
      if (res.stdout) {
        for (const line of res.stdout.split("\n")) {
          emitLogLine(line);
        }
      }
      if (res.stderr) {
        for (const line of res.stderr.split("\n")) {
          emitLogLine(line);
        }
      }
    }

    return {
      exitCode: res.exitCode,
      stdout: redact(res.stdout),
      stderr: redact(res.stderr),
    };
  };

  const requireBinary = (): string => {
    const bin = resolveCodeRabbitBinary(env);
    if (!bin) {
      throw new Error("CodeRabbit CLI is not installed");
    }
    return bin;
  };

  switch (options.action) {
    case "install": {
      const isWin = process.platform === "win32";
      const command = isWin ? "powershell" : "sh";
      const args = isWin
        ? [
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            "irm https://cli.coderabbit.ai/install.ps1 | iex",
          ]
        : ["-c", "curl -fsSL https://cli.coderabbit.ai/install.sh | sh"];
      emitLogLine(`Installing CodeRabbit CLI via ${isWin ? "PowerShell installer" : "official install script"}...`);
      const res = await runCommandWithLogs(
        command,
        args,
        options.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `CodeRabbit install failed (exit ${res.exitCode})`,
        );
      }
      return { ok: true, action: options.action, ...res };
    }

    case "update": {
      const binaryPath = requireBinary();
      const source = detectCodeRabbitInstallSource(binaryPath, env);
      const command = source === "homebrew" ? "brew" : binaryPath;
      const args = source === "homebrew" ? ["upgrade", "--cask", "coderabbit"] : ["update"];
      emitLogLine(`Updating CodeRabbit CLI (${source})...`);
      const res = await runCommandWithLogs(
        command,
        args,
        options.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `CodeRabbit update failed (exit ${res.exitCode})`,
        );
      }
      return { ok: true, action: options.action, ...res };
    }

    case "uninstall": {
      const binaryPath = resolveCodeRabbitBinary(env);
      const source = detectCodeRabbitInstallSource(binaryPath, env);
      const home = hostHome(env);
      let stdout = "";
      let stderr = "";
      let exitCode: number | null = 0;

      if (source === "official-script" && binaryPath) {
        fs.rmSync(binaryPath, { force: true });
        if (home) {
          const localBin = path.join(home, ".local", "bin", path.basename(binaryPath));
          if (localBin !== binaryPath) {
            fs.rmSync(localBin, { force: true });
          }
        }
        emitLogLine(`Removed official-script binary at ${binaryPath}`);
      } else if (source === "homebrew") {
        emitLogLine("Uninstalling CodeRabbit via Homebrew...");
        const res = await runCommandWithLogs(
          "brew",
          ["uninstall", "--cask", "coderabbit"],
          options.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
        );
        stdout = res.stdout;
        stderr = res.stderr;
        exitCode = res.exitCode;
        if (res.exitCode !== 0) {
          throw new Error(
            res.stderr.trim() || res.stdout.trim() || `Homebrew uninstall failed (exit ${res.exitCode})`,
          );
        }
      } else if (binaryPath) {
        emitLogLine(`Binary at ${binaryPath} is managed outside Baton (${source}); left intact.`);
      } else {
        emitLogLine("CodeRabbit binary not present; cleaning configuration.");
      }

      if (options.purgeData === true && home) {
        const crDataDir = path.join(home, ".coderabbit");
        const crConfigDir = path.join(home, ".config", "coderabbit");
        fs.rmSync(crDataDir, { recursive: true, force: true });
        fs.rmSync(crConfigDir, { recursive: true, force: true });
        emitLogLine(`Purged CodeRabbit data directories (${crDataDir}, ${crConfigDir})`);
      }

      if (options.cwd && fs.existsSync(configPath(options.cwd, { env }))) {
        const current = loadConfig(options.cwd, { env });
        if (current.plugins?.coderabbit) {
          const nextConfig: Config = {
            ...current,
            plugins: {
              ...current.plugins,
              coderabbit: {
                ...current.plugins.coderabbit,
                enabled: false,
              },
            },
          };
          saveConfig(options.cwd, nextConfig, { env });
          emitLogLine("Disabled plugins.coderabbit in config.toml");
        }
      }

      return { ok: true, action: options.action, exitCode, stdout, stderr };
    }

    case "doctor": {
      const binaryPath = requireBinary();
      emitLogLine("Running CodeRabbit doctor...");
      const res = await runCommandWithLogs(
        binaryPath,
        ["doctor"],
        options.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `CodeRabbit doctor failed (exit ${res.exitCode})`,
        );
      }
      return { ok: true, action: options.action, ...res };
    }

    case "auth_login": {
      const binaryPath = requireBinary();
      emitLogLine("Starting CodeRabbit interactive/agent login...");
      const res = await runCommandWithLogs(
        binaryPath,
        ["auth", "login", "--agent"],
        options.timeoutMs ?? AUTH_LOGIN_TIMEOUT_MS,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `CodeRabbit login failed (exit ${res.exitCode})`,
        );
      }
      return { ok: true, action: options.action, ...res };
    }

    case "auth_api_key": {
      const binaryPath = requireBinary();
      if (!trimmedApiKey) {
        throw new Error("CodeRabbit API key must not be empty");
      }
      const cleanRegion = options.region?.trim();
      if (cleanRegion && /[\s\r\n]/.test(cleanRegion)) {
        throw new Error("Invalid CodeRabbit region");
      }
      const args = [
        "auth",
        "login",
        "--api-key",
        trimmedApiKey,
        ...(cleanRegion ? ["--region", cleanRegion] : []),
      ];
      emitLogLine(
        `Authenticating CodeRabbit with API key (***)${cleanRegion ? ` in region ${cleanRegion}` : ""}...`,
      );
      const res = await runCommandWithLogs(
        binaryPath,
        args,
        options.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          redact(res.stderr.trim() || res.stdout.trim() || `CodeRabbit API key login failed (exit ${res.exitCode})`),
        );
      }
      return { ok: true, action: options.action, ...res };
    }

    case "auth_logout": {
      const binaryPath = requireBinary();
      emitLogLine("Logging out of CodeRabbit...");
      const res = await runCommandWithLogs(
        binaryPath,
        ["auth", "logout"],
        options.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
      );
      if (res.exitCode !== 0) {
        throw new Error(
          res.stderr.trim() || res.stdout.trim() || `CodeRabbit logout failed (exit ${res.exitCode})`,
        );
      }
      return { ok: true, action: options.action, ...res };
    }
  }
}

/**
 * Default-deny hard-gate for CodeRabbit MR reviews.
 * Verifies plugin enablement, disclaimer acceptance, MR URL host, and local repo origin host.
 */
export function assertCodeRabbitHostAllowed(options: {
  config?: Config;
  canonicalUrl: string;
  repoDir?: string;
}): void {
  const cr = options.config?.plugins?.coderabbit;
  if (!cr || cr.enabled !== true) {
    throw new Error("CodeRabbit Review plugin is disabled");
  }
  const effectiveDisclaimer =
    cr.disclaimer_accepted_at?.trim() || getGlobalThirdPartyDisclaimerAcceptedAt(options.config);
  if (!effectiveDisclaimer) {
    throw new Error("CodeRabbit Review disclaimer has not been accepted");
  }

  const unifiedHosts = options.config ? getUnifiedCloudAllowedHosts(options.config) : [];
  const allowed = new Set(
    [...cr.allowed_hosts, ...unifiedHosts]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowed.size === 0) {
    throw new Error(
      "CodeRabbit Review host whitelist is empty (default-deny): add the target Git host in Plugins before running",
    );
  }

  let urlHost: string;
  try {
    urlHost = new URL(options.canonicalUrl).host.toLowerCase();
  } catch {
    throw new Error(`Invalid MR/PR URL for CodeRabbit host whitelist check: "${options.canonicalUrl}"`);
  }

  if (!allowed.has(urlHost)) {
    throw new Error(
      `Host "${urlHost}" is not in CodeRabbit allowed_hosts whitelist`,
    );
  }

  if (options.repoDir && fs.existsSync(options.repoDir)) {
    const res = spawnSync("git", ["-C", options.repoDir, "remote", "get-url", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim()) {
      const rawRemote = res.stdout.trim();
      const normalized = normalizeGitRemoteUrl(rawRemote);
      if (!normalized) {
        throw new Error(
          `Unable to verify local repository origin remote host against CodeRabbit whitelist`,
        );
      }
      const remoteHost = normalized.host.toLowerCase();
      const isSshScheme = /^ssh:\/\//i.test(rawRemote);
      const remoteAllowed =
        allowed.has(remoteHost) ||
        (isSshScheme && allowed.has(normalized.hostname.toLowerCase()));
      if (!remoteAllowed) {
        throw new Error(
          `Local repository origin remote host "${remoteHost}" is not in CodeRabbit allowed_hosts whitelist`,
        );
      }
    }
  }
}

function isSafeGitShaOrRef(value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.startsWith("-") && !/[\s\0]/.test(trimmed);
}

function runGitChecked(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): string {
  const res = spawnSync("git", args, {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: options.timeoutMs ?? GIT_OP_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    const detail = redactProxyCredentials(
      (res.stderr || res.stdout || `git ${args[0]} failed`).trim(),
    );
    throw new Error(detail);
  }
  return (res.stdout || "").trim();
}

function runGitOptional(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: options.timeoutMs ?? GIT_OP_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

function scrubBareGitConfig(bareDir: string): void {
  const cfgPath = path.join(bareDir, "config");
  if (!fs.existsSync(cfgPath)) return;
  const raw = fs.readFileSync(cfgPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let skipSection = false;

  for (const line of lines) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      const header = sectionMatch[1].trim().toLowerCase();
      skipSection =
        header.startsWith("remote ") ||
        header === "remote" ||
        header.startsWith("http") ||
        header.startsWith("https") ||
        header.startsWith("credential") ||
        header.startsWith("url ");
      if (!skipSection) {
        kept.push(line);
      }
      continue;
    }
    if (skipSection) continue;
    if (/^\s*(extraheader|cookiefile|askpass|password|token)\s*=/i.test(line)) {
      continue;
    }
    kept.push(line);
  }

  fs.writeFileSync(cfgPath, `${kept.join("\n").trimEnd()}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function buildCodeRabbitReviewEnv(
  config: Config,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const stripped = stripMrAuthEnv(baseEnv);
  for (const key of Object.keys(stripped)) {
    const upper = key.toUpperCase();
    if (
      upper === "GIT_ASKPASS" ||
      upper === "SSH_ASKPASS" ||
      upper === "GIT_CONFIG_PARAMETERS" ||
      upper === "GIT_CONFIG_COUNT" ||
      upper.startsWith("GIT_CONFIG_KEY_") ||
      upper.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete stripped[key];
    }
  }
  stripped.GIT_TERMINAL_PROMPT = "0";
  return buildPluginProxyEnv(config, stripped);
}

function mapCodeRabbitSeverity(eventType: string, rawSeverity: unknown): ReviewRisk {
  if (eventType === "unverified_finding") {
    return "unknown";
  }
  const normalized =
    typeof rawSeverity === "string" ? rawSeverity.trim().toLowerCase() : "";
  if (normalized === "critical" || normalized === "major" || normalized === "high") {
    return "high";
  }
  if (normalized === "minor" || normalized === "medium") {
    return "medium";
  }
  if (normalized === "trivial" || normalized === "info" || normalized === "low") {
    return "low";
  }
  return "unknown";
}

function normalizePosixPath(p: string): string {
  return p.replaceAll("\\", "/");
}

function matchTargetFile(
  rawPath: string | undefined,
  files: readonly MrFileDiff[],
): MrFileDiff | null {
  if (!rawPath) {
    return files.length === 1 ? files[0] : null;
  }
  const clean = normalizePosixPath(rawPath.trim()).replace(/^\.\//, "");
  if (!clean) {
    return files.length === 1 ? files[0] : null;
  }
  const exact = files.find(
    (f) =>
      normalizePosixPath(f.path) === clean ||
      normalizePosixPath(f.oldPath) === clean,
  );
  if (exact) return exact;

  const suffixMatches = files.filter((f) => {
    const norm = normalizePosixPath(f.path);
    return norm.endsWith(`/${clean}`) || clean.endsWith(`/${norm}`);
  });
  if (suffixMatches.length === 1) return suffixMatches[0];
  return files.length === 1 ? files[0] : null;
}

function positiveIntOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function extractSuggestionText(obj: Record<string, unknown>): string {
  const direct = nullableString(
    obj.suggestion ?? obj.fix ?? obj.recommendation ?? obj.proposedFix,
  );
  if (direct) return direct;
  const committable = obj.committableSuggestion ?? obj.committable_suggestion;
  if (typeof committable === "string" && committable.trim()) {
    return committable.trim();
  }
  if (isRecord(committable)) {
    const inner = nullableString(committable.code ?? committable.diff ?? committable.suggestion);
    if (inner) return inner;
  }
  return "";
}

function parseCodeRabbitNdjsonFinding(
  obj: Record<string, unknown>,
  eventType: string,
  targetFiles: readonly MrFileDiff[],
): { file: MrFileDiff; item: ReviewHunkItem } | null {
  const rawPath = nullableString(
    obj.file ?? obj.path ?? obj.filePath ?? obj.filename,
  ) ?? undefined;
  const matched = matchTargetFile(rawPath, targetFiles);
  if (!matched) return null;

  const lineRange = isRecord(obj.lineRange)
    ? obj.lineRange
    : isRecord(obj.lines)
      ? obj.lines
      : undefined;

  const newLine = positiveIntOrUndefined(
    obj.newLine ??
      obj.new_line ??
      obj.line ??
      obj.startLine ??
      obj.start_line ??
      obj.lineNumber ??
      lineRange?.start,
  );
  const endNewLine = positiveIntOrUndefined(
    obj.endNewLine ?? obj.end_new_line ?? obj.endLine ?? obj.end_line ?? lineRange?.end,
  );
  const oldLine = positiveIntOrUndefined(obj.oldLine ?? obj.old_line);
  const endOldLine = positiveIntOrUndefined(obj.endOldLine ?? obj.end_old_line);

  let side: MrCommentSide | undefined;
  if (obj.side === "old" || obj.side === "new" || obj.side === "file") {
    side = obj.side;
  } else if (oldLine !== undefined && newLine === undefined) {
    side = "old";
  }

  const title = nullableString(obj.title ?? obj.shortTitle ?? obj.category) ?? undefined;
  const reason =
    nullableString(
      obj.description ?? obj.message ?? obj.reason ?? obj.comment ?? obj.body ?? obj.title,
    ) ?? "CodeRabbit finding";
  const suggestion = extractSuggestionText(obj);
  const codeSnippet =
    nullableString(obj.codeSnippet ?? obj.code_snippet ?? obj.code ?? obj.snippet) ??
    undefined;
  const risk = mapCodeRabbitSeverity(
    eventType,
    obj.severity ?? obj.risk ?? obj.level,
  );

  const snapped = snapFindingToDiff(matched, {
    id: crypto.randomUUID(),
    path: matched.path,
    hunk: 0,
    ...(side ? { side } : {}),
    ...(oldLine !== undefined ? { oldLine } : {}),
    ...(newLine !== undefined ? { newLine } : {}),
    ...(endOldLine !== undefined ? { endOldLine } : {}),
    ...(endNewLine !== undefined ? { endNewLine } : {}),
    ...(codeSnippet ? { codeSnippet } : {}),
    ...(title ? { title } : {}),
    risk,
    reason,
    suggestion,
  });

  return {
    file: matched,
    item: {
      ...snapped,
      id: snapped.id ?? crypto.randomUUID(),
      path: matched.path,
    },
  };
}

function parseYamlScalarItem(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    if (trimmed.startsWith('"')) {
      try {
        return JSON.parse(trimmed) as string;
      } catch {
        return trimmed.slice(1, -1);
      }
    }
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  return trimmed;
}

function mergeCodeRabbitYamlPathFilters(
  existingText: string | null,
  excludeFilters: readonly string[],
): string {
  const cleanFilters = [...new Set(excludeFilters.filter(Boolean))];
  if (cleanFilters.length === 0) {
    return existingText ?? "";
  }

  if (!existingText || !existingText.trim()) {
    const items = cleanFilters.map((f) => `    - ${JSON.stringify(f)}`).join("\n");
    return `reviews:\n  path_filters:\n${items}\n`;
  }

  const normalizedNewlines = existingText.replace(/\r\n/g, "\n");
  const lines = normalizedNewlines.split("\n");
  const reviewsIdx = lines.findIndex((line) => /^reviews\s*:\s*(#.*)?$/.test(line));

  if (reviewsIdx === -1) {
    const prefix = normalizedNewlines.endsWith("\n")
      ? normalizedNewlines
      : `${normalizedNewlines}\n`;
    const items = cleanFilters.map((f) => `    - ${JSON.stringify(f)}`).join("\n");
    return `${prefix}reviews:\n  path_filters:\n${items}\n`;
  }

  let reviewsEnd = lines.length;
  for (let i = reviewsIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) {
      reviewsEnd = i;
      break;
    }
  }

  let childIndent = "  ";
  for (let i = reviewsIdx + 1; i < reviewsEnd; i += 1) {
    const match = lines[i].match(/^(\s+)\S/);
    if (match) {
      childIndent = match[1];
      break;
    }
  }

  let pathFiltersIdx = -1;
  let pathFiltersIndent = childIndent;
  for (let i = reviewsIdx + 1; i < reviewsEnd; i += 1) {
    const match = lines[i].match(/^(\s+)path_filters\s*:\s*(.*)$/);
    if (match && match[1].length === childIndent.length) {
      pathFiltersIdx = i;
      pathFiltersIndent = match[1];
      break;
    }
  }

  const itemIndent = `${pathFiltersIndent}  `;

  if (pathFiltersIdx === -1) {
    const newBlock = [
      `${childIndent}path_filters:`,
      ...cleanFilters.map((f) => `${itemIndent}- ${JSON.stringify(f)}`),
    ];
    lines.splice(reviewsIdx + 1, 0, ...newBlock);
    const out = lines.join("\n");
    return out.endsWith("\n") ? out : `${out}\n`;
  }

  const afterColon = (lines[pathFiltersIdx].match(/^(\s+)path_filters\s*:\s*(.*)$/)?.[2] ?? "").trim();
  if (afterColon.startsWith("[")) {
    const endBracket = afterColon.lastIndexOf("]");
    const inner = endBracket >= 0 ? afterColon.slice(1, endBracket) : afterColon.slice(1);
    const existingItems = inner
      .split(",")
      .map((part) => parseYamlScalarItem(part))
      .filter(Boolean);
    const merged = [...existingItems];
    for (const f of cleanFilters) {
      if (!merged.includes(f)) merged.push(f);
    }
    const replacement = [
      `${pathFiltersIndent}path_filters:`,
      ...merged.map((f) => `${itemIndent}- ${JSON.stringify(f)}`),
    ];
    lines.splice(pathFiltersIdx, 1, ...replacement);
    const out = lines.join("\n");
    return out.endsWith("\n") ? out : `${out}\n`;
  }

  let listEnd = pathFiltersIdx + 1;
  const existingValues = new Set<string>();
  let detectedItemIndent = itemIndent;
  for (let i = pathFiltersIdx + 1; i < reviewsEnd; i += 1) {
    const line = lines[i];
    if (!line.trim() || /^\s*#/.test(line)) {
      listEnd = i + 1;
      continue;
    }
    const indentMatch = line.match(/^(\s*)/);
    const indentLen = indentMatch ? indentMatch[1].length : 0;
    const trimmed = line.trim();
    if (indentLen <= pathFiltersIndent.length && !trimmed.startsWith("-")) {
      break;
    }
    if (trimmed.startsWith("-")) {
      if (indentMatch && indentMatch[1]) {
        detectedItemIndent = indentMatch[1];
      }
      const itemVal = parseYamlScalarItem(trimmed.slice(1));
      if (itemVal) existingValues.add(itemVal);
      listEnd = i + 1;
      continue;
    }
    break;
  }

  const additions = cleanFilters
    .filter((f) => !existingValues.has(f))
    .map((f) => `${detectedItemIndent}- ${JSON.stringify(f)}`);
  if (additions.length > 0) {
    lines.splice(listEnd, 0, ...additions);
  }
  const out = lines.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

function injectCodeRabbitPathFilters(
  tmpWorktreeDir: string,
  excludedPaths: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
): void {
  if (!excludedPaths || excludedPaths.length === 0) return;
  const excludeFilters = [
    ...new Set(
      excludedPaths
        .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
        .filter(Boolean),
    ),
  ].map((p) => `!${p}`);
  if (excludeFilters.length === 0) return;

  const yamlFile = path.join(tmpWorktreeDir, ".coderabbit.yaml");
  const isTracked = runGitOptional(
    ["-C", tmpWorktreeDir, "ls-files", "--error-unmatch", ".coderabbit.yaml"],
    { env },
  ).ok;
  const existingText = fs.existsSync(yamlFile) ? fs.readFileSync(yamlFile, "utf8") : null;
  const nextText = mergeCodeRabbitYamlPathFilters(existingText, excludeFilters);
  fs.writeFileSync(yamlFile, nextText, { encoding: "utf8", mode: 0o600 });

  if (isTracked) {
    runGitChecked(
      [
        "-C",
        tmpWorktreeDir,
        "update-index",
        "--skip-worktree",
        "--assume-unchanged",
        ".coderabbit.yaml",
      ],
      { env },
    );
  } else {
    const rawExcludePath = runGitChecked(
      ["-C", tmpWorktreeDir, "rev-parse", "--git-path", "info/exclude"],
      { env },
    );
    const excludeFile = path.isAbsolute(rawExcludePath)
      ? rawExcludePath
      : path.resolve(tmpWorktreeDir, rawExcludePath);
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true, mode: 0o700 });
    const prevExclude = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    const existingLines = new Set(
      prevExclude
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    if (!existingLines.has(".coderabbit.yaml")) {
      const prefix = prevExclude && !prevExclude.endsWith("\n") ? `${prevExclude}\n` : prevExclude;
      fs.writeFileSync(excludeFile, `${prefix}.coderabbit.yaml\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
  }
}

function escapeSparseCheckoutPattern(repoRelativePath: string): string {
  const normalized = repoRelativePath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  return `/${normalized.replace(/[\\[\]*?#!]/g, "\\$&")}`;
}

function tryDirectCleanAlignedPath(options: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  hasExcludedPaths: boolean;
  env: NodeJS.ProcessEnv;
}): { cwd: string; safeBase: string } | null {
  if (options.hasExcludedPaths) return null;
  const repoHead = runGitOptional(["-C", options.repoDir, "rev-parse", "HEAD"], {
    env: options.env,
  });
  const targetHead = runGitOptional(
    ["-C", options.repoDir, "rev-parse", `${options.headSha}^{commit}`],
    { env: options.env },
  );
  if (!repoHead.ok || !targetHead.ok || repoHead.stdout !== targetHead.stdout) {
    return null;
  }

  const hasBase = runGitOptional(
    ["-C", options.repoDir, "cat-file", "-e", `${options.baseSha}^{commit}`],
    { env: options.env },
  ).ok;
  if (!hasBase) return null;

  const mergeBase = runGitOptional(
    ["-C", options.repoDir, "merge-base", options.baseSha, options.headSha],
    { env: options.env },
  );
  if (!mergeBase.ok || !mergeBase.stdout) return null;

  const statusRes = runGitOptional(["-C", options.repoDir, "status", "--porcelain"], {
    env: options.env,
  });
  if (!statusRes.ok || statusRes.stdout !== "") return null;

  return { cwd: options.repoDir, safeBase: mergeBase.stdout };
}

/**
 * Run a whole-MR CodeRabbit Review inside `repoDir` directly when clean-aligned with no
 * excluded paths, or inside an isolated ephemeral bare repo + sparse-checkout detached worktree.
 * Enforces the host-whitelist hard-gate before touching disk or spawning CodeRabbit.
 */
export async function runCodeRabbitMrReview(
  options: RunCodeRabbitMrReviewOptions,
): Promise<EngineReviewResult[]> {
  assertCodeRabbitHostAllowed({
    config: options.config,
    canonicalUrl: options.canonicalUrl,
    repoDir: options.repoDir,
  });

  if (options.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const env = options.env ?? process.env;
  const baseSha = options.baseSha.trim();
  const headSha = options.headSha.trim();
  if (!isSafeGitShaOrRef(baseSha) || !isSafeGitShaOrRef(headSha)) {
    throw new Error("Invalid baseSha or headSha for CodeRabbit review");
  }

  if (!options.repoDir || !fs.existsSync(options.repoDir)) {
    throw new Error(
      "CodeRabbit Review requires a local git repository checkout (configure MR workspace_dirs)",
    );
  }

  const command =
    resolveCodeRabbitBinary(env) ?? (options.cliRunnerOverride ? "coderabbit" : null);
  if (!command) {
    throw new Error("CodeRabbit CLI is not installed");
  }

  const emitEvent = async (event: ReviewStreamEvent) => {
    if (options.onEvent) {
      await options.onEvent(event);
    }
  };

  if (options.files.length === 0) {
    return [];
  }

  const hasExcludedPaths = (options.excludedPaths ?? []).some(
    (p) => p.trim().replace(/\\/g, "/").replace(/^\/+/, "").length > 0,
  );
  const directFastPath = tryDirectCleanAlignedPath({
    repoDir: options.repoDir,
    baseSha,
    headSha,
    hasExcludedPaths,
    env,
  });

  let tmpBareDir: string | null = null;
  let tmpWorktreeParent: string | null = null;

  try {
    let safeBase: string;
    let reviewCwd: string;

    if (directFastPath) {
      safeBase = directFastPath.safeBase;
      reviewCwd = directFastPath.cwd;
    } else {
      const rawCommonDir = runGitChecked(["-C", options.repoDir, "rev-parse", "--git-common-dir"], {
        env,
      });
      const commonDir = path.resolve(options.repoDir, rawCommonDir);
      const sourceObjectsDir = path.join(commonDir, "objects");
      if (!fs.existsSync(sourceObjectsDir)) {
        throw new Error(`Unable to locate git objects directory for ${options.repoDir}`);
      }

      tmpBareDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-bare-"));
      tmpWorktreeParent = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-wt-"));
      if (process.platform !== "win32") {
        fs.chmodSync(tmpBareDir, 0o700);
        fs.chmodSync(tmpWorktreeParent, 0o700);
      }
      const tmpWorktreeDir = path.join(tmpWorktreeParent, "worktree");

      runGitChecked(["init", "--bare", tmpBareDir], { env });
      const altDir = path.join(tmpBareDir, "objects", "info");
      fs.mkdirSync(altDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(altDir, "alternates"), `${sourceObjectsDir}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });

      // Ensure both commits exist in the shared object store; fetch missing commits into tmpBareDir without mutating repoDir
      const hasBaseInBare = runGitOptional(
        ["--git-dir", tmpBareDir, "cat-file", "-e", `${baseSha}^{commit}`],
        { env },
      ).ok;
      const hasHeadInBare = runGitOptional(
        ["--git-dir", tmpBareDir, "cat-file", "-e", `${headSha}^{commit}`],
        { env },
      ).ok;
      if (!hasBaseInBare || !hasHeadInBare) {
        let parsedMr: ReturnType<typeof parseMrUrl> | null = null;
        try {
          parsedMr = parseMrUrl(options.canonicalUrl);
        } catch {
          // Non-standard test URL: fall back to origin fetch without MR ref hints
        }
        const effectiveAuth =
          options.auth ??
          (parsedMr
            ? resolveHostAuth(parsedMr.host, parsedMr.platform, { env })
            : undefined);
        const fallbackRefs = parsedMr
          ? parsedMr.platform === "gitlab"
            ? [`refs/merge-requests/${parsedMr.iid}/head`]
            : [`refs/pull/${parsedMr.iid}/head`]
          : undefined;
        try {
          ensureCommitsInBareRepo({
            bareDir: tmpBareDir,
            sourceRepoDir: options.repoDir,
            baseSha,
            headSha,
            platform: parsedMr?.platform,
            auth: effectiveAuth,
            fallbackRefs,
            sourceBranch: options.sourceBranch,
            targetBranch: options.targetBranch,
            env,
            timeoutMs: 60_000,
          });
        } finally {
          scrubBareGitConfig(tmpBareDir);
        }
      }

      runGitChecked(["--git-dir", tmpBareDir, "cat-file", "-e", `${baseSha}^{commit}`], {
        env,
      });
      runGitChecked(["--git-dir", tmpBareDir, "cat-file", "-e", `${headSha}^{commit}`], {
        env,
      });

      safeBase = baseSha;
      let checkoutSha = headSha;
      const mergeBaseRes = runGitOptional(
        ["--git-dir", tmpBareDir, "merge-base", baseSha, headSha],
        { env },
      );
      if (mergeBaseRes.ok && mergeBaseRes.stdout) {
        safeBase = mergeBaseRes.stdout;
      } else {
        const treeSha = runGitChecked(
          ["--git-dir", tmpBareDir, "rev-parse", `${headSha}^{tree}`],
          { env },
        );
        checkoutSha = runGitChecked(
          [
            "--git-dir",
            tmpBareDir,
            "commit-tree",
            treeSha,
            "-p",
            baseSha,
            "-m",
            "baton ephemeral code review snapshot",
          ],
          {
            env: {
              ...env,
              GIT_AUTHOR_NAME: "OpenBaton",
              GIT_AUTHOR_EMAIL: "baton@localhost",
              GIT_COMMITTER_NAME: "OpenBaton",
              GIT_COMMITTER_EMAIL: "baton@localhost",
            },
          },
        );
        safeBase = baseSha;
      }

      scrubBareGitConfig(tmpBareDir);

      const sparseTargets = [
        ...new Set(
          (options.changedPaths ?? [])
            .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
            .filter(Boolean),
        ),
      ];

      if (sparseTargets.length > 0) {
        runGitChecked(
          [
            "--git-dir",
            tmpBareDir,
            "worktree",
            "add",
            "-q",
            "--no-checkout",
            "--detach",
            tmpWorktreeDir,
            checkoutSha,
          ],
          { env, timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS },
        );
        runGitChecked(["-C", tmpWorktreeDir, "sparse-checkout", "init", "--no-cone"], {
          env,
          timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
        });
        const hasTrackedCoderabbitYaml = runGitOptional(
          ["--git-dir", tmpBareDir, "cat-file", "-e", `${checkoutSha}:.coderabbit.yaml`],
          { env },
        ).ok;
        if (hasTrackedCoderabbitYaml && !sparseTargets.includes(".coderabbit.yaml")) {
          sparseTargets.push(".coderabbit.yaml");
        }
        const rawSparsePath = runGitChecked(
          ["-C", tmpWorktreeDir, "rev-parse", "--git-path", "info/sparse-checkout"],
          { env },
        );
        const sparseFile = path.isAbsolute(rawSparsePath)
          ? rawSparsePath
          : path.resolve(tmpWorktreeDir, rawSparsePath);
        fs.mkdirSync(path.dirname(sparseFile), { recursive: true, mode: 0o700 });
        fs.writeFileSync(
          sparseFile,
          `${sparseTargets.map(escapeSparseCheckoutPattern).join("\n")}\n`,
          { encoding: "utf8", mode: 0o600 },
        );
        runGitChecked(["-C", tmpWorktreeDir, "checkout", "-q", checkoutSha], {
          env,
          timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
        });
      } else {
        runGitChecked(
          ["--git-dir", tmpBareDir, "worktree", "add", "-q", "--detach", tmpWorktreeDir, checkoutSha],
          { env, timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS },
        );
      }

      injectCodeRabbitPathFilters(tmpWorktreeDir, options.excludedPaths, env);
      reviewCwd = tmpWorktreeDir;
    }

    const reviewStartMs = Date.now();
    const model = "coderabbit-cli";
    const filePaths = options.files.map((f) => f.path);

    await emitEvent({
      type: "engine_start",
      engineId: "coderabbit",
      engineName: "CodeRabbit Review",
      model,
      totalFiles: options.files.length,
    });

    const findingsByPath = new Map<string, ReviewHunkItem[]>();
    for (const file of options.files) {
      findingsByPath.set(file.path, []);
    }

    let sawComplete = false;
    let finalized = false;
    let fatalError: string | null = null;
    const finalizedResults: EngineReviewResult[] = [];
    const pendingEvents: Promise<void>[] = [];

    const finalizeAllFiles = async () => {
      if (finalized) return;
      finalized = true;
      const durationMs = Date.now() - reviewStartMs;
      const updatedAt = Date.now();
      for (const file of options.files) {
        const items = findingsByPath.get(file.path) ?? [];
        const result: EngineReviewResult = {
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          engineKind: "plugin",
          model,
          items: [...items],
          context: { mode: "coderabbit-cli", complete: true },
          durationMs,
          updatedAt,
        };
        const fpMeta = options.fingerprintsByPath?.get(file.path);
        if (options.store && fpMeta) {
          options.store.saveEngineReview({
            canonicalUrl: options.canonicalUrl,
            path: file.path,
            fingerprint: fpMeta.fingerprint,
            isLfs: fpMeta.isLfs,
            result,
          });
        }
        finalizedResults.push(result);
        await emitEvent({
          type: "engine_file_done",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          path: file.path,
          result,
        });
      }
    };

    const handleNdjsonLine = async (rawLine: string) => {
      const trimmed = rawLine.replace(/\r$/, "").trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;

      const eventType = typeof parsed.type === "string" ? parsed.type.trim() : "";
      if (!eventType) return;

      if (eventType === "review_context" || eventType === "status" || eventType === "progress") {
        const msg =
          nullableString(parsed.message ?? parsed.status ?? parsed.stage ?? parsed.phase) ??
          `CodeRabbit: ${eventType}`;
        const eventPaths = Array.isArray(parsed.files)
          ? parsed.files.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          : Array.isArray(parsed.paths)
            ? parsed.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            : filePaths;
        await emitEvent({
          type: "engine_progress",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          clusterIndex: 1,
          totalClusters: 1,
          paths: eventPaths.length > 0 ? eventPaths : filePaths,
          message: redactProxyCredentials(msg),
        });
        return;
      }

      if (eventType === "finding" || eventType === "unverified_finding") {
        const mapped = parseCodeRabbitNdjsonFinding(parsed, eventType, options.files);
        if (!mapped) return;
        const list = findingsByPath.get(mapped.file.path);
        if (list) {
          list.push(mapped.item);
        } else {
          findingsByPath.set(mapped.file.path, [mapped.item]);
        }
        await emitEvent({
          type: "engine_finding",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          model,
          path: mapped.file.path,
          finding: mapped.item,
        });
        return;
      }

      if (eventType === "error" || eventType === "action_required") {
        const errMsg = redactProxyCredentials(
          nullableString(parsed.message ?? parsed.error ?? parsed.reason ?? parsed.action) ??
            `CodeRabbit returned ${eventType}`,
        );
        if (!fatalError) {
          fatalError = errMsg;
          await emitEvent({
            type: "engine_error",
            engineId: "coderabbit",
            engineName: "CodeRabbit Review",
            error: errMsg,
          });
        }
        return;
      }

      if (eventType === "complete") {
        sawComplete = true;
        if (!fatalError) {
          await finalizeAllFiles();
        }
      }
    };

    let sawStreamChunks = false;
    const lineBuf = createLineBuffer((line) => {
      pendingEvents.push(handleNdjsonLine(line));
    });

    const childEnv = buildCodeRabbitReviewEnv(options.config, env);
    const runCli = options.cliRunnerOverride ?? defaultCliRunner;
    const timeoutMs =
      options.timeoutMs ??
      (options.config.mr?.timeout_sec
        ? options.config.mr.timeout_sec * 1000
        : DEFAULT_REVIEW_TIMEOUT_MS);

    let runResult;
    try {
      runResult = await runCli({
        cli: "coderabbit",
        command,
        args: ["review", "--agent", "--fresh", "--base-commit", safeBase],
        stdin: "",
        env: childEnv,
        timeoutMs,
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        cwd: reviewCwd,
        onStdoutChunk: (chunk) => {
          sawStreamChunks = true;
          lineBuf.push(chunk);
        },
        signal: options.signal,
        model,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      const errMsg = redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      );
      if (!fatalError) {
        fatalError = errMsg;
        await emitEvent({
          type: "engine_error",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          error: errMsg,
        });
      }
      throw new Error(errMsg);
    }

    if (!sawStreamChunks && runResult.stdout) {
      lineBuf.push(runResult.stdout);
    }
    lineBuf.flush();
    await Promise.all(pendingEvents);

    if (fatalError) {
      throw new Error(fatalError);
    }

    if (runResult.exitCode !== 0 && !sawComplete) {
      const errMsg = redactProxyCredentials(
        runResult.stderr.trim() ||
          runResult.stdout.trim() ||
          `CodeRabbit CLI exited with code ${runResult.exitCode}`,
      );
      await emitEvent({
        type: "engine_error",
        engineId: "coderabbit",
        engineName: "CodeRabbit Review",
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    if (!finalized) {
      await finalizeAllFiles();
    }

    return finalizedResults;
  } finally {
    if (tmpWorktreeParent) {
      try {
        fs.rmSync(tmpWorktreeParent, { recursive: true, force: true });
      } catch {
        // ignore temp worktree cleanup errors
      }
    }
    if (tmpBareDir) {
      try {
        scrubBareGitConfig(tmpBareDir);
      } catch {
        // ignore scrub errors during cleanup
      }
      try {
        fs.rmSync(tmpBareDir, { recursive: true, force: true });
      } catch {
        // ignore temp bare repo cleanup errors
      }
    }
  }
}
