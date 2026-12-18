import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isRecord, type CodedError } from "../../types.js";
import { loadConfig } from "../config.js";
import { resolveTrustedExecutable, writeFileAtomicSync } from "../fs-utils.js";
import { batonHomeDir, hostHome, packageRoot as defaultPackageRoot } from "../paths.js";
import {
  applyProxyEnv,
  redactProxyCredentials,
  resolveEffectiveProxyFromParts,
  type EffectiveProxy,
} from "../proxy.js";
import { detectInstallMethod, readInstalledVersion } from "./detect-install.js";
import { compareVersions, isSemverVersion, normalizeVersionString } from "./semver.js";
import {
  DEFAULT_FETCH_TIMEOUT_MS,
  DEFAULT_REGISTRY_URL,
  DEFAULT_UPDATE_CHECK_TTL_MS,
  PACKAGE_NAME,
  type CheckForUpdateOptions,
  type InstallMethod,
  type ResolvedUpdateContext,
  type UpdateCheckCachePayload,
  type UpdateCheckResult,
  type UpdateFetchLike,
} from "./types.js";

const execFileAsync = promisify(execFile);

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

export function extractPackageScope(packageName: string): string | null {
  if (!packageName.startsWith("@")) return null;
  const slashIdx = packageName.indexOf("/");
  return slashIdx > 1 ? packageName.slice(0, slashIdx) : null;
}

export function npmrcCandidates(env: NodeJS.ProcessEnv): string[] {
  return [
    env.NPM_CONFIG_USERCONFIG?.trim(),
    path.join(hostHome(env), ".npmrc"),
  ].filter((item): item is string => Boolean(item));
}

export function parseNpmrcAssignment(rawLine: string): { key: string; value: string } | null {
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

  // Node.js global fetch does not automatically honor HTTP_PROXY/HTTPS_PROXY/ALL_PROXY.
  // When a proxy is active in effective env and no custom fetchImpl is provided, prefer curl if available.
  if (!fetchImpl && hasAnyProxyEnv(env)) {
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

  const doFetch = fetchImpl ?? fetch;
  try {
    const response = await doFetch(url, {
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

export function resolveUpdateContext(options: CheckForUpdateOptions): ResolvedUpdateContext {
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
  const { env: effectiveEnv } = resolveUpdateProxyEnv(cwd, baseEnv);
  const { preferredRegistry, candidates } = resolveUpdateRegistryPlan({
    registryUrl: options.registryUrl,
    installMethod,
    env: effectiveEnv,
  });
  return {
    cwd,
    baseEnv,
    platform,
    pkgRoot,
    installMethod,
    currentVersion,
    effectiveEnv,
    preferredRegistry,
    candidates,
  };
}

export async function checkForUpdateWithContext(
  options: CheckForUpdateOptions,
  ctx: ResolvedUpdateContext,
): Promise<UpdateCheckResult> {
  const {
    platform,
    pkgRoot,
    installMethod,
    currentVersion,
    effectiveEnv,
    preferredRegistry,
    candidates,
  } = ctx;
  const rawSpecifier = (options.version || "latest").trim();
  if (!rawSpecifier) {
    throw new Error("--version must not be empty");
  }
  const targetSpecifier = isSemverVersion(rawSpecifier)
    ? normalizeVersionString(rawSpecifier)
    : rawSpecifier;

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
 * Check npm registry (with ~/.baton/update-check.json cache and effective proxy) for Baton updates.
 */
export async function checkForUpdate(
  options: CheckForUpdateOptions = {},
): Promise<UpdateCheckResult> {
  return checkForUpdateWithContext(options, resolveUpdateContext(options));
}
