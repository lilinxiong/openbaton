import fs from "node:fs";
import path from "node:path";
import {
  packageRoot,
  batonHomeDir,
  configPath,
  skillPath,
  displayHomePath,
} from "../lib/paths.js";
import { installHostSkills, syncHostAutoTrigger, type HostId } from "../lib/hosts.js";
import { createCliAdapterRegistrySnapshot, parseCliId, type CliId } from "../adapters/registry.js";
import { loadConfig, saveConfig } from "../lib/config.js";
import {
  buildInstallManifest,
  writeInstallManifest,
} from "../lib/install-manifest.js";
import { installBundledAdapters } from "../lib/adapter-install.js";

export interface InitProjectOptions {
  force?: boolean;
  /** Optional adapter selected for profile initialization. Validated after
   * bundled adapters have landed in the user's adapter namespace. */
  cli?: CliId | string;
  env?: NodeJS.ProcessEnv;
}

export interface InitProjectResult {
  dir: string;
  created: string[];
  skipped: string[];
  tools: HostId[];
}

export async function initProject(
  cwd: string,
  options: InitProjectOptions = {},
): Promise<InitProjectResult> {
  const { force = false, cli, env } = options;
  const dir = batonHomeDir(env);
  const created: string[] = [];
  const skipped: string[] = [];
  fs.mkdirSync(dir, { recursive: true });

  // Adapter packages are part of the Baton distribution but are installed in
  // the user's adapter namespace before host discovery resolves their hosts.
  const adapters = installBundledAdapters(env);
  created.push(...adapters.installed, ...adapters.updated);
  skipped.push(...adapters.kept, ...adapters.conflicts);
  const snapshot = createCliAdapterRegistrySnapshot(env);
  const selectedCli = cli === undefined ? undefined : parseCliId(cli, env, snapshot);

  const tmplRoot = packageRoot();
  const configTmpl = path.join(tmplRoot, "templates", "config.toml");
  const skillTmpl = path.join(tmplRoot, "SKILL.md");
  const destConfig = configPath(cwd, { env });
  const destSkill = skillPath(cwd, { env });

  const configExisted = fs.existsSync(destConfig) && !force;
  if (!configExisted) {
    fs.copyFileSync(configTmpl, destConfig);
    created.push(displayHomePath(destConfig, { cwd, env }));
  } else {
    skipped.push(displayHomePath(destConfig, { cwd, env }));
  }

  if (!fs.existsSync(destSkill) || force) {
    fs.copyFileSync(skillTmpl, destSkill);
    created.push(displayHomePath(destSkill, { cwd, env }));
  } else {
    skipped.push(displayHomePath(destSkill, { cwd, env }));
  }

  const cfg = loadConfig(cwd, { env });
  if (selectedCli) {
    // Initializing a named host creates exactly that selected profile. Keep
    // any previously selected model pools, but never synthesize profiles
    // for the other registered CLIs from host defaults.
    const existing = cfg.cli[selectedCli];
    cfg.cli[selectedCli] = {
      enabled: true,
      ...(existing?.auto_trigger === true ? { auto_trigger: true } : {}),
      ...(existing?.execution_models?.length
        ? { execution_models: [...existing.execution_models] }
        : {}),
      ...(existing?.implementation_models?.length
        ? { implementation_models: [...existing.implementation_models] }
        : {}),
      ...(existing?.investigation_models?.length
        ? { investigation_models: [...existing.investigation_models] }
        : {}),
      ...(existing?.review_models?.length
        ? { review_models: [...existing.review_models] }
        : {}),
      ...(existing?.fallback_models?.length
        ? { fallback_models: [...existing.fallback_models] }
        : {}),
      ...(existing?.fallback_to_root === true ? { fallback_to_root: true } : {}),
      ...(existing?.watchdog_interval_sec !== undefined
        ? { watchdog_interval_sec: existing.watchdog_interval_sec }
        : {}),
    };
  }
  // An ordinary init must not silently rewrite the model pools.
  // A selected host is an explicit config operation and may persist the
  // normalized profile; a fresh/forced config is also necessarily new.
  if (!configExisted || selectedCli) saveConfig(cwd, cfg, { env });

  const hosts = installHostSkills(cwd, { force, env, snapshot });
  created.push(...hosts.created);
  skipped.push(...hosts.skipped);
  const synced = syncHostAutoTrigger(cwd, cfg, {
    env,
    snapshot,
    skipInactiveFiles: hosts.skippedFiles,
    refreshManifest: false,
  });
  const updatedSet = new Set(synced.updatedFiles.map((file) => path.resolve(file)));
  const remainingSkipped = hosts.skippedFiles.filter((file) => !updatedSet.has(path.resolve(file)));
  writeInstallManifest(
    buildInstallManifest(cwd, hosts.tools, env, adapters.ownership, remainingSkipped),
    env,
  );

  return {
    dir: displayHomePath(dir, { cwd, env }),
    created,
    skipped,
    tools: hosts.tools,
  };
}
