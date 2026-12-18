import { spawnSync } from "node:child_process";
import { loadConfig, type Config } from "../config.js";
import {
  defaultLoginUrl,
  resolveHostAuth,
  type CliTokenRunner,
  type ResolvedHostAuth,
} from "./auth.js";
import type { CliRunnerOverride, ReviewFetchLike } from "./engines.js";
import { computeFileFingerprint, diffFileFingerprints } from "./fingerprint.js";
import {
  collectLocalGitDiff,
  findLocalRepo,
  inspectLocalRepoAlignment,
} from "./git-diff.js";
import { expandLfsFile } from "./lfs.js";
import {
  fetchGitHubPrMetadata,
  fetchGitHubRawFile,
  fetchGitHubRemoteDiffs,
} from "./providers/github.js";
import {
  fetchGitLabMrMetadata,
  fetchGitLabRawFile,
  fetchGitLabRemoteDiffs,
} from "./providers/gitlab.js";
import { reconcileMrCommentsOnRefresh } from "./reconcile.js";
import type { MrSecretsTarget } from "./secrets.js";
import {
  openMrStore,
  type MrFileIndexEntry,
  type MrStore,
  type MrStoreTarget,
} from "./store.js";
import type { MrCommitRef, MrFileDiff, MrPlatform, MrSnapshot } from "./types.js";
import { parseMrUrl } from "./url.js";

export const MR_SNAPSHOT_CACHE_MAX = 4;
export const MR_SNAPSHOT_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MR_LFS_CACHE_MAX = 8;
export const DEFAULT_FILE_BLOB_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MR_FILES_CHUNK_SIZE = 40;

export type MrLoadStage =
  | "auth"
  | "metadata"
  | "local_repo"
  | "fetching_refs"
  | "computing_diff"
  | "fetching_remote_diffs"
  | "hydrating"
  | "verifying_comments";

export interface MrLoadProgressInfo {
  stage: MrLoadStage;
  message: string;
  loadedCount?: number;
  totalCount?: number;
}

export interface MrLoadMetaInfo {
  url: string;
  canonicalUrl: string;
  platform: MrPlatform;
  host: string;
  projectPath: string;
  iid: number | string;
  title: string;
  webUrl: string;
  base: MrCommitRef;
  head: MrCommitRef;
  repoFound: boolean;
  source: MrSnapshot["source"];
}

export interface MrLoadFilesChunkInfo {
  files: MrFileDiff[];
  fingerprints: Record<string, string>;
  loadedCount: number;
  totalCount?: number;
}

export type MrLoadProgressEvent =
  | ({ type: "progress" } & MrLoadProgressInfo)
  | { type: "meta"; meta: MrLoadMetaInfo }
  | ({ type: "files_chunk" } & MrLoadFilesChunkInfo);

export interface MrRefreshStats {
  retainedRead: number;
  unchangedCount: number;
  modifiedCount: number;
  addedCount: number;
  removedCount: number;
  prunedCommentsCount?: number;
  retainedCommentsCount?: number;
  prunedCommentIds?: string[];
}

export interface LoadMrSnapshotOptions {
  refresh?: boolean;
  workspaceDirs?: string[];
  cwd?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  secretsTarget?: MrSecretsTarget;
  storeTarget?: MrStoreTarget;
  store?: MrStore;
  config?: Config;
  auth?: ResolvedHostAuth;
  fetchImpl?: typeof fetch;
  cliRunner?: CliTokenRunner;
  cliRunnerOverride?: CliRunnerOverride;
  reviewFetchOverride?: ReviewFetchLike;
  skipCliAuth?: boolean;
  persist?: boolean;
  nowMs?: number;
  ttlMs?: number;
  signal?: AbortSignal;
  onProgress?: (info: MrLoadProgressInfo) => void;
  onMeta?: (meta: MrLoadMetaInfo) => void;
  onFilesChunk?: (chunk: MrLoadFilesChunkInfo) => void;
}

export interface LoadMrSnapshotResult {
  snapshot: MrSnapshot;
  repoDir: string | null;
  auth: ResolvedHostAuth;
  refreshStats: MrRefreshStats | null;
  fromCache: boolean;
}

interface SnapshotCacheEntry {
  snapshot: MrSnapshot;
  repoDir: string | null;
  auth: ResolvedHostAuth;
  origin: string;
  loginUrl: string;
  cachedAt: number;
}

