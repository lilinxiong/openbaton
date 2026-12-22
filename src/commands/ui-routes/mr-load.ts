import fs from "node:fs";
import type { Hono } from "hono";
import { MrAuthRequiredError, resolveHostAuth } from "../../lib/mr/auth.js";
import {
  expandMrLfs,
  getCachedMrSnapshot,
  invalidateMrSnapshotCache,
  loadMrSnapshot,
  MrRevisionMismatchError,
  type MrLoadFilesChunkInfo,
  type MrLoadMetaInfo,
  type MrLoadProgressInfo,
} from "../../lib/mr/export.js";
import { readMrFileContext } from "../../lib/mr/git/file-context.js";
import { requestMrRepositoryPreparation } from "../../lib/mr/git/repo-preparation.js";
import { computeFileFingerprint } from "../../lib/mr/fingerprint.js";
import {
  findLocalRepo,
  inspectLocalRepoAlignment,
  pullRebaseLocalBranch,
} from "../../lib/mr/git-diff.js";
import {
  getMrReviewMarkdownPath,
  syncMrReviewMarkdown,
  type MrReviewMarkdownMeta,
} from "../../lib/mr/markdown.js";
import { openMrStore } from "../../lib/mr/store.js";
import { redactProxyCredentials } from "../../lib/proxy.js";
import { HttpError, loadSavedConfigOptional } from "../ui-prefs.js";
import {
  authRequiredResponse,
  buildMrLoadResponsePayload,
  safeParseMrUrl,
  type CreateMrRouteHandlerOptions,
} from "./mr-shared.js";
import {
  createNdjsonStreamResponse,
  disallowOtherMethods,
  jsonResponse,
  readOptionalJsonBodyFromContext,
  requireNonEmptyString,
  type UiHonoEnv,
} from "./shared.js";

