import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { loadConfig } from "./config.js";
import { resolveTrustedExecutable, writeFileAtomicSync } from "./fs-utils.js";
import { resolveInstalledMacOsAppBundleDir } from "./macos-app.js";
import { batonHomeDir, hostHome, packageRoot as defaultPackageRoot } from "./paths.js";
import {
  applyProxyEnv,
  redactProxyCredentials,
  resolveEffectiveProxyFromParts,
  type EffectiveProxy,
} from "./proxy.js";
import type { CodedError, UnknownRecord } from "../types.js";

const execFileAsync = promisify(execFile);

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

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

interface UpdateCheckCachePayload {
  packageName: string;
  currentVersion: string;
  latestVersion: string | null;
  targetVersion: string | null;
  targetSpecifier: string;
  registryUrl: string;
  checkedAt: string;
  distTags?: Record<string, string>;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function normalizePathForMatch(targetPath: string, platform: NodeJS.Platform): string {
  const forward = targetPath.replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" ? forward.toLowerCase() : forward;
}

function isPathUnder(
  candidate: string | undefined,
  baseDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!candidate || !baseDir) return false;
  const normCandidate = normalizePathForMatch(candidate, platform);
  const normBase = normalizePathForMatch(baseDir, platform);
  if (!normCandidate || !normBase) return false;
  return normCandidate === normBase || normCandidate.startsWith(`${normBase}/`);
}

function hasGitMarker(dirPath: string): boolean {
  try {
    return fs.existsSync(path.join(dirPath, ".git"));
  } catch {
    return false;
  }
}