const snapshotCache = new Map<string, SnapshotCacheEntry>();
const expandedLfsCache = new Map<string, MrFileDiff>();

export function clearMrSnapshotCache(): void {
  snapshotCache.clear();
  expandedLfsCache.clear();
}

/** Evict a single cached MR snapshot by canonical URL (e.g. after local git sync). */
export function invalidateMrSnapshotCache(canonicalUrl: string): boolean {
  return snapshotCache.delete(canonicalUrl);
}

/** Evict cached snapshots and expanded LFS entries for a specific host after auth changes. */
export function invalidateMrCacheForHost(host: string): void {
  const normalizedHost = host.trim().toLowerCase();
  if (!normalizedHost) return;
  for (const [key, entry] of snapshotCache.entries()) {
    if (entry.snapshot.host.toLowerCase() === normalizedHost) {
      snapshotCache.delete(key);
    }
  }
  for (const key of expandedLfsCache.keys()) {
    const canonicalUrl = key.split("\0", 1)[0];
    try {
      if (new URL(canonicalUrl).host.toLowerCase() === normalizedHost) {
        expandedLfsCache.delete(key);
      }
    } catch {
      // ignore malformed cache key
    }
  }
}

export function getCachedMrSnapshot(
  canonicalUrl: string,
  nowMs = Date.now(),
  ttlMs = MR_SNAPSHOT_CACHE_TTL_MS,
): SnapshotCacheEntry | null {
  const entry = snapshotCache.get(canonicalUrl);
  if (!entry) return null;
  if (nowMs - entry.cachedAt >= ttlMs) {
    snapshotCache.delete(canonicalUrl);
    return null;
  }
  // Promote to MRU position
  snapshotCache.delete(canonicalUrl);
  snapshotCache.set(canonicalUrl, entry);
  return entry;
}

function setCachedMrSnapshot(
  canonicalUrl: string,
  entry: SnapshotCacheEntry,
): void {
  if (snapshotCache.has(canonicalUrl)) {
    snapshotCache.delete(canonicalUrl);
  }
  snapshotCache.set(canonicalUrl, entry);
  while (snapshotCache.size > MR_SNAPSHOT_CACHE_MAX) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    snapshotCache.delete(oldestKey);
  }
}

function setCachedExpandedLfs(key: string, file: MrFileDiff): void {
  if (expandedLfsCache.has(key)) {
    expandedLfsCache.delete(key);
  }
  expandedLfsCache.set(key, file);
  while (expandedLfsCache.size > MR_LFS_CACHE_MAX) {
    const oldestKey = expandedLfsCache.keys().next().value;
    if (oldestKey === undefined) break;
    expandedLfsCache.delete(oldestKey);
  }
}

function resolveSecretsTarget(options?: LoadMrSnapshotOptions): MrSecretsTarget | undefined {
  if (options?.secretsTarget) return options.secretsTarget;
  if (options?.homeDir) return options.homeDir;
  if (options?.env) return { env: options.env };
  return undefined;
}

function resolveStoreTarget(options?: LoadMrSnapshotOptions): MrStoreTarget | undefined {
  if (options?.storeTarget) return options.storeTarget;
  if (options?.homeDir) return options.homeDir;
  if (options?.env) return { env: options.env };
  return undefined;
}

function resolveOptionalConfig(options?: LoadMrSnapshotOptions): Config | undefined {
  if (options?.config) return options.config;
  try {
    return loadConfig(options?.cwd ?? process.cwd(), { env: options?.env });
  } catch {
    return undefined;
  }
}

function resolveConfiguredWorkspaceDirs(options?: LoadMrSnapshotOptions): string[] {
  if (options?.workspaceDirs !== undefined) {
    return options.workspaceDirs;
  }
  return resolveOptionalConfig(options)?.mr?.workspace_dirs ?? [];
}

function buildGitFetchExtraHeaders(
  platform: "gitlab" | "github",
  auth: ResolvedHostAuth,
): string[] {
  if (!auth.token) return [];
  if (platform === "gitlab") {
    return [`PRIVATE-TOKEN: ${auth.token}`];
  }
  return [`Authorization: Bearer ${auth.token}`];
}

function checkAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error(typeof signal.reason === "string" ? signal.reason : "Aborted");
  err.name = "AbortError";
  throw err;
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted) || (error instanceof Error && error.name === "AbortError");
}

