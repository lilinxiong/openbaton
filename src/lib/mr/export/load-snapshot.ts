import type { TokenSpeedSample } from "../token-speed.js";
import { loadConfig, type Config } from "../../config.js";
import {
  resolveHostAuth,
  type CliTokenRunner,
  type ResolvedHostAuth,
} from "../auth.js";
import type { CliRunnerOverride, ReviewFetchLike } from "../engines.js";
import { restoreSuccessfulReview } from "./review-baseline.js";
import { runGitAsync } from "../git/exec.js";
import { computeFileFingerprint, diffFileFingerprints } from "../fingerprint.js";
import {
  collectLocalGitDiff,
  findLocalRepo,
  inspectLocalRepoAlignment,
} from "../git-diff.js";
import {
  fetchGitHubPrMetadata,
  fetchGitHubRemoteDiffs,
} from "../providers/github.js";
import {
  fetchGitLabMrMetadata,
  fetchGitLabRemoteDiffs,
} from "../providers/gitlab.js";
import { reconcileMrCommentsOnRefresh } from "../reconcile.js";
import type { MrSecretsTarget } from "../secrets.js";
import {
  openMrStore,
  type MrFileIndexEntry,
  type MrFileIndexRecord,
  type MrStore,
  type MrStoreTarget,
} from "../store.js";
import type {
  MrCommitRef,
  MrFileDiff,
  MrPlatform,
  MrSnapshot,
} from "../types.js";
import { parseMrUrl, type ParsedMrUrl } from "../url.js";
import {
  getCachedMrSnapshot,
  MR_SNAPSHOT_CACHE_TTL_MS,
  setCachedMrSnapshot,
} from "./snapshot-cache.js";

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
  providerBaseSha?: string;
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
  | ({ type: "files_chunk" } & MrLoadFilesChunkInfo)
  | ({ type: "token_speed"; stage: "reconcile"; engineId: string } & TokenSpeedSample);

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
  remoteFirst?: boolean;
  expectedHeadSha?: string;
  expectedBaseSha?: string;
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
  onTokenSpeed?: (engineId: string, sample: TokenSpeedSample) => void;
  onMeta?: (meta: MrLoadMetaInfo) => void;
  onFilesChunk?: (chunk: MrLoadFilesChunkInfo) => void;
}

export class MrRevisionMismatchError extends Error {
  constructor() {
    super("MR revision changed; reload before preparing the local diff");
    this.name = "MrRevisionMismatchError";
  }
}

export interface LoadMrSnapshotResult {
  snapshot: MrSnapshot;
  repoDir: string | null;
  auth: ResolvedHostAuth;
  refreshStats: MrRefreshStats | null;
  fromCache: boolean;
}

