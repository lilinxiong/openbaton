import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../../types.js";
import {
  DEFAULT_CODERABBIT_BATCH_SIZE,
  defaultCodeRabbitPluginConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  loadConfig,
  saveConfig,
  type CodeRabbitPluginConfig,
  type Config,
} from "../../config.js";
import { createLineBuffer } from "../../mr/engines.js";
import { normalizeGitRemoteUrl } from "../../mr/git-diff.js";
import { configPath, hostHome } from "../../paths.js";
import { redactProxyCredentials } from "../../proxy.js";
import {
  buildPluginProxyEnv,
  defaultPluginSubprocessRunner,
  detectCodeRabbitInstallSource,
  nullableString,
  resolveCodeRabbitBinary,
} from "./runner.js";
import {
  AUTH_LOGIN_TIMEOUT_MS,
  DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
  STATUS_PROBE_TIMEOUT_MS,
  USAGE_PROBE_TIMEOUT_MS,
  type CodeRabbitAuthStatus,
  type CodeRabbitBillingPeriodUsage,
  type CodeRabbitIncludedReviewsUsage,
  type CodeRabbitPluginStatus,
  type CodeRabbitReviewCreditsUsage,
  type CodeRabbitUsageSummary,
  type PluginSubprocessResult,
  type PluginSubprocessRunner,
  type RunCodeRabbitPluginActionOptions,
  type RunCodeRabbitPluginActionResult,
} from "./types.js";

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

function extractAuthUserLabel(obj: Record<string, unknown>): string | null {
  const rawUser = obj.user;
  const direct = nullableString(rawUser);
  if (direct) return direct;
  if (isRecord(rawUser)) {
    return (
      nullableString(rawUser.username) ??
      nullableString(rawUser.name) ??
      nullableString(rawUser.email) ??
      nullableString(rawUser.login)
    );
  }
  return nullableString(obj.username ?? obj.email);
}

function extractAuthOrgLabel(obj: Record<string, unknown>): string | null {
  const rawOrg = obj.currentOrg ?? obj.current_org ?? obj.org;
  const direct = nullableString(rawOrg);
  if (direct) return direct;
  if (isRecord(rawOrg)) {
    return nullableString(rawOrg.name ?? rawOrg.slug ?? rawOrg.id);
  }
  return null;
}