function buildChunkFingerprints(
  canonicalUrl: string,
  files: readonly MrFileDiff[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const file of files) {
    out[file.path] = computeFileFingerprint(canonicalUrl, file);
  }
  return out;
}

async function emitFilesInChunks(
  canonicalUrl: string,
  files: readonly MrFileDiff[],
  options?: Pick<LoadMrSnapshotOptions, "signal" | "onFilesChunk">,
): Promise<void> {
  if (!options?.onFilesChunk || files.length === 0) return;
  const totalCount = files.length;
  for (let i = 0; i < files.length; i += MR_FILES_CHUNK_SIZE) {
    checkAborted(options.signal);
    const slice = files.slice(i, i + MR_FILES_CHUNK_SIZE);
    options.onFilesChunk({
      files: slice,
      fingerprints: buildChunkFingerprints(canonicalUrl, slice),
      loadedCount: Math.min(i + slice.length, totalCount),
      totalCount,
    });
    if (i + MR_FILES_CHUNK_SIZE < files.length) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
}

/**
 * Load an MR/PR snapshot: check LRU cache, resolve host auth, fetch metadata,
 * prefer local Git exact diff (with temp bare-repo fetch fallback) when local repo exists,
 * fall back to remote API/web diff, persist history + file index to SQLite, and compute
 * incremental refresh statistics when a previous index exists.
 */
export async function loadMrSnapshot(
  url: string,
  options?: LoadMrSnapshotOptions,
): Promise<LoadMrSnapshotResult> {
  checkAborted(options?.signal);
  const parsed = parseMrUrl(url);
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? MR_SNAPSHOT_CACHE_TTL_MS;

  if (!options?.refresh) {
    const cached = getCachedMrSnapshot(parsed.canonicalUrl, nowMs, ttlMs);
    if (cached) {
      const freshLocalRepoStatus = inspectLocalRepoAlignment({
        repoDir: cached.repoDir,
        sourceBranch: cached.snapshot.head.ref,
        remoteHeadSha: cached.snapshot.head.sha,
        env: options?.env,
      });
      const freshSnapshot: MrSnapshot = {
        ...cached.snapshot,
        localRepoStatus: freshLocalRepoStatus,
      };
      cached.snapshot = freshSnapshot;
      options?.onProgress?.({
        stage: "hydrating",
        message: "Loading cached MR snapshot...",
        loadedCount: freshSnapshot.files.length,
        totalCount: freshSnapshot.files.length,
      });
      options?.onMeta?.({
        url: freshSnapshot.url,
        canonicalUrl: freshSnapshot.canonicalUrl,
        platform: freshSnapshot.platform,
        host: freshSnapshot.host,
        projectPath: freshSnapshot.projectPath,
        iid: freshSnapshot.iid,
        title: freshSnapshot.title,
        webUrl: freshSnapshot.webUrl,
        base: freshSnapshot.base,
        head: freshSnapshot.head,
        repoFound: Boolean(cached.repoDir),
        source: freshSnapshot.source,
      });
      await emitFilesInChunks(freshSnapshot.canonicalUrl, freshSnapshot.files, options);
      checkAborted(options?.signal);
      return {
        snapshot: freshSnapshot,
        repoDir: cached.repoDir,
        auth: cached.auth,
        refreshStats: null,
        fromCache: true,
      };
    }
  }

  checkAborted(options?.signal);
  options?.onProgress?.({
    stage: "auth",
    message: `Resolving authentication for ${parsed.host}...`,
  });

  const secretsTarget = resolveSecretsTarget(options);
  const auth =
    options?.auth ??
    resolveHostAuth(parsed.host, parsed.platform, {
      target: secretsTarget,
      homeDir: options?.homeDir,
      env: options?.env,
      skipCli: options?.skipCliAuth,
      cliRunner: options?.cliRunner,
      nowMs,
    });

  checkAborted(options?.signal);
  options?.onProgress?.({
    stage: "metadata",
    message: `Fetching metadata for ${parsed.projectPath} !${parsed.iid}...`,
  });

  const gitlabMeta =
    parsed.platform === "gitlab"
      ? await fetchGitLabMrMetadata(parsed, auth, {
          fetchImpl: options?.fetchImpl,
          signal: options?.signal,
        })
      : null;
  const githubMeta =
    parsed.platform === "github"
      ? await fetchGitHubPrMetadata(parsed, auth, { fetchImpl: options?.fetchImpl })
      : null;
  const meta = (gitlabMeta ?? githubMeta)!;

  checkAborted(options?.signal);
  options?.onProgress?.({
    stage: "local_repo",
    message: `Checking local repository for ${parsed.projectPath}...`,
  });

  const workspaceDirs = resolveConfiguredWorkspaceDirs(options);
  const repoDir = findLocalRepo(
    parsed.host,
    parsed.projectPath,
    workspaceDirs,
    options?.cwd,
    {
      env: options?.env,
      sourceBranch: meta.head.ref,
      headSha: meta.head.sha,
    },
  );

  checkAborted(options?.signal);
  const initialSource: MrSnapshot["source"] =
    repoDir && meta.base.sha && meta.head.sha ? "hybrid" : "remote-api";
  options?.onMeta?.({
    url: url.trim(),
    canonicalUrl: parsed.canonicalUrl,
    platform: parsed.platform,
    host: parsed.host,
    projectPath: parsed.projectPath,
    iid: parsed.iid,
    title: meta.title,
    webUrl: meta.webUrl,
    base: meta.base,
    head: meta.head,
    repoFound: Boolean(repoDir),
    source: initialSource,
  });

  let files: MrFileDiff[] | null = null;
  let source: MrSnapshot["source"] = "remote-api";

  if (repoDir && meta.base.sha && meta.head.sha) {
    checkAborted(options?.signal);
    options?.onProgress?.({
      stage: "fetching_refs",
      message: "Preparing local Git commits and diff...",
    });
    try {
      const fallbackRefs =
        parsed.platform === "gitlab"
          ? [`refs/merge-requests/${parsed.iid}/head`]
          : [`refs/pull/${parsed.iid}/head`];
      const localResult = collectLocalGitDiff(
        repoDir,
        parsed.host,
        parsed.projectPath,
        meta.base.sha,
        meta.head.sha,
        {
          extraHeaders: buildGitFetchExtraHeaders(parsed.platform, auth),
          fallbackRefs,
          sourceBranch: meta.head.ref,
          targetBranch: meta.base.ref,
          platform: parsed.platform,
          auth,
          env: options?.env,
        },
      );
      files = localResult.files;
      source = "hybrid";
      checkAborted(options?.signal);
      options?.onProgress?.({
        stage: "computing_diff",
        message: `Parsed ${files.length} changed files`,
        loadedCount: files.length,
        totalCount: files.length,
      });
      await emitFilesInChunks(parsed.canonicalUrl, files, options);
    } catch (error) {
      if (isAbortError(error, options?.signal)) {
        throw error;
      }
      files = null;
    }
  }

  if (!files) {
    checkAborted(options?.signal);
    options?.onProgress?.({
      stage: "fetching_remote_diffs",
      message: "Fetching file diffs from remote API...",
    });
    if (parsed.platform === "gitlab") {
      files = await fetchGitLabRemoteDiffs(parsed, auth, {
        fetchImpl: options?.fetchImpl,
        signal: options?.signal,
        onFilesPage: (pageFiles, info) => {
          checkAborted(options?.signal);
          options?.onProgress?.({
            stage: "fetching_remote_diffs",
            message: info.totalCount
              ? `Fetched ${info.loadedCount} / ${info.totalCount} files...`
              : `Fetched ${info.loadedCount} files...`,
            loadedCount: info.loadedCount,
            ...(info.totalCount !== undefined ? { totalCount: info.totalCount } : {}),
          });
          if (options?.onFilesChunk && pageFiles.length > 0) {
            const pageStart = info.loadedCount - pageFiles.length;
            for (let i = 0; i < pageFiles.length; i += MR_FILES_CHUNK_SIZE) {
              const slice = pageFiles.slice(i, i + MR_FILES_CHUNK_SIZE);
              options.onFilesChunk({
                files: slice,
                fingerprints: buildChunkFingerprints(parsed.canonicalUrl, slice),
                loadedCount: pageStart + i + slice.length,
                ...(info.totalCount !== undefined ? { totalCount: info.totalCount } : {}),
              });
            }
          }
        },
      });
    } else {
      files = await fetchGitHubRemoteDiffs(parsed, auth, {
        fetchImpl: options?.fetchImpl,
        preferWebDiff: githubMeta?.usedWebCookies,
      });
      checkAborted(options?.signal);
      await emitFilesInChunks(parsed.canonicalUrl, files, options);
    }
    source = "remote-api";
  }

  checkAborted(options?.signal);
  options?.onProgress?.({
    stage: "hydrating",
    message: "Hydrating review state & file index...",
    loadedCount: files.length,
    totalCount: files.length,
  });

  const localRepoStatus = inspectLocalRepoAlignment({
    repoDir,
    sourceBranch: meta.head.ref,
    remoteHeadSha: meta.head.sha,
    env: options?.env,
  });

  const snapshot: MrSnapshot = {
    url: url.trim(),
    canonicalUrl: parsed.canonicalUrl,
    platform: parsed.platform,
    host: parsed.host,
    projectPath: parsed.projectPath,
    iid: parsed.iid,
    title: meta.title,
    webUrl: meta.webUrl,
    base: meta.base,
    head: meta.head,
    files,
    fetchedAt: nowMs,
    source,
    localRepoStatus,
  };

  let refreshStats: MrRefreshStats | null = null;
  if (options?.persist !== false) {
    const store =
      options?.store ?? (await openMrStore(resolveStoreTarget(options)));
    try {
      const prevIndex = store.getFileIndex(parsed.canonicalUrl);
      const indexedFiles: MrFileIndexEntry[] = files.map((file) => ({
        ...file,
        fingerprint: computeFileFingerprint(parsed.canonicalUrl, file),
      }));

      store.upsertHistory({
        canonicalUrl: parsed.canonicalUrl,
        platform: parsed.platform,
        host: parsed.host,
        projectPath: parsed.projectPath,
        iid: parsed.iid,
        title: snapshot.title,
        baseSha: snapshot.base.sha,
        headSha: snapshot.head.sha,
        lastOpenedAt: nowMs,
      });

      const retained = store.retainReadFilesByFingerprint(
        parsed.canonicalUrl,
        indexedFiles.map((f) => ({
          path: f.path,
          fingerprint: f.fingerprint!,
        })),
      );

      store.retainReviewsByFingerprint(
        parsed.canonicalUrl,
        indexedFiles.map((f) => ({
          path: f.path,
          fingerprint: f.fingerprint!,
        })),
      );

      store.retainTriagesByFingerprint(
        parsed.canonicalUrl,
        indexedFiles.map((f) => ({
          path: f.path,
          fingerprint: f.fingerprint!,
        })),
      );

      const fpDiff = prevIndex
        ? diffFileFingerprints(prevIndex.files, indexedFiles, parsed.canonicalUrl)
        : null;

      let reconcileResult: Awaited<ReturnType<typeof reconcileMrCommentsOnRefresh>> | null = null;
      const existingComments = store.listMrComments(parsed.canonicalUrl);
      const anyFileChanged = fpDiff
        ? fpDiff.modified.length > 0 || fpDiff.added.length > 0 || fpDiff.removed.length > 0
        : false;
      const shaChanged = prevIndex
        ? prevIndex.headSha !== snapshot.head.sha || prevIndex.baseSha !== snapshot.base.sha
        : false;

      if (
        prevIndex &&
        existingComments.length > 0 &&
        fpDiff &&
        (shaChanged || anyFileChanged)
      ) {
        checkAborted(options?.signal);
        options?.onProgress?.({
          stage: "verifying_comments",
          message: `Verifying ${existingComments.length} review comments against updated diff...`,
        });
        reconcileResult = await reconcileMrCommentsOnRefresh({
          canonicalUrl: parsed.canonicalUrl,
          prevHeadSha: prevIndex.headSha,
          nextHeadSha: snapshot.head.sha,
          prevFiles: prevIndex.files,
          nextFiles: indexedFiles,
          fpDiff,
          comments: existingComments,
          config: resolveOptionalConfig(options),
          secrets: secretsTarget,
          env: options?.env,
          cliRunnerOverride: options?.cliRunnerOverride,
          fetchOverride: options?.reviewFetchOverride,
          signal: options?.signal,
        });

        if (reconcileResult.prunedIds.length > 0) {
          store.deleteMrComments(parsed.canonicalUrl, reconcileResult.prunedIds);
        }
        const existingById = new Map(existingComments.map((c) => [c.id, c]));
        for (const upd of reconcileResult.updatedComments) {
          const orig = existingById.get(upd.id);
          if (!orig) continue;
          store.upsertMrComment({
            id: orig.id,
            canonicalUrl: orig.canonicalUrl,
            path: orig.path,
            hunkIndex: upd.hunkIndex,
            side: upd.side,
            oldLine: upd.oldLine,
            newLine: upd.newLine,
            codeSnippet: upd.codeSnippet ?? orig.codeSnippet,
            body: orig.body,
            sourceEngine: orig.sourceEngine,
            sourceModel: orig.sourceModel,
            risk: orig.risk,
            headSha: upd.headSha,
            fileFingerprint: upd.fileFingerprint,
            createdAt: orig.createdAt,
          });
        }
      }

      store.saveFileIndex({
        canonicalUrl: parsed.canonicalUrl,
        baseSha: snapshot.base.sha,
        headSha: snapshot.head.sha,
        files: indexedFiles,
        updatedAt: nowMs,
      });

      if (prevIndex && fpDiff) {
        refreshStats = {
          retainedRead: retained.length,
          unchangedCount: fpDiff.unchanged.length,
          modifiedCount: fpDiff.modified.length,
          addedCount: fpDiff.added.length,
          removedCount: fpDiff.removed.length,
          ...(reconcileResult
            ? {
                prunedCommentsCount: reconcileResult.prunedIds.length,
                retainedCommentsCount: reconcileResult.retainedCount,
                prunedCommentIds: reconcileResult.prunedIds,
              }
            : {}),
        };
      }
    } finally {
      if (!options?.store) {
        store.close();
      }
    }
  }

  setCachedMrSnapshot(parsed.canonicalUrl, {
    snapshot,
    repoDir,
    auth,
    origin: parsed.origin,
    loginUrl: parsed.loginUrl,
    cachedAt: nowMs,
  });

  return {
    snapshot,
    repoDir,
    auth,
    refreshStats,
    fromCache: false,
  };
}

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
    const cachedLfs = expandedLfsCache.get(lfsCacheKey);
    if (cachedLfs) {
      expandedLfsCache.delete(lfsCacheKey);
      expandedLfsCache.set(lfsCacheKey, cachedLfs);
      return cachedLfs;
    }
  }

  const file = snapshot.files.find((f) => f.path === filePath);
  if (!file) {
    throw new Error(`File "${filePath}" not found in MR "${parsed.canonicalUrl}"`);
  }

  const repoDir =
    options?.repoDir !== undefined ? options.repoDir : (cached?.repoDir ?? null);
  const secretsTarget =
    options?.secretsTarget ??
    (options?.homeDir
      ? options.homeDir
      : options?.env
        ? { env: options.env }
        : undefined);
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
    fetchRemoteRaw: async (sha, sidePath) => {
      if (parsed.platform === "gitlab") {
        return await fetchGitLabRawFile({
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
        });
      }
      return await fetchGitHubRawFile({
        origin: parsed.origin,
        host: parsed.host,
        projectPath: parsed.projectPath,
        canonicalUrl: parsed.canonicalUrl,
        loginUrl: parsed.loginUrl,
        sha,
        filePath: sidePath,
        auth,
        fetchImpl: options?.fetchImpl,
      });
    },
  });

  setCachedExpandedLfs(lfsCacheKey, expanded);
  return expanded;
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
  const cached = snapshotCache.get(snapshot.canonicalUrl);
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
  const secretsTarget =
    options?.secretsTarget ??
    (options?.homeDir
      ? options.homeDir
      : options?.env
        ? { env: options.env }
        : undefined);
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

  const buf =
    snapshot.platform === "gitlab"
      ? await fetchGitLabRawFile({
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
        })
      : await fetchGitHubRawFile({
          origin,
          host: snapshot.host,
          projectPath: snapshot.projectPath,
          canonicalUrl: snapshot.canonicalUrl,
          loginUrl,
          sha: safeSha,
          filePath: cleanFilePath,
          auth,
          fetchImpl: options?.fetchImpl,
        });

  if (buf.byteLength > maxBytes) {
    throw new Error(
      `File blob "${cleanFilePath}" (${buf.byteLength} bytes) exceeds ${maxBytes} byte limit`,
    );
  }

  return buf;
}
