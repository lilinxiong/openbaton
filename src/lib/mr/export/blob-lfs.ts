import { spawnSync } from "node:child_process";
import {
  defaultLoginUrl,
  resolveHostAuth,
  type CliTokenRunner,
  type ResolvedHostAuth,
} from "../auth.js";
import { expandLfsFile } from "../lfs.js";
import { fetchGitHubRawFile } from "../providers/github.js";
import { fetchGitLabRawFile } from "../providers/gitlab.js";
import type { MrSecretsTarget } from "../secrets.js";
import type { MrFileDiff, MrPlatform, MrSnapshot } from "../types.js";
import { parseMrUrl } from "../url.js";
import { resolveSecretsTarget } from "./load-snapshot.js";
import {
  getCachedExpandedLfs,
  getCachedMrSnapshot,
  MR_SNAPSHOT_CACHE_TTL_MS,
  peekCachedMrSnapshot,
  setCachedExpandedLfs,
} from "./snapshot-cache.js";

export const DEFAULT_FILE_BLOB_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB

export interface ExpandMrLfsOptions {
  snapshot?: MrSnapshot;
  repoDir?: string | null;
  auth?: ResolvedHostAuth;
  refresh?: boolean;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  secretsTarget?: MrSecretsTarget;
  fetchImpl?: typeof fetch;
  cliRunner?: CliTokenRunner;
  skipCliAuth?: boolean;
  nowMs?: number;
  ttlMs?: number;
}

export interface FetchFileBlobOptions {
  repoDir?: string | null;
  auth?: ResolvedHostAuth;
  maxBytes?: number;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  secretsTarget?: MrSecretsTarget;
  fetchImpl?: typeof fetch;
  cliRunner?: CliTokenRunner;
  skipCliAuth?: boolean;
}

async function fetchProviderRawFile(params: {
  platform: MrPlatform;
  origin: string;
  host: string;
  projectPath: string;
  canonicalUrl: string;
  loginUrl: string;
  sha: string;
  filePath: string;
  auth: ResolvedHostAuth;
  lfs: boolean;
  fetchImpl?: typeof fetch;
}): Promise<Buffer> {
  if (params.platform === "gitlab") {
    return await fetchGitLabRawFile({
      origin: params.origin,
      host: params.host,
      projectPath: params.projectPath,
      canonicalUrl: params.canonicalUrl,
      loginUrl: params.loginUrl,
      sha: params.sha,
      filePath: params.filePath,
      auth: params.auth,
      lfs: params.lfs,
      fetchImpl: params.fetchImpl,
    });
  }
  return await fetchGitHubRawFile({
    origin: params.origin,
    host: params.host,
    projectPath: params.projectPath,
    canonicalUrl: params.canonicalUrl,
    loginUrl: params.loginUrl,
    sha: params.sha,
    filePath: params.filePath,
    auth: params.auth,
    fetchImpl: params.fetchImpl,
  });
}

/**
 * Expand a single LFS pointer file inside a loaded/cached MR snapshot.
 */