/** Parse JSON or text output from `coderabbit auth status --agent`. */
export function parseAuthStatusOutput(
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
      user: extractAuthUserLabel(obj),
      currentOrg: extractAuthOrgLabel(obj),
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

function finiteNumberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function parseIncludedReviews(raw: unknown): CodeRabbitIncludedReviewsUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const state = nullableString(raw.state) ?? "unavailable";
  const repository = nullableString(raw.repository);
  const remaining = finiteNumberOrUndefined(raw.remaining);
  const limit = finiteNumberOrUndefined(raw.limit);
  const rollingWindowMs = finiteNumberOrUndefined(raw.rollingWindowMs);
  const fullCapacityInMs = finiteNumberOrUndefined(raw.fullCapacityInMs);
  const reason = nullableString(raw.reason);
  return {
    state,
    ...(repository ? { repository } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(rollingWindowMs !== undefined ? { rollingWindowMs } : {}),
    ...(fullCapacityInMs !== undefined ? { fullCapacityInMs } : {}),
    ...(reason ? { reason } : {}),
  };
}

function parseBillingPeriod(raw: unknown): CodeRabbitBillingPeriodUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const state = nullableString(raw.state) ?? "unavailable";
  const scope = nullableString(raw.scope);
  const usageBillingStatus = nullableString(raw.usageBillingStatus);
  const user = nullableString(raw.user);
  const reviewsCount = finiteNumberOrUndefined(raw.reviewsCount);
  const reviewSpendingCap =
    raw.reviewSpendingCap === null
      ? null
      : finiteNumberOrUndefined(raw.reviewSpendingCap);
  const resetsAt = nullableString(raw.resetsAt);
  const reason = nullableString(raw.reason);
  return {
    state,
    ...(scope ? { scope } : {}),
    ...(usageBillingStatus ? { usageBillingStatus } : {}),
    ...(user ? { user } : {}),
    ...(reviewsCount !== undefined ? { reviewsCount } : {}),
    ...(reviewSpendingCap !== undefined ? { reviewSpendingCap } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(reason ? { reason } : {}),
  };
}

function parseReviewCredits(raw: unknown): CodeRabbitReviewCreditsUsage | undefined {
  if (!isRecord(raw)) return undefined;
  const out: CodeRabbitReviewCreditsUsage = {};
  if (isRecord(raw.prepaid)) {
    const balanceCents = finiteNumberOrUndefined(raw.prepaid.balanceCents);
    const reason = nullableString(raw.prepaid.reason);
    out.prepaid = {
      state: nullableString(raw.prepaid.state) ?? "unavailable",
      ...(balanceCents !== undefined ? { balanceCents } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  if (isRecord(raw.legacyCli)) {
    const scope = nullableString(raw.legacyCli.scope);
    const balanceCents = finiteNumberOrUndefined(raw.legacyCli.balanceCents);
    const reason = nullableString(raw.legacyCli.reason);
    out.legacyCli = {
      state: nullableString(raw.legacyCli.state) ?? "unavailable",
      ...(scope ? { scope } : {}),
      ...(balanceCents !== undefined ? { balanceCents } : {}),
      ...(reason ? { reason } : {}),
    };
  }
  return out.prepaid || out.legacyCli ? out : undefined;
}

/** Parse JSON or text output from `coderabbit usage --agent` with graceful fallback. */
export function parseCodeRabbitUsageOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): CodeRabbitUsageSummary {
  const obj = extractFirstJsonObject(stdout) ?? extractFirstJsonObject(stderr);
  if (obj) {
    const organization = nullableString(obj.organization ?? obj.org);
    const includedReviews = parseIncludedReviews(obj.includedReviews);
    const billingPeriod = parseBillingPeriod(obj.billingPeriod);
    const reviewCredits = parseReviewCredits(obj.reviewCredits);
    const errorText = nullableString(obj.error ?? obj.message);
    const hasUsageSection =
      includedReviews?.state === "available" ||
      billingPeriod?.state === "available" ||
      (includedReviews !== undefined && exitCode === 0);
    const available = Boolean(hasUsageSection && !errorText);
    return {
      available,
      ...(organization ? { organization } : {}),
      ...(includedReviews ? { includedReviews } : {}),
      ...(billingPeriod ? { billingPeriod } : {}),
      ...(reviewCredits ? { reviewCredits } : {}),
      ...(errorText ? { error: redactProxyCredentials(errorText) } : {}),
    };
  }

  const rawErr = redactProxyCredentials((stderr || stdout).trim());
  return {
    available: false,
    ...(rawErr
      ? { error: rawErr }
      : exitCode !== 0
        ? { error: `CodeRabbit usage exited with code ${exitCode}` }
        : { error: "Unable to parse CodeRabbit usage output" }),
  };
}

/**
 * Query CodeRabbit CLI quota & rolling window usage (`coderabbit usage --agent`)
 * with an 8s timeout and graceful fallback on failure.
 */
export async function getCodeRabbitUsage(options: {
  config?: Config;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  subprocessRunner?: PluginSubprocessRunner;
  timeoutMs?: number;
} = {}): Promise<CodeRabbitUsageSummary> {
  const env = options.env ?? process.env;
  const runner = options.subprocessRunner ?? defaultPluginSubprocessRunner;
  const binaryPath = resolveCodeRabbitBinary(env);
  if (!binaryPath) {
    return {
      available: false,
      error: "CodeRabbit CLI is not installed",
    };
  }

  try {
    const res = await runner({
      command: binaryPath,
      args: ["usage", "--agent"],
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: buildPluginProxyEnv(options.config, env),
      timeoutMs: options.timeoutMs ?? USAGE_PROBE_TIMEOUT_MS,
    });
    return parseCodeRabbitUsageOutput(res.stdout, res.stderr, res.exitCode);
  } catch (error) {
    return {
      available: false,
      error: redactProxyCredentials(error instanceof Error ? error.message : String(error)),
    };
  }
}

/**
 * Probe CodeRabbit CLI binary, version, and authentication status without throwing on probe failures.
 */
export async function getCodeRabbitStatus(options: {
  config?: Config;
  env?: NodeJS.ProcessEnv;
  subprocessRunner?: import("./types.js").PluginSubprocessRunner;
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
        ...(options.config.plugins.coderabbit.batch_review === true
          ? { batch_review: true }
          : {}),
        ...(options.config.plugins.coderabbit.batch_size !== undefined &&
        options.config.plugins.coderabbit.batch_size !== DEFAULT_CODERABBIT_BATCH_SIZE
          ? { batch_size: options.config.plugins.coderabbit.batch_size }
          : {}),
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
