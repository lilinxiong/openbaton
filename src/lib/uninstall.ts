import fs from "node:fs";
import path from "node:path";
import { listCliAdapters } from "../adapters/registry.js";
import { validateAdapterManifest } from "../adapters/sdk.js";
import {
  installManifestPath,
  manifestOwnsDirectory,
  manifestOwnsFile,
  readInstallManifest,
  type InstallManifest,
} from "./install-manifest.js";
import {
  batonHomeDir,
  configPath,
  displayHomePath,
  hostHome,
  mrDbPath,
  mrSecretsPath,
} from "./paths.js";
import { stripManagedBlockFromFile, type HostId } from "./hosts.js";

export type UninstallAction = "remove" | "already-absent" | "conflict";
export interface UninstallTarget {
  action: UninstallAction;
  path: string;
  reason: string;
}
export interface UninstallPlan {
  hosts: HostId[];
  clean: boolean;
  dry_run: boolean;
  targets: UninstallTarget[];
  constraints: string[];
}
export interface BuildUninstallPlanOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  hosts?: readonly HostId[];
  clean?: boolean;
  dry_run?: boolean;
}
export interface ApplyUninstallPlanOptions {
  env?: NodeJS.ProcessEnv;
  dry_run?: boolean;
}

function shown(file: string, env?: NodeJS.ProcessEnv): string {
  return displayHomePath(file, { env });
}
function ownedTarget(
  kind: "file" | "directory",
  file: string,
  manifest: InstallManifest | null,
  env?: NodeJS.ProcessEnv,
): UninstallTarget {
  if (!fs.existsSync(file))
    return {
      action: "already-absent",
      path: shown(file, env),
      reason: "absent",
    };
  const owned =
    kind === "directory"
      ? manifestOwnsDirectory(manifest, file)
      : manifestOwnsFile(manifest, file);
  return owned
    ? {
        action: "remove",
        path: shown(file, env),
        reason: `manifest-owned ${kind}`,
      }
    : {
        action: "conflict",
        path: shown(file, env),
        reason: "modified or ownership is ambiguous",
      };
}
function absolute(target: UninstallTarget, env?: NodeJS.ProcessEnv): string {
  const home = hostHome(env);
  const file = target.path.startsWith("~/")
    ? path.join(home, target.path.slice(2))
    : path.resolve(target.path);
  const relative = path.relative(home, file);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative))
    throw new Error(`uninstall target escapes home: ${target.path}`);
  return file;
}
function batonFile(
  file: string,
  reason: string,
  env?: NodeJS.ProcessEnv,
): UninstallTarget {
  return {
    action: fs.existsSync(file) ? "remove" : "already-absent",
    path: shown(file, env),
    reason,
  };
}

export function buildUninstallPlan(
  options: BuildUninstallPlanOptions,
): UninstallPlan {
  const env = options.env || process.env;
  const manifest = readInstallManifest(env);
  const requested = new Set(options.hosts || []);
  const entries =
    manifest?.files.filter(
      (entry) =>
        options.clean ||
        (entry.host !== null && requested.has(entry.host)) ||
        (entry.kind === "adapter-package" &&
          entry.adapter !== null &&
          requested.has(entry.adapter)),
    ) || [];
  const targets = entries.map((entry) =>
    ownedTarget(entry.kind === "adapter-package" ? "directory" : "file", entry.path, manifest, env),
  );
  if (options.clean) {
    const home = batonHomeDir(env);
    const mrDb = mrDbPath({ env });
    targets.push(
      batonFile(configPath(options.cwd, { env }), "Baton config", env),
    );
    targets.push(
      batonFile(path.join(home, "results.jsonl"), "Baton results", env),
    );
    targets.push(
      batonFile(mrSecretsPath({ env }), "Baton MR secrets", env),
    );
    targets.push(
      batonFile(mrDb, "Baton MR review database", env),
    );
    targets.push(
      batonFile(`${mrDb}-wal`, "Baton MR review database WAL", env),
    );
    targets.push(
      batonFile(`${mrDb}-shm`, "Baton MR review database SHM", env),
    );
    if (!targets.some((target) => target.action === "conflict")) {
      targets.push(
        batonFile(installManifestPath(env), "Baton install manifest", env),
      );
    }
  }
  const unique = new Map<string, UninstallTarget>();
  for (const target of targets) unique.set(target.path, target);
  return {
    hosts: [...requested] as HostId[],
    clean: options.clean === true,
    dry_run: options.dry_run === true,
    targets: [...unique.values()].sort((a, b) => a.path.localeCompare(b.path)),
    constraints: [
      "preserve modified or ambiguous external integrations",
      "only remove manifest-owned external files and known Baton files during clean",
    ],
  };
}

function collectManagedBlockRuleFiles(
  plan: UninstallPlan,
  env: NodeJS.ProcessEnv,
): string[] {
  const home = hostHome(env);
  const targets = new Set<string>();
  const hostSet = new Set(plan.hosts);
  const wantHost = (id: string) => plan.clean || hostSet.has(id);
  try {
    for (const adapter of listCliAdapters(env)) {
      if (wantHost(adapter.id) && adapter.host.autoTrigger?.ruleMode === "managed_block") {
        targets.add(path.join(home, adapter.host.autoTrigger.ruleDestination));
      }
    }
    return [...targets];
  } catch {
    // Fall back to per-directory inspection so one corrupted adapter does not
    // prevent stripping managed blocks for other installed hosts.
    const adaptersDir = path.join(batonHomeDir(env), "adapters");
    try {
      for (const entry of fs.readdirSync(adaptersDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const dir = path.join(adaptersDir, entry.name);
        try {
          const manifest = validateAdapterManifest(
            JSON.parse(fs.readFileSync(path.join(dir, "adapter.json"), "utf8")),
            dir,
          );
          if (wantHost(manifest.adapter.id) && manifest.auto_trigger?.rule_mode === "managed_block") {
            targets.add(path.join(home, manifest.auto_trigger.rule_destination));
          }
        } catch {
          // ignore malformed individual adapter directory during cleanup
        }
      }
    } catch {
      // adapters directory absent
    }
    return [...targets];
  }
}

export function applyUninstallPlan(
  plan: UninstallPlan,
  options: ApplyUninstallPlanOptions = {},
): UninstallPlan {
  if (plan.dry_run || options.dry_run) return plan;
  const env = options.env || process.env;
  const managedBlockFiles = collectManagedBlockRuleFiles(plan, env);
  let manifest: InstallManifest | null | undefined;
  const loadedManifest = () =>
    manifest === undefined ? (manifest = readInstallManifest(options.env)) : manifest;
  for (const target of plan.targets) {
    if (target.action !== "remove" || target.reason.startsWith("Baton "))
      continue;
    const file = absolute(target, options.env);
    if (
      target.reason === "manifest-owned directory" &&
      !manifestOwnsDirectory(loadedManifest(), file)
    ) {
      throw new Error(`uninstall target changed: ${target.path}`);
    }
    if (
      target.reason === "manifest-owned file" &&
      !manifestOwnsFile(loadedManifest(), file)
    ) {
      throw new Error(`uninstall target changed: ${target.path}`);
    }
  }
  for (const target of plan.targets)
    if (target.action === "remove") {
      const file = absolute(target, options.env);
      const stat = fs.lstatSync(file);
      if (stat.isDirectory() && !stat.isSymbolicLink())
        fs.rmSync(file, { recursive: true, force: true });
      else fs.unlinkSync(file);
    }
  for (const file of managedBlockFiles) {
    stripManagedBlockFromFile(file);
  }
  return plan;
}
