import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createCliAdapterRegistrySnapshot } from "../adapters/registry.js";
import { ADAPTER_ID_PATTERN } from "../adapters/sdk.js";
import { isRecord } from "../types.js";
import { writeFileAtomicSync } from "./fs-utils.js";
import { batonHomeDir, skillPath } from "./paths.js";
import { hostAutoTriggerRuleFile, hostSkillFiles, hostIds, type HostId } from "./hosts.js";

export const INSTALL_MANIFEST_SCHEMA = 1 as const;
export const INSTALL_MANIFEST_NAME = "install-manifest.json";

export type ManifestFileKind = "shared-runtime-skill" | "host-skill" | "host-rule" | "adapter-package";

export interface InstallManifestFile {
  path: string;
  kind: ManifestFileKind;
  host: HostId | null;
  /** Stable adapter id for adapter-package entries; null for skills. */
  adapter?: string | null;
  fingerprint: string;
}

export interface AdapterOwnership {
  id: string;
  path: string;
}

export interface InstallManifest {
  schema: typeof INSTALL_MANIFEST_SCHEMA;
  generated_at: string;
  files: InstallManifestFile[];
}

function sameFiles(left: InstallManifestFile[] | undefined, right: InstallManifestFile[]): boolean {
  if (!left) return false;
  const normalize = (files: InstallManifestFile[]) => files
    .map((file) => ({
      path: file.path,
      kind: file.kind,
      host: file.host,
      adapter: file.adapter ?? null,
      fingerprint: file.fingerprint,
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function digestFile(file: string): string | null {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

function normalizedPath(file: string): string {
  return path.resolve(file);
}

/** Stable recursive fingerprint for an installed adapter package directory. */
export function directoryFingerprint(directory: string): string | null {
  try {
    const rows: string[] = [];
    const visit = (root: string, relative: string): void => {
      for (const name of fs.readdirSync(root).sort()) {
        const file = path.join(root, name);
        const rel = path.join(relative, name);
        const stat = fs.lstatSync(file);
        if (stat.isSymbolicLink()) rows.push(`link:${rel}:${fs.readlinkSync(file)}`);
        else if (stat.isDirectory()) {
          rows.push(`dir:${rel}:${stat.mode & 0o7777}`);
          visit(file, rel);
        } else {
          rows.push(`file:${rel}:${stat.mode & 0o7777}:${digestFile(file) || "unreadable"}`);
        }
      }
    };
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    visit(directory, "");
    return crypto.createHash("sha256").update(rows.join("\n")).digest("hex");
  } catch {
    return null;
  }
}

export function installManifestPath(env?: NodeJS.ProcessEnv): string {
  return path.join(batonHomeDir(env), INSTALL_MANIFEST_NAME);
}

function validHost(value: string): value is HostId {
  // Ownership records must remain readable even when an adapter package is
  // currently modified, missing, or being removed. Consulting the dynamic
  // registry here would parse that package recursively and turn a safe
  // ownership conflict into an unrelated manifest error.
  return ADAPTER_ID_PATTERN.test(value);
}

/** Build a non-secret ownership snapshot for an installation. */
export function buildInstallManifest(
  cwd: string,
  selectedHosts?: readonly HostId[],
  env?: NodeJS.ProcessEnv,
  adapterPackages?: readonly AdapterOwnership[],
  skippedHostFiles: readonly string[] = [],
): InstallManifest {
  const snapshot = selectedHosts && selectedHosts.length === 0 ? undefined : createCliAdapterRegistrySnapshot(env);
  const hosts = [...new Set(selectedHosts || hostIds(env, snapshot))].filter((host): host is HostId => validHost(host));
  const prior = readInstallManifest(env);
  const selected = new Set(hosts);
  const skipped = new Set(skippedHostFiles.map(normalizedPath));
  const files: InstallManifestFile[] = (prior?.files || []).filter((entry) =>
    (entry.kind === "adapter-package" || (entry.host !== null && !selected.has(entry.host)))
    && fs.existsSync(entry.path)
  );
  const shared = skillPath(cwd, { env });
  const sharedFingerprint = digestFile(shared);
  if (sharedFingerprint) {
    files.push({ path: normalizedPath(shared), kind: "shared-runtime-skill", host: null, fingerprint: sharedFingerprint });
  }
  for (const host of hosts) {
    for (const file of hostSkillFiles(host, { cwd, env, snapshot })) {
      if (skipped.has(normalizedPath(file))) {
        const owned = prior?.files.find((entry) => entry.path === normalizedPath(file));
        if (owned) files.push(owned);
        continue;
      }
      const fingerprint = digestFile(file);
      if (fingerprint) {
        files.push({ path: normalizedPath(file), kind: "host-skill", host, fingerprint });
      }
    }
    const ruleFile = hostAutoTriggerRuleFile(host, { cwd, env, snapshot });
    if (ruleFile) {
      if (skipped.has(normalizedPath(ruleFile))) {
        const owned = prior?.files.find((entry) => entry.path === normalizedPath(ruleFile));
        if (owned) files.push(owned);
      } else {
        const fingerprint = digestFile(ruleFile);
        if (fingerprint) {
          files.push({ path: normalizedPath(ruleFile), kind: "host-rule", host, fingerprint });
        }
      }
    }
  }
  for (const adapter of adapterPackages || []) {
    const id = String(adapter.id || "").trim().toLowerCase();
    const file = normalizedPath(adapter.path);
    const packageFingerprint = directoryFingerprint(file);
    if (!id || !packageFingerprint) continue;
    files.push({ path: file, kind: "adapter-package", host: null, adapter: id, fingerprint: packageFingerprint });
  }
  const byPath = new Map<string, InstallManifestFile>();
  for (const file of files) byPath.set(file.path, file);
  const entries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    schema: INSTALL_MANIFEST_SCHEMA,
    // Keep a no-op update byte-stable. Ownership timestamps are useful when
    // the owned set changes, but should not make every repeated update look
    // like a new installation.
    generated_at: sameFiles(prior?.files, entries)
      ? prior!.generated_at
      : new Date().toISOString(),
    files: entries,
  };
}

function normalizeManifest(value: unknown): InstallManifest {
  if (!isRecord(value)) throw new Error("install manifest must be an object");
  if (value.schema !== INSTALL_MANIFEST_SCHEMA || typeof value.generated_at !== "string" || Number.isNaN(Date.parse(value.generated_at)) || !Array.isArray(value.files)) {
    throw new Error("install manifest schema is invalid");
  }
  const files = value.files.map((item) => {
    if (!isRecord(item)) throw new Error("install manifest file entry is invalid");
    const host = item.host == null ? null : String(item.host).trim().toLowerCase();
    const kind = String(item.kind);
    const adapter = item.adapter == null ? null : String(item.adapter).trim().toLowerCase();
    if (typeof item.path !== "string" || !path.isAbsolute(item.path) || !["shared-runtime-skill", "host-skill", "host-rule", "adapter-package"].includes(kind)
      || (host !== null && !validHost(host)) || (item.kind === "shared-runtime-skill" && host !== null)
      || ((item.kind === "host-skill" || item.kind === "host-rule") && host === null)
      || (kind === "adapter-package" && (host !== null || !adapter || !ADAPTER_ID_PATTERN.test(adapter)))
      || (kind !== "adapter-package" && adapter !== null)
      || typeof item.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(item.fingerprint)) {
      throw new Error("install manifest file entry is malformed");
    }
    return { path: normalizedPath(item.path), kind: kind as ManifestFileKind, host: host as HostId | null, ...(adapter ? { adapter } : {}), fingerprint: item.fingerprint };
  });
  const paths = new Set<string>();
  for (const file of files) if (paths.has(file.path)) throw new Error("install manifest contains duplicate file paths"); else paths.add(file.path);
  return { schema: INSTALL_MANIFEST_SCHEMA, generated_at: value.generated_at, files };
}

export function readInstallManifest(env?: NodeJS.ProcessEnv): InstallManifest | null {
  const file = installManifestPath(env);
  if (!fs.existsSync(file)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`INSTALL_MANIFEST_INVALID: ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    return normalizeManifest(parsed);
  } catch (error) {
    throw new Error(`INSTALL_MANIFEST_INVALID: ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function writeInstallManifest(manifest: InstallManifest, env?: NodeJS.ProcessEnv): string {
  const value = normalizeManifest(manifest);
  const file = installManifestPath(env);
  writeFileAtomicSync(file, `${JSON.stringify(value, null, 2)}\n`);
  return file;
}

export function manifestOwnsFile(manifest: InstallManifest | null, file: string): boolean {
  const fingerprint = digestFile(normalizedPath(file));
  if (!manifest || !fingerprint) return false;
  return manifest.files.some((entry) => entry.path === normalizedPath(file) && entry.fingerprint === fingerprint);
}

export interface InstallManifestEntryUpdate {
  path: string;
  kind: "host-skill" | "host-rule";
  host: HostId;
}

/**
 * Incrementally update install-manifest ownership only for files explicitly
 * written or removed by a targeted synchronization operation. Untouched files
 * (such as the shared ~/.baton/SKILL.md or customized files) retain their
 * existing manifest fingerprints.
 */
export function updateInstallManifestEntries(
  env: NodeJS.ProcessEnv | undefined,
  updates: {
    upsert?: readonly InstallManifestEntryUpdate[];
    remove?: readonly string[];
  },
): boolean {
  const prior = readInstallManifest(env);
  if (!prior) return false;
  const byPath = new Map<string, InstallManifestFile>();
  for (const entry of prior.files) byPath.set(entry.path, entry);

  for (const file of updates.remove || []) {
    byPath.delete(normalizedPath(file));
  }
  for (const item of updates.upsert || []) {
    const file = normalizedPath(item.path);
    const fingerprint = digestFile(file);
    if (!fingerprint) continue;
    byPath.set(file, {
      path: file,
      kind: item.kind,
      host: item.host,
      fingerprint,
    });
  }

  const entries = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (sameFiles(prior.files, entries)) return false;
  writeInstallManifest(
    {
      schema: INSTALL_MANIFEST_SCHEMA,
      generated_at: new Date().toISOString(),
      files: entries,
    },
    env,
  );
  return true;
}

export function manifestOwnsDirectory(manifest: InstallManifest | null, directory: string): boolean {
  const actual = directoryFingerprint(normalizedPath(directory));
  if (!manifest || !actual) return false;
  return manifest.files.some((entry) => entry.kind === "adapter-package"
    && entry.path === normalizedPath(directory)
    && entry.fingerprint === actual);
}