/** Resolve the secrets storage target from snapshot/blob options. */
export function resolveSecretsTarget(options?: {
  secretsTarget?: MrSecretsTarget;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}): MrSecretsTarget | undefined {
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

async function tryLoadFromCache(
  canonicalUrl: string,
  nowMs: number,
  ttlMs: number,
  options?: LoadMrSnapshotOptions,
): Promise<LoadMrSnapshotResult | null> {
  let cached = getCachedMrSnapshot(canonicalUrl, nowMs, ttlMs);
  if (!cached) return null;

  // Defer local inspection to preparation, even for a cache hit on a large checkout.
  if (options?.remoteFirst) {
    cached = { ...cached, repoDir: null };
    setCachedMrSnapshot(canonicalUrl, cached);
  }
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
    providerBaseSha: freshSnapshot.providerBaseSha,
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

async function fetchRemoteDiffFiles(
  parsed: ParsedMrUrl,
  auth: ResolvedHostAuth,
  usedWebCookies: boolean | undefined,
  options?: LoadMrSnapshotOptions,
): Promise<MrFileDiff[]> {
  checkAborted(options?.signal);
  options?.onProgress?.({
    stage: "fetching_remote_diffs",
    message: "Fetching file diffs from remote API...",
  });
  if (parsed.platform === "gitlab") {
    return await fetchGitLabRemoteDiffs(parsed, auth, {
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
  }

  const files = await fetchGitHubRemoteDiffs(parsed, auth, {
    fetchImpl: options?.fetchImpl,
    preferWebDiff: usedWebCookies,
  });
  checkAborted(options?.signal);
  await emitFilesInChunks(parsed.canonicalUrl, files, options);
  return files;
}

async function persistAndReconcileSnapshot(
  parsed: ParsedMrUrl,
  snapshot: MrSnapshot,
  nowMs: number,
  secretsTarget: MrSecretsTarget | undefined,
  options?: LoadMrSnapshotOptions,
): Promise<MrRefreshStats | null> {
  const store = options?.store ?? (await openMrStore(resolveStoreTarget(options)));
  try {
    const prevIndex = store.getFileIndex(parsed.canonicalUrl);
    const indexedFiles: MrFileIndexEntry[] = snapshot.files.map((file) => ({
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

    const fingerprintEntries = indexedFiles.map((f) => ({
      path: f.path,
      fingerprint: f.fingerprint!,
    }));
    checkAborted(options?.signal);
    restoreSuccessfulReview(
      store, parsed.canonicalUrl, snapshot.head.sha, indexedFiles,
      snapshot.localRepoStatus?.repoDir ?? null, options?.env, prevIndex?.headSha,
      snapshot.base.sha, prevIndex?.baseSha,
    );
    const retained = store.retainReadFilesByFingerprint(parsed.canonicalUrl, fingerprintEntries);
    store.retainReviewsByFingerprint(parsed.canonicalUrl, fingerprintEntries);
    store.retainTriagesByFingerprint(parsed.canonicalUrl, fingerprintEntries);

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
        onTokenSpeed: options?.onTokenSpeed,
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
      providerBaseSha: snapshot.providerBaseSha,
      source: snapshot.source,
      headSha: snapshot.head.sha,
      files: indexedFiles,
      updatedAt: nowMs,
    });

    if (prevIndex && fpDiff) {
      return {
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
    return null;
  } finally {
    if (!options?.store) {
      store.close();
    }
  }
}

async function matchesLegacyGitHubMergeBase(
  previous: MrFileIndexRecord, parsed: ParsedMrUrl, providerBaseSha: string,
  workspaceDirs: string[], options?: LoadMrSnapshotOptions,
): Promise<boolean> {
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
  if (![previous.baseSha, previous.headSha, providerBaseSha].every(value => sha.test(value))) return false;
  const repoDir = findLocalRepo(parsed.host, parsed.projectPath, workspaceDirs, options?.cwd, {
    env: options?.env, headSha: previous.headSha,
  });
  if (!repoDir) return false;
  const result = await runGitAsync(["-C", repoDir, "--no-replace-objects", "merge-base", providerBaseSha, previous.headSha], {
    env: { ...(options?.env ?? process.env), GIT_NO_LAZY_FETCH: "1" }, timeoutMs: 5_000,
  });
  return result.status === 0 && result.stdout.trim() === previous.baseSha;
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

  const guarded = options?.expectedHeadSha !== undefined || options?.expectedBaseSha !== undefined;
  const guardedHydration = guarded && !options?.remoteFirst;
  if (!options?.refresh && !options?.remoteFirst && !guarded) {
    const cachedResult = await tryLoadFromCache(parsed.canonicalUrl, nowMs, ttlMs, options);
    if (cachedResult) return cachedResult;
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
  // A background hydration must only operate on the provider revision from
  // which the preview was created. GitHub metadata uses the target tip here;
  // its local diff resolves the merge base after this validation.
  if ((options?.expectedHeadSha !== undefined && options.expectedHeadSha !== meta.head.sha) ||
      (options?.expectedBaseSha !== undefined && options.expectedBaseSha !== meta.base.sha)) {
    throw new MrRevisionMismatchError();
  }

  // A cached diff is reusable only while both ends still match the remote MR.
  if (options?.remoteFirst && !options.refresh) {
    const cached = getCachedMrSnapshot(parsed.canonicalUrl, nowMs, ttlMs);
    if (cached && meta.head.sha && meta.base.sha && cached.snapshot.head.sha === meta.head.sha &&
        cached.snapshot.head.ref === meta.head.ref &&
        (cached.snapshot.providerBaseSha ?? cached.snapshot.base.sha) === meta.base.sha) {
      cached.auth = auth;
      const result = await tryLoadFromCache(parsed.canonicalUrl, nowMs, ttlMs, options);
      if (result) return result;
    }
  }

  checkAborted(options?.signal);
  options?.onProgress?.({
    stage: "local_repo",
    message: `Checking local repository for ${parsed.projectPath}...`,
  });

  const workspaceDirs = resolveConfiguredWorkspaceDirs(options);
  const repoDir = options?.remoteFirst ? null : findLocalRepo(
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
  if (guardedHydration && (!repoDir || !meta.base.sha || !meta.head.sha)) {
    throw new Error("Local MR diff is unavailable for this revision");
  }
  // On reopening a previously refreshed MR, keep the exact local patches.
  // Replacing them with truncated provider diffs would discard read/review state.
  let indexed: MrFileIndexRecord | undefined;
  if (options?.remoteFirst && !options.refresh && options.persist !== false &&
      meta.base.sha && meta.head.sha) {
    const store = options.store ?? await openMrStore(resolveStoreTarget(options));
    try {
      const previous = store.getFileIndex(parsed.canonicalUrl);
      if (previous?.headSha === meta.head.sha &&
          (previous.files.length || previous.source) && previous.files.every(file => typeof file.patch === "string")) {
        if ((previous.providerBaseSha ?? previous.baseSha) === meta.base.sha) {
          indexed = previous;
        } else if (parsed.platform === "github" && !previous.providerBaseSha &&
            await matchesLegacyGitHubMergeBase(previous, parsed, meta.base.sha, workspaceDirs, options)) {
          // Older exact GitHub indexes only stored the merge base. Verify it
          // locally before reusing and backfilling the provider target revision.
          indexed = { ...previous, source: "hybrid" };
        }
      }
    } finally {
      if (!options.store) store.close();
    }
  }
  checkAborted(options?.signal);
  const initialSource: MrSnapshot["source"] = indexed?.source ??
    (!options?.remoteFirst && repoDir && meta.base.sha && meta.head.sha ? "hybrid" : "remote-api");
  const emitMeta = (baseSha: string, source: MrSnapshot["source"]) => options?.onMeta?.({
    url: url.trim(),
    canonicalUrl: parsed.canonicalUrl,
    platform: parsed.platform,
    host: parsed.host,
    projectPath: parsed.projectPath,
    iid: parsed.iid,
    title: meta.title,
    webUrl: meta.webUrl,
    base: { ...meta.base, sha: baseSha },
    providerBaseSha: meta.base.sha,
    head: meta.head,
    repoFound: Boolean(repoDir),
    source,
  });
  if (!guardedHydration) emitMeta(indexed?.baseSha ?? meta.base.sha, initialSource);

  let files: MrFileDiff[] | null = indexed?.files.map(({ fingerprint, ...file }) => file) ?? null;
  if (files) await emitFilesInChunks(parsed.canonicalUrl, files, options);
  let source: MrSnapshot["source"] = indexed?.source ?? "remote-api";
  let effectiveBaseSha = indexed?.baseSha ?? meta.base.sha;

  if (!options?.remoteFirst && repoDir && meta.base.sha && meta.head.sha) {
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
      effectiveBaseSha = localResult.resolvedBaseSha;
      source = "hybrid";
      checkAborted(options?.signal);
      if (guardedHydration) emitMeta(effectiveBaseSha, source);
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
      if (guardedHydration) throw new Error("Local MR diff is unavailable for this revision");
      files = null;
    }
  }

  if (!files) {
    files = await fetchRemoteDiffFiles(parsed, auth, githubMeta?.usedWebCookies, options);
    source = "remote-api";
    effectiveBaseSha = meta.base.sha;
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
    base: {
      ...meta.base,
      sha: effectiveBaseSha,
    },
    providerBaseSha: meta.base.sha,
    head: meta.head,
    files,
    fetchedAt: nowMs,
    source,
    localRepoStatus,
  };

  const refreshStats =
    options?.persist !== false
      ? await persistAndReconcileSnapshot(parsed, snapshot, nowMs, secretsTarget, options)
      : null;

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
    fromCache: Boolean(indexed),
  };
}