/** Registers `/api/mr/local-sync`, `/api/mr/load`, `/api/mr/read`, and `/api/mr/lfs` routes. */
export function registerMrLoadRoutes(
  app: Hono<UiHonoEnv>,
  options: CreateMrRouteHandlerOptions,
): void {
  const { cwd, env, activeAbortControllers, isClosing } = options;

  app.post("/api/mr/local-sync", async (c) => {
    if (isClosing?.()) {
      throw new HttpError(503, "Server is shutting down");
    }
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    const rawUrl = requireNonEmptyString(body.canonicalUrl ?? body.url, "canonicalUrl");
    if (body.action !== "pull_rebase") {
      throw new HttpError(400, 'action must be "pull_rebase"');
    }
    const parsed = safeParseMrUrl(rawUrl);
    const cached = getCachedMrSnapshot(parsed.canonicalUrl);
    const savedConfig = loadSavedConfigOptional(cwd, env);
    const sourceBranch =
      cached?.snapshot.head.ref?.trim() ||
      (typeof body.sourceBranch === "string" && body.sourceBranch.trim()
        ? body.sourceBranch.trim()
        : "");
    const remoteHeadSha =
      cached?.snapshot.head.sha?.trim() ||
      (typeof body.remoteHeadSha === "string" && body.remoteHeadSha.trim()
        ? body.remoteHeadSha.trim()
        : undefined);
    const repoDir =
      cached?.repoDir ??
      findLocalRepo(
        parsed.host,
        parsed.projectPath,
        savedConfig?.mr?.workspace_dirs ?? [],
        cwd,
        {
          env,
          sourceBranch: sourceBranch || undefined,
          headSha: remoteHeadSha,
        },
      );
    if (!repoDir) {
      throw new HttpError(400, `Local repository not found for MR "${parsed.canonicalUrl}"`);
    }
    if (!sourceBranch) {
      throw new HttpError(400, "MR source branch is unknown; reload the MR before syncing");
    }

    const alignment = inspectLocalRepoAlignment({
      repoDir,
      sourceBranch,
      remoteHeadSha,
      env,
    });
    if (alignment.state === "not_found") {
      throw new HttpError(400, `Local repository not found at "${repoDir}"`);
    }
    if (alignment.currentBranch !== sourceBranch) {
      throw new HttpError(
        400,
        `Local repository is on "${alignment.currentBranch ?? "detached HEAD"}", expected "${sourceBranch}"`,
      );
    }
    if (alignment.dirty) {
      return jsonResponse(c, 409, {
        ok: false,
        dirty: true,
        error:
          "Local repository has uncommitted changes; commit or stash them before running git pull --rebase",
      });
    }

    const auth =
      cached?.auth ??
      resolveHostAuth(parsed.host, parsed.platform, { env, skipCli: true });
    const pullResult = await pullRebaseLocalBranch({
      repoDir,
      sourceBranch,
      platform: parsed.platform,
      auth,
      env,
      timeoutMs: 60_000,
    });

    if (!pullResult.ok) {
      return jsonResponse(c, 409, {
        ok: false,
        conflicted: pullResult.conflicted !== false,
        error: pullResult.error ?? "git pull --rebase failed",
      });
    }

    invalidateMrSnapshotCache(parsed.canonicalUrl);
    const localRepoStatus = inspectLocalRepoAlignment({
      repoDir,
      sourceBranch,
      remoteHeadSha,
      env,
    });
    return jsonResponse(c, 200, {
      ok: true,
      localRepoStatus,
      ...(pullResult.output ? { output: pullResult.output } : {}),
    });
  });
  disallowOtherMethods(app, "/api/mr/local-sync");

  app.post("/api/mr/load", async (c) => {
    if (isClosing?.()) {
      throw new HttpError(503, "Server is shutting down");
    }
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    if (isClosing?.()) {
      throw new HttpError(503, "Server is shutting down");
    }
    const rawUrl = requireNonEmptyString(body.url, "url");
    if (body.refresh !== undefined && typeof body.refresh !== "boolean") {
      throw new HttpError(400, "refresh must be a boolean");
    }
    if (body.remoteFirst !== undefined && typeof body.remoteFirst !== "boolean") {
      throw new HttpError(400, "remoteFirst must be a boolean");
    }
    const expectedHeadSha = body.expectedHeadSha === undefined ? undefined : requireNonEmptyString(body.expectedHeadSha, "expectedHeadSha");
    const expectedBaseSha = body.expectedBaseSha === undefined ? undefined : requireNonEmptyString(body.expectedBaseSha, "expectedBaseSha");
    const parsed = safeParseMrUrl(rawUrl);
    const savedConfig = loadSavedConfigOptional(cwd, env);
    const acceptHeader = c.req.header("accept") ?? "";
    const wantsNdjson = acceptHeader.toLowerCase().includes("application/x-ndjson");
    const store = await openMrStore({ env });

    if (!wantsNdjson) {
      try {
        const result = await loadMrSnapshot(rawUrl, {
          refresh: body.refresh === true,
          remoteFirst: body.remoteFirst === true,
          expectedHeadSha,
          expectedBaseSha,
          workspaceDirs: savedConfig?.mr?.workspace_dirs ?? [],
          cwd,
          env,
          store,
          config: savedConfig ?? undefined,
          fetchImpl: options.fetchImpl,
          cliRunnerOverride: options.cliRunnerOverride,
          reviewFetchOverride: options.reviewFetchOverride,
        });
        const payload = {
          ...buildMrLoadResponsePayload(result, store, env, savedConfig),
          reviewProgress: store.getMrReviewProgress(
            result.snapshot.canonicalUrl,
            result.snapshot.head.sha,
          ),
        };
        return jsonResponse(c, 200, payload);
      } catch (error) {
        if (error instanceof MrAuthRequiredError) {
          return authRequiredResponse(c, error, parsed.canonicalUrl);
        }
        if (error instanceof MrRevisionMismatchError) throw new HttpError(409, error.message);
        const message = redactProxyCredentials(
          error instanceof Error ? error.message : String(error),
        );
        throw new HttpError(502, message);
      } finally {
        store.close();
      }
    }

    const pingIntervalMs = options.loadPingIntervalMs ?? options.reviewPingIntervalMs ?? 15_000;
    return createNdjsonStreamResponse(c, {
      activeAbortControllers,
      pingIntervalMs,
      run: async ({ write, signal }) => {
        const result = await loadMrSnapshot(rawUrl, {
          refresh: body.refresh === true,
          remoteFirst: body.remoteFirst === true,
          expectedHeadSha,
          expectedBaseSha,
          workspaceDirs: savedConfig?.mr?.workspace_dirs ?? [],
          cwd,
          env,
          store,
          config: savedConfig ?? undefined,
          fetchImpl: options.fetchImpl,
          cliRunnerOverride: options.cliRunnerOverride,
          reviewFetchOverride: options.reviewFetchOverride,
          signal,
          onTokenSpeed: (engineId, sample) => {
            write({ type: "token_speed", stage: "reconcile", engineId, ...sample });
          },
          onProgress: (info: MrLoadProgressInfo) => {
            write({ type: "progress", ...info });
          },
          onMeta: (meta: MrLoadMetaInfo) => {
            const readFiles = store.getReadFiles(meta.canonicalUrl);
            const comments = store.listMrComments(meta.canonicalUrl);
            const markdownMeta: MrReviewMarkdownMeta = {
              canonicalUrl: meta.canonicalUrl,
              platform: meta.platform,
              host: meta.host,
              projectPath: meta.projectPath,
              iid: meta.iid,
              title: meta.title,
              webUrl: meta.webUrl,
              baseSha: meta.base.sha,
              headSha: meta.head.sha,
            };
            const mdPath = getMrReviewMarkdownPath(markdownMeta, { env });
            const markdownPath =
              body.refresh === true
                ? mdPath
                : comments.length > 0
                  ? syncMrReviewMarkdown(markdownMeta, comments, { env })
                  : mdPath;
            write({
              type: "meta",
              meta,
              markdownPath,
              state: {
                readFiles,
                comments,
              },
            });
          },
          onFilesChunk: (chunk: MrLoadFilesChunkInfo) => {
            write({ type: "files_chunk", ...chunk });
          },
        });
        write({
          type: "done",
          data: {
            ...buildMrLoadResponsePayload(result, store, env, savedConfig),
            reviewProgress: store.getMrReviewProgress(
              result.snapshot.canonicalUrl,
              result.snapshot.head.sha,
            ),
          },
        });
      },
      onError: (error, write) => {
        if (error instanceof MrAuthRequiredError) {
          write({
            type: "auth_required",
            error: "AUTH_REQUIRED",
            host: error.host,
            platform: error.platform,
            loginUrl: error.loginUrl,
            canonicalUrl: error.canonicalUrl ?? parsed.canonicalUrl ?? "",
            message: redactProxyCredentials(error.message),
          });
          return;
        }
        const message = redactProxyCredentials(
          error instanceof Error ? error.message : String(error),
        );
        write({ type: "error", error: message,
          ...(error instanceof MrRevisionMismatchError ? { code: "MR_REVISION_MISMATCH" } : {}),
        });
      },
      onFinally: () => {
        store.close();
      },
    });
  });
  disallowOtherMethods(app, "/api/mr/load");

  app.post("/api/mr/prepare", async (c) => {
    if (isClosing?.()) throw new HttpError(503, "Server is shutting down");
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) throw new HttpError(400, "Invalid request body: expected JSON object");
    const parsed = safeParseMrUrl(requireNonEmptyString(body.canonicalUrl, "canonicalUrl"));
    const headSha = requireNonEmptyString(body.headSha, "headSha");
    const cached = getCachedMrSnapshot(parsed.canonicalUrl);
    if (!cached || cached.snapshot.head.sha !== headSha) {
      throw new HttpError(409, "MR snapshot has changed or expired; reload before preparing");
    }
    const config = loadSavedConfigOptional(cwd, env);
    const preparation = requestMrRepositoryPreparation(cached, config?.mr?.workspace_dirs ?? [], env);
    if (preparation.state === "preparing") cached.cachedAt = Date.now();
    return jsonResponse(c, 200, preparation);
  });
  disallowOtherMethods(app, "/api/mr/prepare");

  app.post("/api/mr/file-context", async (c) => {
    if (isClosing?.()) throw new HttpError(503, "Server is shutting down");
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) throw new HttpError(400, "Invalid request body: expected JSON object");
    const parsed = safeParseMrUrl(requireNonEmptyString(body.canonicalUrl, "canonicalUrl"));
    const baseSha = requireNonEmptyString(body.baseSha, "baseSha");
    const headSha = requireNonEmptyString(body.headSha, "headSha");
    // Git filenames may contain leading or trailing spaces. Keep exact identity.
    if (typeof body.path !== "string" || !body.path.length) {
      throw new HttpError(400, "path must be a non-empty string");
    }
    const cached = getCachedMrSnapshot(parsed.canonicalUrl);
    if (!cached || cached.snapshot.base.sha !== baseSha || cached.snapshot.head.sha !== headSha) {
      throw new HttpError(409, "MR snapshot has changed or expired; reload before expanding context");
    }
    if (!cached.snapshot.files.some((file) => file.path === body.path)) {
      throw new HttpError(404, "File is not part of this MR");
    }
    if (!cached.repoDir) throw new HttpError(409, "Local MR repository is unavailable");
    try {
      const context = await readMrFileContext(cached, body.path, env);
      return jsonResponse(c, 200, context);
    } catch {
      throw new HttpError(422, "Local file context is unavailable or unsupported");
    }
  });
  disallowOtherMethods(app, "/api/mr/file-context");

  app.post("/api/mr/read", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
    const filePath = requireNonEmptyString(body.path, "path");
    if (typeof body.read !== "boolean") {
      throw new HttpError(400, "read must be a boolean");
    }
    if (typeof body.fingerprint !== "string" || (body.read && !body.fingerprint.trim())) {
      throw new HttpError(400, "fingerprint must be a string");
    }
    const parsed = safeParseMrUrl(canonicalUrl);
    const store = await openMrStore({ env });
    try {
      store.setFileRead(parsed.canonicalUrl, filePath, body.fingerprint, body.read);
      const readFiles = store.getReadFiles(parsed.canonicalUrl);
      return jsonResponse(c, 200, { ok: true, readFiles });
    } finally {
      store.close();
    }
  });
  disallowOtherMethods(app, "/api/mr/read");

  app.post("/api/mr/lfs", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
    const baseSha = requireNonEmptyString(body.baseSha, "baseSha");
    const headSha = requireNonEmptyString(body.headSha, "headSha");
    const filePath = requireNonEmptyString(body.path, "path");
    const parsed = safeParseMrUrl(canonicalUrl);

    try {
      const cached = getCachedMrSnapshot(parsed.canonicalUrl);
      const pointerFile = cached?.snapshot.files.find((f) => f.path === filePath);
      const expanded = await expandMrLfs(parsed.canonicalUrl, baseSha, headSha, filePath, {
        env,
        fetchImpl: options.fetchImpl,
      });
      // Keep the stable pointer fingerprint so read flags & LFS review cache survive reload/refresh
      const fingerprint = computeFileFingerprint(parsed.canonicalUrl, pointerFile ?? expanded);
      return jsonResponse(c, 200, { file: expanded, fingerprint });
    } catch (error) {
      if (error instanceof MrAuthRequiredError) {
        return authRequiredResponse(c, error, parsed.canonicalUrl);
      }
      const message = redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      );
      if (message.includes("not cached or has expired") || message.includes("not found in MR")) {
        throw new HttpError(404, message);
      }
      if (message.includes("do not match")) {
        throw new HttpError(400, message);
      }
      throw new HttpError(502, message);
    }
  });
  disallowOtherMethods(app, "/api/mr/lfs");
}
