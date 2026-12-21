import fs from "node:fs";
import path from "node:path";
import { one, parseFlags } from "../lib/args.js";
import { loadConfig, saveConfig } from "../lib/config.js";
import { hostIds, refreshInstalledHostSkills, syncHostAutoTrigger } from "../lib/hosts.js";
import {
  buildInstallManifest,
  writeInstallManifest,
} from "../lib/install-manifest.js";
import { installBundledAdapters } from "../lib/adapter-install.js";
import {
  batonHomeDir,
  configPath,
  displayHomePath,
  packageRoot,
  skillPath,
} from "../lib/paths.js";
import {
  applySelfUpdate,
  checkForUpdate,
  type SubprocessRunner,
  type UpdateFetchLike,
  type UpdateProgressEvent,
} from "../lib/self-update.js";
import type { WritableLike } from "../types.js";

export interface UpdateProjectOptions {
  forceSkill?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface UpdateProjectResult {
  actions: string[];
}

export interface UpdateCommandOptions {
  cwd?: string;
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  currentVersion?: string;
  packageRoot?: string;
  binPath?: string;
  registryUrl?: string;
  fetchImpl?: UpdateFetchLike;
  spawnImpl?: SubprocessRunner;
  newBatonPath?: string;
  now?: () => number;
}

/**
 * Refresh Baton-owned host files and user-global CLI settings.
 * Refreshes installed host SKILL copies. Does not install new hosts.
 * Configuration lives in ~/.baton. Never creates project-local Baton config or runtime state.
 */
export function updateProject(
  cwd: string,
  options: UpdateProjectOptions = {},
): UpdateProjectResult {
  const { forceSkill = true, env } = options;
  const dir = batonHomeDir(env);
  fs.mkdirSync(dir, { recursive: true });
  const tmplRoot = packageRoot();
  const actions: string[] = [];

  const adapters = installBundledAdapters(env);
  actions.push(
    ...adapters.installed,
    ...adapters.updated,
    ...adapters.kept,
    ...adapters.conflicts,
  );

  const destSkill = skillPath(cwd, { env });
  const skillTmpl = path.join(tmplRoot, "SKILL.md");
  if (!fs.existsSync(destSkill) || forceSkill) {
    fs.copyFileSync(skillTmpl, destSkill);
    actions.push(`updated ${displayHomePath(destSkill, { cwd, env })}`);
  }

  const destConfig = configPath(cwd, { env });
  let currentConfig: ReturnType<typeof loadConfig> | undefined;
  if (!fs.existsSync(destConfig)) {
    fs.copyFileSync(
      path.join(tmplRoot, "templates", "config.toml"),
      destConfig,
    );
    actions.push(
      `wrote ${displayHomePath(destConfig, { cwd, env })} (was missing)`,
    );
  } else {
    currentConfig = loadConfig(cwd, { env });
    saveConfig(cwd, currentConfig, { env });
    actions.push(
      `kept profiles in ${displayHomePath(destConfig, { cwd, env })}`,
    );
  }
  const hosts = refreshInstalledHostSkills(cwd, { env });
  actions.push(...hosts.actions);
  const synced = syncHostAutoTrigger(cwd, currentConfig ?? loadConfig(cwd, { env }), {
    env,
    refreshManifest: false,
  });
  actions.push(...synced.actions);
  writeInstallManifest(
    buildInstallManifest(cwd, hostIds(env), env, adapters.ownership),
    env,
  );

  return { actions };
}

function formatProgressLine(event: UpdateProgressEvent): string | null {
  if (event.logLine) {
    return `  ${event.logLine}`;
  }
  if (event.stage === "completed" || event.stage === "failed") {
    return null;
  }
  return `${event.message}`;
}

/**
 * Handle `baton update [--check] [--sync-only] [--version <ver|tag>] [--force] [--json]`.
 */
export async function runUpdate(
  args: string[],
  options: UpdateCommandOptions = {},
): Promise<number> {
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const stderr = options.stderr || process.stderr;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;

  const flags = parseFlags(args, ["version"], ["check", "sync-only", "json", "force"], {
    argumentLabel: "unknown update argument",
  });
  const checkOnly = Boolean(flags.check);
  const syncOnly = Boolean(flags["sync-only"]);
  const json = Boolean(flags.json);
  const force = Boolean(flags.force);
  const version = one(flags, "version");

  if (checkOnly && syncOnly) {
    throw new Error("--check and --sync-only are mutually exclusive");
  }
  if (syncOnly && version !== undefined) {
    throw new Error("--version cannot be combined with --sync-only");
  }
  if (version !== undefined && !version.trim()) {
    throw new Error("--version must not be empty");
  }

  if (syncOnly) {
    const result = updateProject(cwd, { env });
    if (json) {
      stdout.write(`${JSON.stringify({ ok: true, mode: "sync-only", actions: result.actions }, null, 2)}\n`);
    } else {
      stdout.write("updated Baton global files\n");
      for (const action of result.actions) stdout.write(`  ${action}\n`);
    }
    return 0;
  }

  const sharedUpdateOptions = {
    cwd,
    env,
    platform,
    packageRoot: options.packageRoot,
    binPath: options.binPath,
    currentVersion: options.currentVersion,
    version,
    force,
    registryUrl: options.registryUrl,
    fetchImpl: options.fetchImpl,
    now: options.now,
  };

  if (checkOnly) {
    const result = await checkForUpdate(sharedUpdateOptions);
    if (json) {
      stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      stdout.write(`Current version: v${result.currentVersion}\n`);
      stdout.write(
        `Target (${result.targetSpecifier}): ${result.targetVersion ? `v${result.targetVersion}` : "unknown"}\n`,
      );
      stdout.write(
        `Latest version: ${result.latestVersion ? `v${result.latestVersion}` : "unknown"}\n`,
      );
      stdout.write(`Install method: ${result.installMethod}\n`);
      stdout.write(`Registry: ${result.registryUrl}\n`);
      if (result.fromCache) {
        stdout.write(`Cached check: ${result.checkedAt}\n`);
      }
      if (result.updateAvailable) {
        stdout.write(
          `Update available: v${result.currentVersion} -> v${result.targetVersion}\n`,
        );
        if (result.installMethod === "local-checkout") {
          stdout.write("Hint: local source checkout detected; run python3 scripts/update_local_baton.py\n");
        }
      } else {
        stdout.write(`OpenBaton is up to date (v${result.currentVersion}).\n`);
      }
    }
    return 0;
  }

  const result = await applySelfUpdate({
    ...sharedUpdateOptions,
    spawnImpl: options.spawnImpl,
    newBatonPath: options.newBatonPath,
    onProgress: json
      ? undefined
      : (event) => {
          const line = formatProgressLine(event);
          if (line) stdout.write(`${line}\n`);
        },
  });

  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    stdout.write(`${result.message}\n`);
    if (result.status === "updated") {
      stdout.write(`  install method: ${result.installMethod}\n`);
      stdout.write(`  post-sync:      ${result.synced ? "done" : "skipped"}\n`);
      if (platform === "darwin") {
        stdout.write(`  macOS app:      ${result.appRefreshed ? "refreshed" : result.appRefreshWarning ? "refresh incomplete" : "not installed"}\n`);
      }
    }
  } else {
    stderr.write(`${result.message}\n`);
    if (result.hint) {
      stderr.write(`hint: ${result.hint}\n`);
    }
  }

  if (!json && result.appRefreshWarning) {
    stderr.write(`warning: ${result.appRefreshWarning}\n`);
  }

  return result.ok ? 0 : 1;
}
