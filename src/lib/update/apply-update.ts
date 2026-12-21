import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveTrustedExecutable } from "../fs-utils.js";
import { resolveInstalledMacOsAppBundleDir } from "../macos-app.js";
import { redactProxyCredentials } from "../proxy.js";
import {
  findPackageRootFromBin,
  readInstalledVersion,
  resolveUpdatedBatonBinary,
  tryRealpath,
} from "./detect-install.js";
import {
  checkForUpdateWithContext,
  extractPackageScope,
  npmrcCandidates,
  parseNpmrcAssignment,
  resolveUpdateContext,
} from "./registry-check.js";
import { compareVersions, isSemverVersion, normalizeVersionString } from "./semver.js";
import {
  LOCAL_CHECKOUT_UPDATE_HINT,
  PACKAGE_NAME,
  type ApplySelfUpdateOptions,
  type ApplyUpdateResult,
  type InstallMethod,
  type PackageManagerCommand,
  type SubprocessRequest,
  type SubprocessResult,
  type UpdateCheckResult,
  type UpdateProgressEvent,
  type UpdateStage,
} from "./types.js";

function cloneEnvWithoutScopedRegistry(
  env: NodeJS.ProcessEnv,
  scopePrefix: string,
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = { ...env };
  const lowerTargetKey = `npm_config_${scopePrefix}:registry`.toLowerCase();
  for (const existingKey of Object.keys(nextEnv)) {
    if (existingKey.toLowerCase() === lowerTargetKey) {
      delete nextEnv[existingKey];
    }
  }
  return nextEnv;
}

function preparePackageManagerInstallEnv(
  env: NodeJS.ProcessEnv,
  installMethod: InstallMethod,
  registryUrl: string,
  packageName = PACKAGE_NAME,
): { env: NodeJS.ProcessEnv; cleanup: () => void } {
  const scopePrefix = extractPackageScope(packageName);
  if (!scopePrefix) {
    return { env, cleanup: () => {} };
  }

  const nextEnv = cloneEnvWithoutScopedRegistry(env, scopePrefix);
  const scopedKey = `${scopePrefix}:registry`;
  nextEnv[`npm_config_${scopedKey}`] = registryUrl;

  // `bun add` rejects `--@scope:registry=...` and ignores `npm_config_@scope:registry`,
  // so sanitize `.npmrc` via a temporary `NPM_CONFIG_USERCONFIG` when a scoped entry exists.
  if (installMethod !== "bun-global") {
    return { env: nextEnv, cleanup: () => {} };
  }

  const userNpmrc = npmrcCandidates(nextEnv).find((file) => {
    try {
      return fs.existsSync(file);
    } catch {
      return false;
    }
  });
  if (!userNpmrc) {
    return { env: nextEnv, cleanup: () => {} };
  }

  try {
    const content = fs.readFileSync(userNpmrc, "utf8");
    const lines = content.split(/\r?\n/);
    let hasScopedRegistry = false;
    const filtered = lines.filter((rawLine) => {
      const assignment = parseNpmrcAssignment(rawLine);
      if (assignment?.key === scopedKey) {
        hasScopedRegistry = true;
        return false;
      }
      return true;
    });

    if (!hasScopedRegistry) {
      return { env: nextEnv, cleanup: () => {} };
    }

    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-bun-npmrc-"));
    const tempNpmrc = path.join(tempDir, ".npmrc");
    const sanitizedLines = filtered.filter((line, idx) => idx < filtered.length - 1 || line !== "");
    sanitizedLines.push(`${scopedKey}=${registryUrl}`);
    fs.writeFileSync(tempNpmrc, `${sanitizedLines.join("\n")}\n`, { mode: 0o600 });
    nextEnv.NPM_CONFIG_USERCONFIG = tempNpmrc;
    return {
      env: nextEnv,
      cleanup: () => {
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      },
    };
  } catch {
    return { env: nextEnv, cleanup: () => {} };
  }
}