function findPackageRootFromBin(binPath: string): string | null {
  let current = path.dirname(binPath);
  for (let depth = 0; depth < 6; depth += 1) {
    const pkgFile = path.join(current, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as unknown;
        if (isRecord(parsed) && parsed.name === PACKAGE_NAME) {
          return current;
        }
      } catch {
        // continue walking
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Parse a SemVer 2.0.0 version string (with optional leading `v`).
 */
export function parseSemver(raw: string): ParsedSemver {
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((part) => part.length === 0)) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  return { major, minor, patch, prerelease };
}

export function isSemverVersion(raw: string): boolean {
  return SEMVER_RE.test(raw.trim());
}

export function normalizeVersionString(raw: string): string {
  const trimmed = raw.trim();
  if (SEMVER_RE.test(trimmed)) {
    return trimmed.replace(/^v/i, "");
  }
  return trimmed;
}

/**
 * Compare two SemVer 2.0.0 versions. Returns -1 when a < b, 0 when a == b, 1 when a > b.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const left = aPre[i];
    const right = bPre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) {
      return leftNum < rightNum ? -1 : 1;
    }
    if (leftNum !== null) return -1;
    if (rightNum !== null) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

/**
 * Detect how Baton was installed (`npm-global`, `bun-global`, `pnpm-global`, `local-checkout`, or `unknown`).
 */
export function detectInstallMethod(options: DetectInstallMethodOptions = {}): InstallMethod {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const pkgRoot = path.resolve(options.packageRoot || defaultPackageRoot());
  const realPkgRoot = tryRealpath(pkgRoot) || pkgRoot;
  const binPath = options.binPath ? path.resolve(options.binPath) : undefined;
  const realBinPath = binPath ? tryRealpath(binPath) || binPath : undefined;

  // Check local git checkout first so `bun link` / `npm link` symlinks into a checkout
  // are always classified as local-checkout rather than global package-manager installs.
  if (hasGitMarker(pkgRoot) || hasGitMarker(realPkgRoot)) {
    return "local-checkout";
  }
  if (realBinPath) {
    const binPkgRoot = findPackageRootFromBin(realBinPath);
    if (binPkgRoot && hasGitMarker(binPkgRoot)) {
      return "local-checkout";
    }
  }

  const candidatePaths = [pkgRoot, realPkgRoot, binPath, realBinPath].filter(
    (item): item is string => Boolean(item),
  );

  // Bun global
  const bunInstallRoot = env.BUN_INSTALL?.trim() || path.join(hostHome(env), ".bun");
  const bunGlobalDir = path.join(bunInstallRoot, "install", "global");
  const bunBinDir = path.join(bunInstallRoot, "bin");
  for (const candidate of candidatePaths) {
    const norm = normalizePathForMatch(candidate, platform);
    if (
      isPathUnder(candidate, bunGlobalDir, platform) ||
      isPathUnder(candidate, bunBinDir, platform) ||
      norm.includes("/.bun/install/global/") ||
      norm.endsWith("/.bun/install/global") ||
      norm.includes("/.bun/bin/")
    ) {
      return "bun-global";
    }
  }

  // pnpm global
  const pnpmHome = env.PNPM_HOME?.trim();
  for (const candidate of candidatePaths) {
    const norm = normalizePathForMatch(candidate, platform);
    if (
      (pnpmHome && isPathUnder(candidate, pnpmHome, platform)) ||
      norm.includes("/pnpm/global/") ||
      norm.includes("/pnpm-global/") ||
      norm.includes("/.local/share/pnpm/") ||
      norm.includes("/library/pnpm/") ||
      norm.includes("/appdata/local/pnpm/")
    ) {
      return "pnpm-global";
    }
  }

  // npm global
  const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
  const pkgSuffix = normalizePathForMatch(`/node_modules/${PACKAGE_NAME}`, platform);
  for (const candidate of candidatePaths) {
    const norm = normalizePathForMatch(candidate, platform);
    if (
      (npmPrefix && isPathUnder(candidate, npmPrefix, platform)) ||
      norm.includes(`/lib${pkgSuffix}`) ||
      norm.includes(`/npm${pkgSuffix}`) ||
      norm.includes(`/appdata/roaming/npm${pkgSuffix}`) ||
      norm.includes(`/.npm-global${pkgSuffix}`) ||
      norm.includes(`/.npm-packages${pkgSuffix}`)
    ) {
      return "npm-global";
    }
  }

  return "unknown";
}

export function readInstalledVersion(pkgRoot: string, fallback = "0.0.0"): string {
  try {
    const pkgPath = path.join(pkgRoot, "package.json");
    if (!fs.existsSync(pkgPath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as unknown;
    if (isRecord(raw) && typeof raw.version === "string" && raw.version.trim()) {
      return normalizeVersionString(raw.version);
    }
  } catch {
    // fallback below
  }
  return fallback;
}

export function updateCheckCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), "update-check.json");
}

function readUpdateCheckCache(
  env: NodeJS.ProcessEnv,
  expected: { currentVersion: string; targetSpecifier: string; registryUrl: string },
  ttlMs: number,
  nowMs: number,
): UpdateCheckCachePayload | null {
  if (ttlMs <= 0) return null;
  const cacheFile = updateCheckCachePath(env);
  if (!fs.existsSync(cacheFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(cacheFile, "utf8")) as unknown;
    if (!isRecord(raw)) return null;
    if (
      raw.packageName !== PACKAGE_NAME ||
      raw.currentVersion !== expected.currentVersion ||
      raw.targetSpecifier !== expected.targetSpecifier ||
      raw.registryUrl !== expected.registryUrl ||
      typeof raw.checkedAt !== "string"
    ) {
      return null;
    }
    const checkedMs = Date.parse(raw.checkedAt);
    if (!Number.isFinite(checkedMs) || nowMs - checkedMs >= ttlMs || checkedMs > nowMs + 60_000) {
      return null;
    }
    const distTags = isRecord(raw.distTags)
      ? Object.fromEntries(
          Object.entries(raw.distTags).filter(
            (entry): entry is [string, string] => typeof entry[1] === "string",
          ),
        )
      : undefined;
    return {
      packageName: PACKAGE_NAME,
      currentVersion: raw.currentVersion,
      latestVersion: typeof raw.latestVersion === "string" ? raw.latestVersion : null,
      targetVersion: typeof raw.targetVersion === "string" ? raw.targetVersion : null,
      targetSpecifier: raw.targetSpecifier,
      registryUrl: raw.registryUrl,
      checkedAt: raw.checkedAt,
      ...(distTags ? { distTags } : {}),
    };
  } catch {
    return null;
  }
}

function tryWriteUpdateCheckCache(env: NodeJS.ProcessEnv, payload: UpdateCheckCachePayload): void {
  try {
    writeFileAtomicSync(updateCheckCachePath(env), `${JSON.stringify(payload, null, 2)}\n`);
  } catch {
    // Non-fatal: cache write errors must not break update checks
  }
}

function normalizeHttpRegistryUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^["']|["']$/g, "");
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

function extractPackageScope(packageName: string): string | null {
  if (!packageName.startsWith("@")) return null;
  const slashIdx = packageName.indexOf("/");
  return slashIdx > 1 ? packageName.slice(0, slashIdx) : null;
}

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

function npmrcCandidates(env: NodeJS.ProcessEnv): string[] {
  return [
    env.NPM_CONFIG_USERCONFIG?.trim(),
    path.join(hostHome(env), ".npmrc"),
  ].filter((item): item is string => Boolean(item));
}

function parseNpmrcAssignment(rawLine: string): { key: string; value: string } | null {
  const trimmed = rawLine.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) {
    return null;
  }
  const eqIdx = trimmed.indexOf("=");
  if (eqIdx === -1) return null;
  return {
    key: trimmed.slice(0, eqIdx).trim(),
    value: trimmed.slice(eqIdx + 1).trim(),
  };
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

function readRegistryFromNpmrc(env: NodeJS.ProcessEnv): string | null {
  const scopePrefix = extractPackageScope(PACKAGE_NAME); // "@zhouliuya"
  for (const file of npmrcCandidates(env)) {
    try {
      if (!fs.existsSync(file)) continue;
      const content = fs.readFileSync(file, "utf8");
      let genericRegistry: string | null = null;
      for (const rawLine of content.split(/\r?\n/)) {
        const assignment = parseNpmrcAssignment(rawLine);
        if (!assignment) continue;
        if (scopePrefix && assignment.key === `${scopePrefix}:registry`) {
          const parsed = normalizeHttpRegistryUrl(assignment.value);
          if (parsed) return parsed;
        } else if (assignment.key === "registry") {
          const parsed = normalizeHttpRegistryUrl(assignment.value);
          if (parsed) genericRegistry = parsed;
        }
      }
      if (genericRegistry) return genericRegistry;
    } catch {
      // ignore unreadable .npmrc
    }
  }
  return null;
}

function resolveExplicitRegistryOverride(
  explicitOption: string | undefined,
  env: NodeJS.ProcessEnv,
): string | null {
  if (explicitOption !== undefined) {
    const normalized = normalizeHttpRegistryUrl(explicitOption);
    if (!normalized) {
      throw new Error(`Invalid registry URL: "${explicitOption}"`);
    }
    return normalized;
  }
  const envOverride = env.BATON_UPDATE_REGISTRY?.trim();
  if (envOverride) {
    const normalized = normalizeHttpRegistryUrl(envOverride);
    if (!normalized) {
      throw new Error(`Invalid registry URL in BATON_UPDATE_REGISTRY: "${envOverride}"`);
    }
    return normalized;
  }
  return null;
}

/**
 * Resolve the npm registry URL from explicit override, env vars, `.npmrc`, or npmjs.org fallback.
 */
export function resolveRegistryUrl(options: {
  registryUrl?: string;
  installMethod?: InstallMethod;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = options.env || process.env;
  const explicit = resolveExplicitRegistryOverride(options.registryUrl, env);
  if (explicit) return explicit;

  const envRegistry =
    normalizeHttpRegistryUrl(
      options.installMethod === "bun-global"
        ? env.BUN_CONFIG_REGISTRY || env.NPM_CONFIG_REGISTRY || env.npm_config_registry
        : env.NPM_CONFIG_REGISTRY || env.npm_config_registry,
    );
  if (envRegistry) return envRegistry;

  const npmrcRegistry = readRegistryFromNpmrc(env);
  if (npmrcRegistry) return npmrcRegistry;

  return DEFAULT_REGISTRY_URL;
}

/**
 * Resolve the preferred registry URL and ordered lookup candidates for update checks.
 * When no explicit override (`options.registryUrl` or `BATON_UPDATE_REGISTRY`) is set,
 * try `DEFAULT_REGISTRY_URL` first so stale mirrors do not mask new releases, and fall
 * back to the configured package-manager registry if `DEFAULT_REGISTRY_URL` is unreachable.
 */
function resolveUpdateRegistryPlan(options: {
  registryUrl?: string;
  installMethod?: InstallMethod;
  env: NodeJS.ProcessEnv;
}): { preferredRegistry: string; candidates: string[] } {
  const explicit = resolveExplicitRegistryOverride(options.registryUrl, options.env);
  if (explicit) {
    return { preferredRegistry: explicit, candidates: [explicit] };
  }
  const configuredRegistry = resolveRegistryUrl({
    installMethod: options.installMethod,
    env: options.env,
  });
  return {
    preferredRegistry: DEFAULT_REGISTRY_URL,
    candidates:
      configuredRegistry !== DEFAULT_REGISTRY_URL
        ? [DEFAULT_REGISTRY_URL, configuredRegistry]
        : [DEFAULT_REGISTRY_URL],
  };
}

/**
 * Resolve effective Baton global proxy environment variables for self-update requests.
 */
export function resolveUpdateProxyEnv(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { env: NodeJS.ProcessEnv; proxy: EffectiveProxy | null } {
  try {
    const config = loadConfig(cwd, { env });
    const proxy = resolveEffectiveProxyFromParts(config.proxy, undefined);
    return { env: applyProxyEnv(env, proxy), proxy };
  } catch (error) {
    if ((error as CodedError)?.code === "BATON_NOT_INITIALIZED") {
      return { env, proxy: null };
    }
    throw error;
  }
}

function hasAnyProxyEnv(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.HTTPS_PROXY ||
      env.https_proxy ||
      env.HTTP_PROXY ||
      env.http_proxy ||
      env.ALL_PROXY ||
      env.all_proxy,
  );
}

async function fetchJsonWithProxy(
  url: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  fetchImpl?: UpdateFetchLike,
): Promise<unknown> {
  const headers = {
    Accept: "application/vnd.npm.install-v1+json, application/json;q=0.9",
  };

  if (fetchImpl) {
    const response = await fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(
        `Registry request failed (${response.status}${response.statusText ? ` ${response.statusText}` : ""}) for ${url}`,
      );
    }
    return await response.json();
  }

  // Node.js global fetch does not automatically honor HTTP_PROXY/HTTPS_PROXY/ALL_PROXY.
  // When a proxy is active in effective env, prefer curl if available so all schemes work.
  if (hasAnyProxyEnv(env)) {
    const curlPath = resolveTrustedExecutable("curl", { env, platform });
    if (curlPath) {
      try {
        const { stdout } = await execFileAsync(
          curlPath,
          [
            "-fsSL",
            "--max-time",
            String(Math.ceil(DEFAULT_FETCH_TIMEOUT_MS / 1000)),
            "-H",
            `Accept: ${headers.Accept}`,
            url,
          ],
          { env, maxBuffer: 10 * 1024 * 1024 },
        );
        return JSON.parse(stdout) as unknown;
      } catch (error) {
        const rawMsg = error instanceof Error ? error.message : String(error);
        throw new Error(`Registry request failed for ${url}: ${redactProxyCredentials(rawMsg)}`);
      }
    }
  }

  try {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(
        `Registry request failed (${response.status}${response.statusText ? ` ${response.statusText}` : ""}) for ${url}`,
      );
    }
    return await response.json();
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new Error(redactProxyCredentials(rawMsg));
  }
}

function parseRegistryPackageMetadata(
  payload: unknown,
  targetSpecifier: string,
): {
  latestVersion: string | null;
  targetVersion: string;
  distTags: Record<string, string>;
} {
  if (!isRecord(payload)) {
    throw new Error("Invalid registry response: expected JSON object");
  }
  const rawDistTags = isRecord(payload["dist-tags"]) ? payload["dist-tags"] : {};
  const distTags: Record<string, string> = {};
  for (const [tag, ver] of Object.entries(rawDistTags)) {
    if (typeof ver === "string" && ver.trim()) {
      distTags[tag] = normalizeVersionString(ver);
    }
  }
  const latestVersion = distTags.latest ?? null;
  const rawVersions = isRecord(payload.versions) ? payload.versions : null;

  if (isSemverVersion(targetSpecifier)) {
    const normalized = normalizeVersionString(targetSpecifier);
    if (rawVersions && !Object.prototype.hasOwnProperty.call(rawVersions, normalized)) {
      throw new Error(`Requested version "${normalized}" was not found in registry`);
    }
    return {
      latestVersion,
      targetVersion: normalized,
      distTags,
    };
  }

  const resolvedFromTag = distTags[targetSpecifier];
  if (!resolvedFromTag) {
    throw new Error(`Dist-tag "${targetSpecifier}" was not found in registry`);
  }
  return {
    latestVersion,
    targetVersion: resolvedFromTag,
    distTags,
  };
}

/**
 * Check npm registry (with ~/.baton/update-check.json cache and effective proxy) for Baton updates.
 */
export async function checkForUpdate(
  options: CheckForUpdateOptions = {},
): Promise<UpdateCheckResult> {
  const cwd = options.cwd || process.cwd();
  const baseEnv = options.env || process.env;
  const platform = options.platform || process.platform;
  const pkgRoot = path.resolve(options.packageRoot || defaultPackageRoot());
  const installMethod = detectInstallMethod({
    packageRoot: pkgRoot,
    binPath: options.binPath,
    env: baseEnv,
    platform,
  });
  const currentVersion = normalizeVersionString(
    options.currentVersion || readInstalledVersion(pkgRoot, "0.0.0"),
  );
  const rawSpecifier = (options.version || "latest").trim();
  if (!rawSpecifier) {
    throw new Error("--version must not be empty");
  }
  const targetSpecifier = isSemverVersion(rawSpecifier)
    ? normalizeVersionString(rawSpecifier)
    : rawSpecifier;

  const { env: effectiveEnv } = resolveUpdateProxyEnv(cwd, baseEnv);
  const { preferredRegistry, candidates } = resolveUpdateRegistryPlan({
    registryUrl: options.registryUrl,
    installMethod,
    env: effectiveEnv,
  });
  const ttlMs = options.cacheTtlMs ?? DEFAULT_UPDATE_CHECK_TTL_MS;
  const nowFn = options.now || Date.now;
  const nowMs = nowFn();

  if (!options.force) {
    const cached = readUpdateCheckCache(
      effectiveEnv,
      { currentVersion, targetSpecifier, registryUrl: preferredRegistry },
      ttlMs,
      nowMs,
    );
    if (cached) {
      const updateAvailable =
        cached.targetVersion !== null &&
        compareVersions(cached.targetVersion, currentVersion) > 0;
      return {
        packageName: PACKAGE_NAME,
        currentVersion,
        latestVersion: cached.latestVersion,
        targetVersion: cached.targetVersion,
        targetSpecifier: cached.targetSpecifier,
        updateAvailable,
        installMethod,
        packageRoot: pkgRoot,
        registryUrl: cached.registryUrl,
        checkedAt: cached.checkedAt,
        fromCache: true,
        ...(cached.distTags ? { distTags: cached.distTags } : {}),
      };
    }
  }

  let registryUrl = candidates[0]!;
  let rawMetadata: unknown;
  let lastFetchError: Error | null = null;
  const failures: Array<{ registryUrl: string; error: Error }> = [];

  for (const candidateUrl of candidates) {
    const metadataUrl = `${candidateUrl}/${PACKAGE_NAME}`;
    try {
      const candidatePayload = await fetchJsonWithProxy(
        metadataUrl,
        effectiveEnv,
        platform,
        options.fetchImpl,
      );
      if (!isRecord(candidatePayload)) {
        throw new Error("Invalid registry response: expected JSON object");
      }
      rawMetadata = candidatePayload;
      registryUrl = candidateUrl;
      lastFetchError = null;
      break;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      lastFetchError = err;
      failures.push({ registryUrl: candidateUrl, error: err });
    }
  }

  if (lastFetchError) {
    if (failures.length === 1) {
      throw lastFetchError;
    }
    const detail = failures
      .map((item) => `${item.registryUrl}: ${item.error.message}`)
      .join("; ");
    throw new Error(`Registry check failed across all registries (${detail})`);
  }

  const parsed = parseRegistryPackageMetadata(rawMetadata, targetSpecifier);
  const checkedAt = new Date(nowMs).toISOString();

  tryWriteUpdateCheckCache(effectiveEnv, {
    packageName: PACKAGE_NAME,
    currentVersion,
    latestVersion: parsed.latestVersion,
    targetVersion: parsed.targetVersion,
    targetSpecifier,
    registryUrl,
    checkedAt,
    distTags: parsed.distTags,
  });

  const updateAvailable = compareVersions(parsed.targetVersion, currentVersion) > 0;
  return {
    packageName: PACKAGE_NAME,
    currentVersion,
    latestVersion: parsed.latestVersion,
    targetVersion: parsed.targetVersion,
    targetSpecifier,
    updateAvailable,
    installMethod,
    packageRoot: pkgRoot,
    registryUrl,
    checkedAt,
    fromCache: false,
    distTags: parsed.distTags,
  };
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
      args: ["install", "-g", specifier, ...registryArgs, ...scopedRegistryArgs],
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

function isExecutableOnDisk(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function deriveNpmPrefixFromPackageRoot(pkgRoot: string): string | null {
  const oneUp = path.dirname(pkgRoot);
  const twoUp = path.dirname(oneUp);
  const nodeModulesDir =
    path.basename(twoUp) === "node_modules"
      ? twoUp
      : path.basename(oneUp) === "node_modules"
        ? oneUp
        : null;
  if (!nodeModulesDir) return null;
  const container = path.dirname(nodeModulesDir);
  return path.basename(container) === "lib" ? path.dirname(container) : container;
}

/**
 * Resolve the newly installed `baton` binary from the package manager's global bin, PATH, or package root.
 */
export function resolveUpdatedBatonBinary(options: {
  installMethod: InstallMethod;
  packageRoot: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  overridePath?: string;
}): string | null {
  if (options.overridePath) return options.overridePath;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const binNames = platform === "win32" ? ["baton.cmd", "baton.exe", "baton"] : ["baton"];
  const candidates: string[] = [];

  if (options.installMethod === "bun-global") {
    const bunInstall = env.BUN_INSTALL?.trim() || path.join(hostHome(env), ".bun");
    for (const name of binNames) candidates.push(path.join(bunInstall, "bin", name));
  } else if (options.installMethod === "pnpm-global") {
    const pnpmHome = env.PNPM_HOME?.trim();
    if (pnpmHome) {
      for (const name of binNames) candidates.push(path.join(pnpmHome, name));
    }
  } else if (options.installMethod === "npm-global") {
    const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
    if (npmPrefix) {
      for (const name of binNames) {
        candidates.push(
          platform === "win32"
            ? path.join(npmPrefix, name)
            : path.join(npmPrefix, "bin", name),
        );
      }
    }
    const derivedPrefix = deriveNpmPrefixFromPackageRoot(options.packageRoot);
    if (derivedPrefix) {
      for (const name of binNames) {
        candidates.push(
          platform === "win32"
            ? path.join(derivedPrefix, name)
            : path.join(derivedPrefix, "bin", name),
        );
      }
    }
  }

  for (const candidate of candidates) {
    if (isExecutableOnDisk(candidate, platform)) {
      return candidate;
    }
  }

  const fromPath = resolveTrustedExecutable("baton", { env, platform });
  if (fromPath) return fromPath;

  const distEntry = path.join(options.packageRoot, "dist", "bin", "baton.js");
  if (fs.existsSync(distEntry)) return distEntry;

  return null;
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
  const cwd = options.cwd || process.cwd();
  const baseEnv = options.env || process.env;
  const platform = options.platform || process.platform;
  const pkgRoot = path.resolve(options.packageRoot || defaultPackageRoot());
  const currentVersion = normalizeVersionString(
    options.currentVersion || readInstalledVersion(pkgRoot, "0.0.0"),
  );
  const installMethod = detectInstallMethod({
    packageRoot: pkgRoot,
    binPath: options.binPath,
    env: baseEnv,
    platform,
  });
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

  const { env: effectiveEnv } = resolveUpdateProxyEnv(cwd, baseEnv);
  const { preferredRegistry: registryUrl } = resolveUpdateRegistryPlan({
    registryUrl: options.registryUrl,
    installMethod,
    env: effectiveEnv,
  });

  if (installMethod === "local-checkout") {
    const message =
      `Refusing to auto-update: Baton is running from a local source checkout (${pkgRoot}).`;
    emit({
      stage: "failed",
      message,
      stream: "stderr",
      currentVersion,
      targetVersion: null,
    });
    return {
      ok: false,
      status: "local_checkout",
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
      message,
      hint: `Run "${LOCAL_CHECKOUT_UPDATE_HINT}" to rebuild and update from this checkout, or "baton update --sync-only" to refresh ~/.baton and host skills.`,
      error: message,
    };
  }

  if (installMethod === "unknown") {
    const message =
      `Cannot self-update automatically: unable to detect a supported global package manager for ${pkgRoot}.`;
    emit({
      stage: "failed",
      message,
      stream: "stderr",
      currentVersion,
      targetVersion: null,
    });
    return {
      ok: false,
      status: "unsupported",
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
      message,
      hint: `Reinstall globally via "npm install -g ${PACKAGE_NAME}", "bun add -g ${PACKAGE_NAME}", or "pnpm add -g ${PACKAGE_NAME}".`,
      error: message,
    };
  }

  emit({
    stage: "checking",
    message: `Checking ${registryUrl} for ${PACKAGE_NAME} updates...`,
    stream: "info",
    currentVersion,
  });

  let check: UpdateCheckResult;
  try {
    check = await checkForUpdate({
      ...options,
      cwd,
      env: baseEnv,
      platform,
      packageRoot: pkgRoot,
      currentVersion,
    });
  } catch (error) {
    const message = redactProxyCredentials(
      error instanceof Error ? error.message : String(error),
    );
    emit({
      stage: "failed",
      message: `Update check failed: ${message}`,
      stream: "stderr",
      currentVersion,
    });
    return {
      ok: false,
      status: "failed",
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
      message: `Update check failed: ${message}`,
      error: message,
    };
  }

  const targetVersion = check.targetVersion;
  if (!targetVersion) {
    const message = "Registry did not return a target version.";
    emit({ stage: "failed", message, stream: "stderr", currentVersion });
    return {
      ok: false,
      status: "failed",
      installMethod,
      packageRoot: pkgRoot,
      previousVersion: currentVersion,
      targetVersion: null,
      installedVersion: null,
      registryUrl: check.registryUrl,
      command: null,
      synced: false,
      appRefreshed: false,
      logs,
      message,
      error: message,
      check,
    };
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
    return {
      ok: true,
      status: "up_to_date",
      installMethod,
      packageRoot: pkgRoot,
      previousVersion: currentVersion,
      targetVersion,
      installedVersion: currentVersion,
      registryUrl: check.registryUrl,
      command: null,
      synced: false,
      appRefreshed: false,
      logs,
      message,
      check,
    };
  }

  const pmCommand = resolvePackageManagerCommand(installMethod, targetVersion, {
    packageName: PACKAGE_NAME,
    registryUrl: check.registryUrl,
  });
  if (!pmCommand) {
    const message = `Unsupported install method for self-update: ${installMethod}`;
    emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
    return {
      ok: false,
      status: "unsupported",
      installMethod,
      packageRoot: pkgRoot,
      previousVersion: currentVersion,
      targetVersion,
      installedVersion: null,
      registryUrl: check.registryUrl,
      command: null,
      synced: false,
      appRefreshed: false,
      logs,
      message,
      error: message,
      check,
    };
  }

  const runner = options.spawnImpl || defaultSubprocessRunner;
  const resolvedPmExe = options.spawnImpl
    ? pmCommand.command
    : resolveTrustedExecutable(pmCommand.command, { env: effectiveEnv, platform }) ||
      pmCommand.command;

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
    const installRes = await runner({
      command: resolvedPmExe,
      args: pmCommand.args,
      cwd,
      env: installEnv,
      onStdoutLine: (line) =>
        emit({
          stage: "installing",
          message: line,
          logLine: line,
          stream: "stdout",
          currentVersion,
          targetVersion,
        }),
      onStderrLine: (line) =>
        emit({
          stage: "installing",
          message: line,
          logLine: line,
          stream: "stderr",
          currentVersion,
          targetVersion,
        }),
    });
    if (installRes.exitCode !== 0) {
      const detail = redactProxyCredentials(
        installRes.stderr.trim() || installRes.stdout.trim() || `exit code ${installRes.exitCode}`,
      );
      const message = `Package manager upgrade failed (${pmCommand.command} ${pmCommand.args.join(" ")}): ${detail}`;
      emit({
        stage: "failed",
        message,
        stream: "stderr",
        currentVersion,
        targetVersion,
      });
      return {
        ok: false,
        status: "failed",
        installMethod,
        packageRoot: pkgRoot,
        previousVersion: currentVersion,
        targetVersion,
        installedVersion: null,
        registryUrl: check.registryUrl,
        command: pmCommand,
        synced: false,
        appRefreshed: false,
        logs,
        message,
        error: message,
        check,
      };
    }
  } catch (error) {
    const detail = redactProxyCredentials(error instanceof Error ? error.message : String(error));
    const message = `Failed to run ${pmCommand.command}: ${detail}`;
    emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
    return {
      ok: false,
      status: "failed",
      installMethod,
      packageRoot: pkgRoot,
      previousVersion: currentVersion,
      targetVersion,
      installedVersion: null,
      registryUrl: check.registryUrl,
      command: pmCommand,
      synced: false,
      appRefreshed: false,
      logs,
      message,
      error: message,
      check,
    };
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
    const message =
      "Package upgrade completed, but the newly installed baton executable could not be located to run post-update sync.";
    emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
    return {
      ok: false,
      status: "failed",
      installMethod,
      packageRoot: pkgRoot,
      previousVersion: currentVersion,
      targetVersion,
      installedVersion: targetVersion,
      registryUrl: check.registryUrl,
      command: pmCommand,
      synced: false,
      appRefreshed: false,
      newBatonPath: null,
      logs,
      message,
      hint: 'Run "baton update --sync-only" manually in a new shell.',
      error: message,
      check,
    };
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
    const runSyncCommand = async (syncArgs: string[]) => {
      const syncInvoke = buildBatonInvocation(newBatonPath, syncArgs);
      return await runner({
        command: syncInvoke.command,
        args: syncInvoke.args,
        cwd,
        env: effectiveEnv,
        onStdoutLine: (line) =>
          emit({
            stage: "syncing",
            message: line,
            logLine: line,
            stream: "stdout",
            currentVersion,
            targetVersion,
          }),
        onStderrLine: (line) =>
          emit({
            stage: "syncing",
            message: line,
            logLine: line,
            stream: "stderr",
            currentVersion,
            targetVersion,
          }),
      });
    };

    let syncRes = await runSyncCommand(["update", "--sync-only"]);
    if (syncRes.exitCode !== 0 && isUnsupportedSyncOnlyFlagOutput(syncRes.stdout, syncRes.stderr)) {
      emit({
        stage: "syncing",
        message: `${newBatonPath} does not support --sync-only; retrying with ${newBatonPath} update...`,
        stream: "info",
        currentVersion,
        targetVersion,
      });
      syncRes = await runSyncCommand(["update"]);
    }
    if (syncRes.exitCode !== 0) {
      const detail = redactProxyCredentials(
        syncRes.stderr.trim() || syncRes.stdout.trim() || `exit code ${syncRes.exitCode}`,
      );
      const message = `Post-update sync failed: ${detail}`;
      emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
      return {
        ok: false,
        status: "failed",
        installMethod,
        packageRoot: pkgRoot,
        previousVersion: currentVersion,
        targetVersion,
        installedVersion: targetVersion,
        registryUrl: check.registryUrl,
        command: pmCommand,
        synced: false,
        appRefreshed: false,
        newBatonPath,
        logs,
        message,
        error: message,
        check,
      };
    }
    synced = true;
  } catch (error) {
    const detail = redactProxyCredentials(error instanceof Error ? error.message : String(error));
    const message = `Failed to run post-update sync: ${detail}`;
    emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
    return {
      ok: false,
      status: "failed",
      installMethod,
      packageRoot: pkgRoot,
      previousVersion: currentVersion,
      targetVersion,
      installedVersion: targetVersion,
      registryUrl: check.registryUrl,
      command: pmCommand,
      synced: false,
      appRefreshed: false,
      newBatonPath,
      logs,
      message,
      error: message,
      check,
    };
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
      const appRes = await runner({
        command: appInvoke.command,
        args: appInvoke.args,
        cwd,
        env: effectiveEnv,
        onStdoutLine: (line) =>
          emit({
            stage: "refreshing_app",
            message: line,
            logLine: line,
            stream: "stdout",
            currentVersion,
            targetVersion,
          }),
        onStderrLine: (line) =>
          emit({
            stage: "refreshing_app",
            message: line,
            logLine: line,
            stream: "stderr",
            currentVersion,
            targetVersion,
          }),
      });
      if (appRes.exitCode !== 0) {
        const detail = redactProxyCredentials(
          appRes.stderr.trim() || appRes.stdout.trim() || `exit code ${appRes.exitCode}`,
        );
        const message = `Post-update OpenBaton.app refresh failed: ${detail}`;
        emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
        return {
          ok: false,
          status: "failed",
          installMethod,
          packageRoot: pkgRoot,
          previousVersion: currentVersion,
          targetVersion,
          installedVersion: targetVersion,
          registryUrl: check.registryUrl,
          command: pmCommand,
          synced,
          appRefreshed: false,
          newBatonPath,
          logs,
          message,
          error: message,
          check,
        };
      }
      appRefreshed = true;
    } catch (error) {
      const detail = redactProxyCredentials(error instanceof Error ? error.message : String(error));
      const message = `Failed to refresh OpenBaton.app: ${detail}`;
      emit({ stage: "failed", message, stream: "stderr", currentVersion, targetVersion });
      return {
        ok: false,
        status: "failed",
        installMethod,
        packageRoot: pkgRoot,
        previousVersion: currentVersion,
        targetVersion,
        installedVersion: targetVersion,
        registryUrl: check.registryUrl,
        command: pmCommand,
        synced,
        appRefreshed: false,
        newBatonPath,
        logs,
        message,
        error: message,
        check,
      };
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

  return {
    ok: true,
    status: "updated",
    installMethod,
    packageRoot: pkgRoot,
    previousVersion: currentVersion,
    targetVersion,
    installedVersion,
    registryUrl: check.registryUrl,
    command: pmCommand,
    synced,
    appRefreshed,
    newBatonPath,
    logs,
    message: doneMessage,
    check,
  };
}