export async function expandMrLfs(
  canonicalUrl: string,
  baseSha: string,
  headSha: string,
  filePath: string,
  options?: ExpandMrLfsOptions,
): Promise<MrFileDiff> {
  const parsed = parseMrUrl(canonicalUrl);
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? MR_SNAPSHOT_CACHE_TTL_MS;
  const cached = getCachedMrSnapshot(parsed.canonicalUrl, nowMs, ttlMs);

  const snapshot = options?.snapshot ?? cached?.snapshot;
  if (!snapshot) {
    throw new Error(
      `MR snapshot for "${parsed.canonicalUrl}" is not cached or has expired`,
    );
  }
  if (snapshot.base.sha !== baseSha || snapshot.head.sha !== headSha) {
    throw new Error(
      `MR snapshot SHAs do not match requested base=${baseSha}, head=${headSha}`,
    );
  }

  const lfsCacheKey = `${parsed.canonicalUrl}\0${baseSha}\0${headSha}\0${filePath}`;
  if (!options?.refresh) {
    const cachedLfs = getCachedExpandedLfs(lfsCacheKey);
    if (cachedLfs) return cachedLfs;
  }

  const file = snapshot.files.find((f) => f.path === filePath);
  if (!file) {
    throw new Error(`File "${filePath}" not found in MR "${parsed.canonicalUrl}"`);
  }

  const repoDir =
    options?.repoDir !== undefined ? options.repoDir : (cached?.repoDir ?? null);
  const secretsTarget = resolveSecretsTarget(options);
  const auth =
    options?.auth ??
    cached?.auth ??
    resolveHostAuth(parsed.host, parsed.platform, {
      target: secretsTarget,
      homeDir: options?.homeDir,
      env: options?.env,
      skipCli: options?.skipCliAuth,
      cliRunner: options?.cliRunner,
      nowMs,
    });

  const expanded = await expandLfsFile({
    repoDir,
    baseSha,
    headSha,
    file,
    env: options?.env,
    fetchRemoteRaw: async (sha, sidePath) =>
      await fetchProviderRawFile({
        platform: parsed.platform,
        origin: parsed.origin,
        host: parsed.host,
        projectPath: parsed.projectPath,
        canonicalUrl: parsed.canonicalUrl,
        loginUrl: parsed.loginUrl,
        sha,
        filePath: sidePath,
        auth,
        lfs: true,
        fetchImpl: options?.fetchImpl,
      }),
  });

  setCachedExpandedLfs(lfsCacheKey, expanded);
  return expanded;
}

/**
 * Fetch raw file blob at a specific commit SHA, trying local `git show` first
 * (with `GIT_NO_LAZY_FETCH=1`) and falling back to remote provider raw endpoints.
 * Exported for Phase 3 context extraction.
 */
export async function fetchFileBlob(
  snapshot: Pick<
    MrSnapshot,
    "canonicalUrl" | "platform" | "host" | "projectPath"
  >,
  sha: string,
  filePath: string,
  options?: FetchFileBlobOptions,
): Promise<Buffer> {
  const safeSha = sha.trim();
  if (!safeSha || safeSha.startsWith("-") || /[\s\0]/.test(safeSha)) {
    throw new Error(`Invalid commit SHA "${sha}"`);
  }
  const cleanFilePath = filePath.replace(/^\/+/, "");
  if (!cleanFilePath || cleanFilePath.includes("\0")) {
    throw new Error(`Invalid file path "${filePath}"`);
  }

  const maxBytes = options?.maxBytes ?? DEFAULT_FILE_BLOB_MAX_BYTES;
  const env = options?.env ?? process.env;
  const cached = peekCachedMrSnapshot(snapshot.canonicalUrl);
  const repoDir =
    options?.repoDir !== undefined ? options.repoDir : (cached?.repoDir ?? null);

  if (repoDir) {
    const res = spawnSync(
      "git",
      ["-C", repoDir, "--no-replace-objects", "show", `${safeSha}:${cleanFilePath}`],
      {
        env: {
          ...env,
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        maxBuffer: maxBytes + 1024,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (res.status === 0 && Buffer.isBuffer(res.stdout)) {
      if (res.stdout.byteLength > maxBytes) {
        throw new Error(
          `File blob "${cleanFilePath}" (${res.stdout.byteLength} bytes) exceeds ${maxBytes} byte limit`,
        );
      }
      return res.stdout;
    }
  }

  const origin = new URL(snapshot.canonicalUrl).origin;
  const loginUrl = defaultLoginUrl(origin, snapshot.platform);
  const secretsTarget = resolveSecretsTarget(options);
  const auth =
    options?.auth ??
    cached?.auth ??
    resolveHostAuth(snapshot.host, snapshot.platform, {
      target: secretsTarget,
      homeDir: options?.homeDir,
      env: options?.env,
      skipCli: options?.skipCliAuth,
      cliRunner: options?.cliRunner,
    });

  const buf = await fetchProviderRawFile({
    platform: snapshot.platform,
    origin,
    host: snapshot.host,
    projectPath: snapshot.projectPath,
    canonicalUrl: snapshot.canonicalUrl,
    loginUrl,
    sha: safeSha,
    filePath: cleanFilePath,
    auth,
    lfs: false,
    fetchImpl: options?.fetchImpl,
  });

  if (buf.byteLength > maxBytes) {
    throw new Error(
      `File blob "${cleanFilePath}" (${buf.byteLength} bytes) exceeds ${maxBytes} byte limit`,
    );
  }

  return buf;
}