/**
 * Construct the package manager global upgrade command for the detected install method.
 */
export function resolvePackageManagerCommand(
  installMethod: InstallMethod,
  targetVersionOrTag = "latest",
  options: { packageName?: string; registryUrl?: string } = {},
): PackageManagerCommand | null {
  const pkgName = options.packageName || PACKAGE_NAME;
  const normalizedTarget = normalizeVersionString(targetVersionOrTag.trim() || "latest");
  const specifier = `${pkgName}@${normalizedTarget}`;
  const registryUrl = options.registryUrl?.trim();
  const scopePrefix = extractPackageScope(pkgName);
  const registryArgs = registryUrl ? ["--registry", registryUrl] : [];
  const scopedRegistryArgs =
    registryUrl && scopePrefix ? [`--${scopePrefix}:registry=${registryUrl}`] : [];

  if (installMethod === "npm-global") {
    return {
      manager: "npm",
      command: "npm",
      args: ["install", "-g", "--prefer-online", specifier, ...registryArgs, ...scopedRegistryArgs],
      specifier,
    };
  }
  if (installMethod === "bun-global") {
    return {
      manager: "bun",
      command: "bun",
      args: ["add", "-g", specifier, ...registryArgs],
      specifier,
    };
  }
  if (installMethod === "pnpm-global") {
    return {
      manager: "pnpm",
      command: "pnpm",
      args: ["add", "-g", specifier, ...registryArgs, ...scopedRegistryArgs],
      specifier,
    };
  }
  return null;
}

function flushLineBuffer(
  buffer: string,
  emitLine?: (line: string) => void,
  flushRemainder = false,
): string {
  const normalized = buffer.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const parts = normalized.split("\n");
  const remainder = parts.pop() ?? "";
  for (const part of parts) {
    if (part.length > 0) emitLine?.(part);
  }
  if (flushRemainder && remainder.length > 0) {
    emitLine?.(remainder);
    return "";
  }
  return remainder;
}

export async function defaultSubprocessRunner(req: SubprocessRequest): Promise<SubprocessResult> {
  return await new Promise<SubprocessResult>((resolve, reject) => {
    const isWinCmd =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(req.command);
    const child = spawn(req.command, req.args, {
      cwd: req.cwd,
      env: req.env,
      shell: isWinCmd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let outBuf = "";
    let errBuf = "";

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
      outBuf = flushLineBuffer(outBuf + chunk, req.onStdoutLine, false);
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      errBuf = flushLineBuffer(errBuf + chunk, req.onStderrLine, false);
    });

    child.on("error", (err) => {
      reject(err);
    });

    child.on("close", (code) => {
      flushLineBuffer(outBuf, req.onStdoutLine, true);
      flushLineBuffer(errBuf, req.onStderrLine, true);
      resolve({
        exitCode: code ?? 1,
        stdout,
        stderr,
      });
    });
  });
}

function buildBatonInvocation(
  batonBinary: string,
  batonArgs: string[],
): { command: string; args: string[] } {
  if (/\.(m?js|ts)$/i.test(batonBinary)) {
    return {
      command: process.execPath,
      args: [batonBinary, ...batonArgs],
    };
  }
  return {
    command: batonBinary,
    args: batonArgs,
  };
}

/** Detect whether a newly installed older binary rejected `--sync-only` as an unknown flag/option. */
function isUnsupportedSyncOnlyFlagOutput(stdout: string, stderr: string): boolean {
  const combined = `${stderr}\n${stdout}`;
  if (!/--sync-only\b/.test(combined)) return false;
  return /\b(?:unknown|unrecognized|unsupported|unexpected|invalid)\s+(?:option|flag|argument)\b/i.test(
    combined,
  );
}

/**
 * Perform a full Baton self-update:
 * 1. Detect install mode (refusing auto-overwrite for local git checkouts).
 * 2. Check target version in npm registry.
 * 3. Upgrade via detected global package manager with effective proxy env.
 * 4. Spawn newly installed `baton update --sync-only` and (on macOS if installed) `baton app install`.
 */
export async function applySelfUpdate(
  options: ApplySelfUpdateOptions = {},
): Promise<ApplyUpdateResult> {
  const ctx = resolveUpdateContext(options);
  const {
    cwd,
    platform,
    pkgRoot,
    installMethod,
    currentVersion,
    effectiveEnv,
    preferredRegistry: registryUrl,
  } = ctx;

  const logs: string[] = [];
  const emit = (event: Omit<UpdateProgressEvent, "timestamp">) => {
    const fullEvent: UpdateProgressEvent = {
      ...event,
      timestamp: new Date().toISOString(),
    };
    if (event.logLine) {
      logs.push(redactProxyCredentials(event.logLine));
    } else if (event.message) {
      logs.push(redactProxyCredentials(event.message));
    }
    options.onProgress?.(fullEvent);
  };

  const makeResult = (
    overrides: Partial<ApplyUpdateResult> &
      Pick<ApplyUpdateResult, "ok" | "status" | "message">,
  ): ApplyUpdateResult => ({
    installMethod,
    packageRoot: pkgRoot,
    previousVersion: currentVersion,
    targetVersion: null,
    installedVersion: null,
    registryUrl,
    command: null,
    synced: false,
    appRefreshed: false,
    logs,
    ...overrides,
  });

  const fail = (
    message: string,
    overrides: Partial<ApplyUpdateResult> = {},
    emitTargetVersion: string | null = overrides.targetVersion ?? null,
  ): ApplyUpdateResult => {
    emit({
      stage: "failed",
      message,
      stream: "stderr",
      currentVersion,
      targetVersion: emitTargetVersion,
    });
    return makeResult({
      ok: false,
      status: "failed",
      message,
      error: message,
      ...overrides,
    });
  };

  if (installMethod === "local-checkout") {
    return fail(
      `Refusing to auto-update: Baton is running from a local source checkout (${pkgRoot}).`,
      {
        status: "local_checkout",
        hint: `Run "${LOCAL_CHECKOUT_UPDATE_HINT}" to rebuild and update from this checkout, or "baton update --sync-only" to refresh ~/.baton and host skills.`,
      },
    );
  }

  if (installMethod === "unknown") {
    return fail(
      `Cannot self-update automatically: unable to detect a supported global package manager for ${pkgRoot}.`,
      {
        status: "unsupported",
        hint: `Reinstall globally via "npm install -g ${PACKAGE_NAME}", "bun add -g ${PACKAGE_NAME}", or "pnpm add -g ${PACKAGE_NAME}".`,
      },
    );
  }

  emit({
    stage: "checking",
    message: `Checking ${registryUrl} for ${PACKAGE_NAME} updates...`,
    stream: "info",
    currentVersion,
  });

  let check: UpdateCheckResult;
  try {
    check = await checkForUpdateWithContext(options, ctx);
  } catch (error) {
    const detail = redactProxyCredentials(
      error instanceof Error ? error.message : String(error),
    );
    emit({
      stage: "failed",
      message: `Update check failed: ${detail}`,
      stream: "stderr",
      currentVersion,
    });
    return makeResult({
      ok: false,
      status: "failed",
      message: `Update check failed: ${detail}`,
      error: detail,
    });
  }

  const targetVersion = check.targetVersion;
  if (!targetVersion) {
    emit({ stage: "failed", message: "Registry did not return a target version.", stream: "stderr", currentVersion });
    return makeResult({
      ok: false,
      status: "failed",
      registryUrl: check.registryUrl,
      message: "Registry did not return a target version.",
      error: "Registry did not return a target version.",
      check,
    });
  }

  const explicitSemver = Boolean(options.version && isSemverVersion(options.version));
  const comparison = compareVersions(targetVersion, currentVersion);
  const needsInstall = explicitSemver
    ? comparison !== 0 || Boolean(options.force)
    : comparison > 0 || Boolean(options.force);

  if (!needsInstall) {
    const message = `OpenBaton is already up to date (v${currentVersion}).`;
    emit({
      stage: "completed",
      message,
      stream: "info",
      currentVersion,
      targetVersion,
    });
    return makeResult({
      ok: true,
      status: "up_to_date",
      targetVersion,
      installedVersion: currentVersion,
      registryUrl: check.registryUrl,
      message,
      check,
    });
  }

  const pmCommand = resolvePackageManagerCommand(installMethod, targetVersion, {
    packageName: PACKAGE_NAME,
    registryUrl: check.registryUrl,
  });
  if (!pmCommand) {
    return fail(
      `Unsupported install method for self-update: ${installMethod}`,
      { status: "unsupported", targetVersion, registryUrl: check.registryUrl, check },
    );
  }

  const runner = options.spawnImpl || defaultSubprocessRunner;
  const resolvedPmExe = options.spawnImpl
    ? pmCommand.command
    : resolveTrustedExecutable(pmCommand.command, { env: effectiveEnv, platform }) ||
      pmCommand.command;

  const runStageCommand = (
    stage: UpdateStage,
    command: string,
    args: string[],
    env: NodeJS.ProcessEnv,
  ): Promise<SubprocessResult> =>
    runner({
      command,
      args,
      cwd,
      env,
      onStdoutLine: (line) =>
        emit({
          stage,
          message: line,
          logLine: line,
          stream: "stdout",
          currentVersion,
          targetVersion,
        }),
      onStderrLine: (line) =>
        emit({
          stage,
          message: line,
          logLine: line,
          stream: "stderr",
          currentVersion,
          targetVersion,
        }),
    });

  const stageFailureDetail = (res: SubprocessResult): string =>
    redactProxyCredentials(res.stderr.trim() || res.stdout.trim() || `exit code ${res.exitCode}`);

  const stageErrorDetail = (error: unknown): string =>
    redactProxyCredentials(error instanceof Error ? error.message : String(error));

  emit({
    stage: "installing",
    message: `Installing ${pmCommand.specifier} using ${pmCommand.manager}...`,
    stream: "info",
    currentVersion,
    targetVersion,
  });

  const { env: installEnv, cleanup: cleanupInstallEnv } = preparePackageManagerInstallEnv(
    effectiveEnv,
    installMethod,
    check.registryUrl,
    PACKAGE_NAME,
  );

  try {
    const installRes = await runStageCommand("installing", resolvedPmExe, pmCommand.args, installEnv);
    if (installRes.exitCode !== 0) {
      return fail(
        `Package manager upgrade failed (${pmCommand.command} ${pmCommand.args.join(" ")}): ${stageFailureDetail(installRes)}`,
        { targetVersion, registryUrl: check.registryUrl, command: pmCommand, check },
      );
    }
  } catch (error) {
    return fail(
      `Failed to run ${pmCommand.command}: ${stageErrorDetail(error)}`,
      { targetVersion, registryUrl: check.registryUrl, command: pmCommand, check },
    );
  } finally {
    cleanupInstallEnv();
  }

  const newBatonPath = resolveUpdatedBatonBinary({
    installMethod,
    packageRoot: pkgRoot,
    env: effectiveEnv,
    platform,
    overridePath: options.newBatonPath,
  });

  if (!newBatonPath) {
    return fail(
      "Package upgrade completed, but the newly installed baton executable could not be located to run post-update sync.",
      {
        targetVersion,
        installedVersion: targetVersion,
        registryUrl: check.registryUrl,
        command: pmCommand,
        newBatonPath: null,
        hint: 'Run "baton update --sync-only" manually in a new shell.',
        check,
      },
    );
  }

  // Post-update hook 1: spawn the NEWLY installed baton binary for local file sync
  emit({
    stage: "syncing",
    message: `Syncing Baton global files via ${newBatonPath} update --sync-only...`,
    stream: "info",
    currentVersion,
    targetVersion,
  });

  let synced = false;
  try {
    const syncInvoke = buildBatonInvocation(newBatonPath, ["update", "--sync-only"]);
    let syncRes = await runStageCommand("syncing", syncInvoke.command, syncInvoke.args, effectiveEnv);
    if (syncRes.exitCode !== 0 && isUnsupportedSyncOnlyFlagOutput(syncRes.stdout, syncRes.stderr)) {
      emit({
        stage: "syncing",
        message: `${newBatonPath} does not support --sync-only; retrying with ${newBatonPath} update...`,
        stream: "info",
        currentVersion,
        targetVersion,
      });
      const fallbackInvoke = buildBatonInvocation(newBatonPath, ["update"]);
      syncRes = await runStageCommand("syncing", fallbackInvoke.command, fallbackInvoke.args, effectiveEnv);
    }
    if (syncRes.exitCode !== 0) {
      return fail(
        `Post-update sync failed: ${stageFailureDetail(syncRes)}`,
        {
          targetVersion,
          installedVersion: targetVersion,
          registryUrl: check.registryUrl,
          command: pmCommand,
          newBatonPath,
          check,
        },
      );
    }
    synced = true;
  } catch (error) {
    return fail(
      `Failed to run post-update sync: ${stageErrorDetail(error)}`,
      {
        targetVersion,
        installedVersion: targetVersion,
        registryUrl: check.registryUrl,
        command: pmCommand,
        newBatonPath,
        check,
      },
    );
  }

  // Post-update hook 2: on macOS, refresh ~/Applications/OpenBaton.app if already installed
  let appRefreshed = false;
  const installedMacAppDir = resolveInstalledMacOsAppBundleDir(effectiveEnv);
  if (platform === "darwin" && fs.existsSync(installedMacAppDir)) {
    emit({
      stage: "refreshing_app",
      message: `Refreshing ${installedMacAppDir} via ${newBatonPath} app install...`,
      stream: "info",
      currentVersion,
      targetVersion,
    });
    try {
      const appInvoke = buildBatonInvocation(newBatonPath, ["app", "install"]);
      const appRes = await runStageCommand("refreshing_app", appInvoke.command, appInvoke.args, effectiveEnv);
      if (appRes.exitCode !== 0) {
        return fail(
          `Post-update OpenBaton.app refresh failed: ${stageFailureDetail(appRes)}`,
          {
            targetVersion,
            installedVersion: targetVersion,
            registryUrl: check.registryUrl,
            command: pmCommand,
            synced,
            newBatonPath,
            check,
          },
        );
      }
      appRefreshed = true;
    } catch (error) {
      return fail(
        `Failed to refresh OpenBaton.app: ${stageErrorDetail(error)}`,
        {
          targetVersion,
          installedVersion: targetVersion,
          registryUrl: check.registryUrl,
          command: pmCommand,
          synced,
          newBatonPath,
          check,
        },
      );
    }
  }

  const newRealBin = tryRealpath(newBatonPath) || newBatonPath;
  const newPkgRoot = findPackageRootFromBin(newRealBin) || pkgRoot;
  const installedVersion = readInstalledVersion(newPkgRoot, targetVersion);
  const doneMessage = `Updated OpenBaton from v${currentVersion} to v${installedVersion}.`;
  emit({
    stage: "completed",
    message: doneMessage,
    stream: "info",
    currentVersion,
    targetVersion: installedVersion,
  });

  return makeResult({
    ok: true,
    status: "updated",
    targetVersion,
    installedVersion,
    registryUrl: check.registryUrl,
    command: pmCommand,
    synced,
    appRefreshed,
    newBatonPath,
    message: doneMessage,
    check,
  });
}
