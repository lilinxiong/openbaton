import type { Hono } from "hono";
import { CONFIG_SCHEMA_VERSION, type Config } from "../../lib/config.js";
import { MrAuthRequiredError } from "../../lib/mr/auth.js";
import {
  expandMrLfs,
  fetchFileBlob,
  getCachedMrSnapshot,
} from "../../lib/mr/export.js";
import { computeFileFingerprint } from "../../lib/mr/fingerprint.js";
import { findLocalRepo } from "../../lib/mr/git-diff.js";
import { syncMrReviewMarkdown } from "../../lib/mr/markdown.js";
import { reviewMr, reviewMrFile } from "../../lib/mr/reviewer.js";
import { openMrStore, type MrStore } from "../../lib/mr/store.js";
import type { MrFileDiff } from "../../lib/mr/types.js";
import { redactProxyCredentials } from "../../lib/proxy.js";
import { HttpError, loadSavedConfigOptional } from "../ui-prefs.js";
import {
  authRequiredResponse,
  parseFallbackFile,
  resolveMarkdownMeta,
  safeParseMrUrl,
  type CreateMrRouteHandlerOptions,
} from "./mr-shared.js";
import {
  assertMethod,
  createNdjsonStreamResponse,
  disallowOtherMethods,
  jsonResponse,
  optionalCommentRisk,
  optionalCommentSide,
  optionalPositiveInt,
  readOptionalJsonBodyFromContext,
  requireNonEmptyString,
  type UiHonoEnv,
} from "./shared.js";

/** Registers `/api/mr/review` and `/api/mr/comments*` routes. */
export function registerMrReviewRoutes(
  app: Hono<UiHonoEnv>,
  options: CreateMrRouteHandlerOptions,
): void {
  const { cwd, env, activeAbortControllers, isClosing } = options;
  let roundRobinCounter = 0;

  app.post("/api/mr/comments", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
    const filePath = requireNonEmptyString(body.path, "path");
    const commentBody = requireNonEmptyString(body.body, "body");
    const id =
      body.id !== undefined && body.id !== null && body.id !== ""
        ? requireNonEmptyString(body.id, "id")
        : undefined;
    const hunkIndex = optionalPositiveInt(body.hunkIndex, "hunkIndex");
    const side = optionalCommentSide(body.side);
    const oldLine = optionalPositiveInt(body.oldLine, "oldLine");
    const newLine = optionalPositiveInt(body.newLine, "newLine");
    if (body.codeSnippet !== undefined && body.codeSnippet !== null && typeof body.codeSnippet !== "string") {
      throw new HttpError(400, "codeSnippet must be a string");
    }
    const codeSnippet =
      typeof body.codeSnippet === "string" && body.codeSnippet.length > 0
        ? body.codeSnippet
        : undefined;
    const sourceEngine =
      typeof body.sourceEngine === "string" && body.sourceEngine.trim()
        ? body.sourceEngine.trim()
        : undefined;
    const sourceModel =
      typeof body.sourceModel === "string" && body.sourceModel.trim()
        ? body.sourceModel.trim()
        : undefined;
    const risk = optionalCommentRisk(body.risk);
    const headSha =
      typeof body.headSha === "string" && body.headSha.trim()
        ? body.headSha.trim()
        : undefined;
    const fileFingerprint =
      typeof body.fileFingerprint === "string" && body.fileFingerprint.trim()
        ? body.fileFingerprint.trim()
        : undefined;
    const parsed = safeParseMrUrl(canonicalUrl);
    const store = await openMrStore({ env });
    try {
      const comment = store.upsertMrComment({
        id,
        canonicalUrl: parsed.canonicalUrl,
        path: filePath,
        hunkIndex,
        side,
        oldLine,
        newLine,
        codeSnippet,
        body: commentBody,
        sourceEngine,
        sourceModel,
        risk,
        headSha,
        fileFingerprint,
      });
      const comments = store.listMrComments(parsed.canonicalUrl);
      const markdownPath = syncMrReviewMarkdown(
        resolveMarkdownMeta(parsed, store),
        comments,
        { env },
      );
      return jsonResponse(c, 200, { ok: true, comment, comments, markdownPath });
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    } finally {
      store.close();
    }
  });
  disallowOtherMethods(app, "/api/mr/comments");

  app.post("/api/mr/comments/export", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    const canonicalUrl = requireNonEmptyString(body.canonicalUrl, "canonicalUrl");
    const parsed = safeParseMrUrl(canonicalUrl);
    const store = await openMrStore({ env });
    try {
      const comments = store.listMrComments(parsed.canonicalUrl);
      const markdownPath = syncMrReviewMarkdown(
        resolveMarkdownMeta(parsed, store),
        comments,
        { env },
      );
      return jsonResponse(c, 200, {
        ok: true,
        markdownPath,
        commentCount: comments.length,
      });
    } finally {
      store.close();
    }
  });
  disallowOtherMethods(app, "/api/mr/comments/export");

  app.all("/api/mr/comments/*", async (c) => {
    const rawId = c.req.path.slice("/api/mr/comments/".length);
    if (!rawId || rawId.includes("/")) {
      throw new HttpError(404, "Not found");
    }
    assertMethod(c.req.method, "DELETE");
    let commentId: string;
    try {
      commentId = decodeURIComponent(rawId).trim();
    } catch {
      throw new HttpError(400, "Invalid comment id encoding");
    }
    if (!commentId || commentId.includes("/")) {
      throw new HttpError(400, "Invalid comment id");
    }
    const queryCanonicalUrl = c.req.query("canonicalUrl") ?? null;
    const body = queryCanonicalUrl ? null : await readOptionalJsonBodyFromContext(c);
    const canonicalUrl = requireNonEmptyString(
      queryCanonicalUrl ?? body?.canonicalUrl,
      "canonicalUrl",
    );
    const parsed = safeParseMrUrl(canonicalUrl);
    const store = await openMrStore({ env });
    try {
      store.deleteMrComment(commentId, parsed.canonicalUrl);
      const comments = store.listMrComments(parsed.canonicalUrl);
      const markdownPath = syncMrReviewMarkdown(
        resolveMarkdownMeta(parsed, store),
        comments,
        { env },
      );
      return jsonResponse(c, 200, { ok: true, comments, markdownPath });
    } finally {
      store.close();
    }
  });

  app.post("/api/mr/review", async (c) => {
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

    const rawUrl = requireNonEmptyString(body.canonicalUrl ?? body.url, "url");
    const hasPath = typeof body.path === "string" && body.path.trim().length > 0;
    let scope: "mr" | "file";
    if (body.scope !== undefined && body.scope !== null && body.scope !== "") {
      if (body.scope !== "mr" && body.scope !== "file") {
        throw new HttpError(400, "scope must be mr or file");
      }
      scope = body.scope;
    } else {
      scope = hasPath ? "file" : "mr";
    }

    if (body.isLfs !== undefined && typeof body.isLfs !== "boolean") {
      throw new HttpError(400, "isLfs must be a boolean");
    }
    if (body.force !== undefined && typeof body.force !== "boolean") {
      throw new HttpError(400, "force must be a boolean");
    }
    if (body.forceSynthesis !== undefined && typeof body.forceSynthesis !== "boolean") {
      throw new HttpError(400, "forceSynthesis must be a boolean");
    }
    if (body.skipTrivialMoves !== undefined && typeof body.skipTrivialMoves !== "boolean") {
      throw new HttpError(400, "skipTrivialMoves must be a boolean");
    }

    const rawEngineIds = body.engineIds ?? body.engines;
    let engineIds: string[] | undefined;
    if (rawEngineIds !== undefined) {
      if (
        !Array.isArray(rawEngineIds) ||
        rawEngineIds.some((id) => typeof id !== "string" || !id.trim())
      ) {
        throw new HttpError(400, "engines must be an array of non-empty strings");
      }
      engineIds = rawEngineIds.map((id) => id.trim());
    }

    let targetPaths: string[] | undefined;
    if (body.paths !== undefined) {
      if (
        !Array.isArray(body.paths) ||
        body.paths.some((p) => typeof p !== "string" || !p.trim())
      ) {
        throw new HttpError(400, "paths must be an array of non-empty strings");
      }
      targetPaths = body.paths.map((p) => p.trim());
    }

    const priorityPath =
      typeof body.priorityPath === "string" && body.priorityPath.trim()
        ? body.priorityPath.trim()
        : undefined;

    const parsed = safeParseMrUrl(rawUrl);
    const savedConfig = loadSavedConfigOptional(cwd, env);
    const effectiveConfig: Config = savedConfig ?? {
      schema_version: CONFIG_SCHEMA_VERSION,
      cli: {},
    };
    const cached = getCachedMrSnapshot(parsed.canonicalUrl);
    const store: MrStore = await openMrStore({ env });

    let targetFile: MrFileDiff | undefined;
    let mrFiles: MrFileDiff[] = [];
    let mrTitle = "";
    let baseSha =
      typeof body.baseSha === "string" && body.baseSha.trim() ? body.baseSha.trim() : "";
    let headSha =
      typeof body.headSha === "string" && body.headSha.trim() ? body.headSha.trim() : "";
    let pointerFingerprint = "";
    let repoDir: string | null = null;
    let snapshotMeta = {
      canonicalUrl: parsed.canonicalUrl,
      platform: parsed.platform,
      host: parsed.host,
      projectPath: parsed.projectPath,
    };

    try {
      if (scope === "mr") {
        const shaMatchesCache =
          cached &&
          (!baseSha || cached.snapshot.base.sha === baseSha) &&
          (!headSha || cached.snapshot.head.sha === headSha);
        if (shaMatchesCache && cached) {
          mrFiles = cached.snapshot.files;
          mrTitle = cached.snapshot.title;
          baseSha = cached.snapshot.base.sha;
          headSha = cached.snapshot.head.sha;
          repoDir = cached.repoDir;
          snapshotMeta = {
            canonicalUrl: cached.snapshot.canonicalUrl,
            platform: cached.snapshot.platform,
            host: cached.snapshot.host,
            projectPath: cached.snapshot.projectPath,
          };
        } else {
          const index = store.getFileIndex(parsed.canonicalUrl);
          const history = store.getHistory(parsed.canonicalUrl);
          const shaMatchesIndex =
            index &&
            (!baseSha || index.baseSha === baseSha) &&
            (!headSha || index.headSha === headSha);
          if (shaMatchesIndex && index) {
            mrFiles = index.files;
            baseSha = index.baseSha;
            headSha = index.headSha;
            mrTitle = history?.title ?? "";
            if (history) {
              snapshotMeta = {
                canonicalUrl: history.canonicalUrl,
                platform: history.platform,
                host: history.host,
                projectPath: history.projectPath,
              };
            }
          } else if (Array.isArray(body.files) && baseSha && headSha) {
            mrFiles = body.files
              .map((f) => parseFallbackFile(f))
              .filter((f): f is MrFileDiff => Boolean(f));
          }
        }

        if (mrFiles.length === 0 && !cached && !store.getFileIndex(parsed.canonicalUrl)) {
          throw new HttpError(404, `MR "${parsed.canonicalUrl}" has not been loaded yet`);
        }
        if (!baseSha) baseSha = cached?.snapshot.base.sha ?? "";
        if (!headSha) headSha = cached?.snapshot.head.sha ?? "";
      } else {
        const filePath = requireNonEmptyString(body.path, "path");
        if (!baseSha) baseSha = requireNonEmptyString(body.baseSha, "baseSha");
        if (!headSha) headSha = requireNonEmptyString(body.headSha, "headSha");

        if (cached && cached.snapshot.base.sha === baseSha && cached.snapshot.head.sha === headSha) {
          targetFile = cached.snapshot.files.find((f) => f.path === filePath);
          repoDir = cached.repoDir;
          snapshotMeta = {
            canonicalUrl: cached.snapshot.canonicalUrl,
            platform: cached.snapshot.platform,
            host: cached.snapshot.host,
            projectPath: cached.snapshot.projectPath,
          };
        }

        if (!targetFile) {
          const index = store.getFileIndex(parsed.canonicalUrl);
          if (index && index.baseSha === baseSha && index.headSha === headSha) {
            targetFile = index.files.find((f) => f.path === filePath);
          }
          const history = store.getHistory(parsed.canonicalUrl);
          if (history) {
            snapshotMeta = {
              canonicalUrl: history.canonicalUrl,
              platform: history.platform,
              host: history.host,
              projectPath: history.projectPath,
            };
          }
        }

        if (!targetFile) {
          const fallback = parseFallbackFile(body.file);
          if (fallback && fallback.path === filePath) {
            targetFile = fallback;
          }
        }

        if (!targetFile) {
          throw new HttpError(404, `File "${filePath}" not found in MR "${parsed.canonicalUrl}"`);
        }

        pointerFingerprint = computeFileFingerprint(parsed.canonicalUrl, targetFile);

        if (body.isLfs === true && targetFile.lfs !== "expanded") {
          const fallback = parseFallbackFile(body.file);
          if (fallback && fallback.path === filePath && fallback.lfs === "expanded") {
            targetFile = fallback;
          } else if (cached) {
            try {
              targetFile = await expandMrLfs(parsed.canonicalUrl, baseSha, headSha, filePath, {
                snapshot: cached.snapshot,
                repoDir: cached.repoDir,
                auth: cached.auth,
                env,
                fetchImpl: options.fetchImpl,
              });
            } catch (error) {
              if (error instanceof MrAuthRequiredError) {
                store.close();
                return authRequiredResponse(c, error, parsed.canonicalUrl);
              }
              throw new HttpError(
                502,
                redactProxyCredentials(error instanceof Error ? error.message : String(error)),
              );
            }
          }
        }
      }

      if (!repoDir) {
        const sourceBranchHint =
          cached?.snapshot.head.ref?.trim() ||
          (typeof body.sourceBranch === "string" && body.sourceBranch.trim()
            ? body.sourceBranch.trim()
            : undefined);
        repoDir = findLocalRepo(
          snapshotMeta.host,
          snapshotMeta.projectPath,
          effectiveConfig.mr?.workspace_dirs ?? [],
          cwd,
          {
            env,
            sourceBranch: sourceBranchHint,
            headSha: headSha || undefined,
          },
        );
      }
    } catch (error) {
      store.close();
      throw error;
    }

    if (scope === "file" && targetFile) {
      const effectiveIsLfs = Boolean(
        targetFile.isLfsPointer || targetFile.lfs === "expanded" || body.isLfs === true,
      );
      const fingerprint = effectiveIsLfs
        ? pointerFingerprint
        : computeFileFingerprint(parsed.canonicalUrl, targetFile);

      if (body.forceSynthesis === true && body.force !== true) {
        store.deleteSyntheses({
          canonicalUrl: parsed.canonicalUrl,
          path: targetFile.path,
          fingerprint,
          isLfs: effectiveIsLfs,
        });
      }
    }

    const roundRobinOffset = roundRobinCounter;
    roundRobinCounter = (roundRobinCounter + 1) % Number.MAX_SAFE_INTEGER;
    const pingIntervalMs = options.reviewPingIntervalMs ?? 15_000;

    return createNdjsonStreamResponse(c, {
      activeAbortControllers,
      pingIntervalMs,
      run: async ({ write, signal }) => {
        const fetchRemoteBlob = async (sha: string, sidePath: string) =>
          await fetchFileBlob(snapshotMeta, sha, sidePath, {
            repoDir,
            auth: cached?.auth,
            env,
            fetchImpl: options.fetchImpl,
          });

        if (scope === "mr") {
          await reviewMr({
            canonicalUrl: parsed.canonicalUrl,
            baseSha,
            headSha,
            title: mrTitle,
            files: mrFiles,
            targetPaths,
            priorityPath,
            skipTrivialMoves: body.skipTrivialMoves !== false,
            config: effectiveConfig,
            secrets: { env },
            store,
            repoDir: repoDir ?? undefined,
            auth: cached?.auth,
            sourceBranch: cached?.snapshot.head.ref,
            targetBranch: cached?.snapshot.base.ref,
            fetchRemoteBlob,
            engineIds,
            forceRefresh: body.force === true,
            forceSynthesis: body.forceSynthesis === true,
            roundRobinOffset,
            signal,
            cliRunnerOverride: options.cliRunnerOverride,
            fetchOverride: options.reviewFetchOverride,
            env,
            onEvent: (event) => {
              write(event);
            },
          });
        } else {
          const fileForReview = targetFile!;
          const effectiveIsLfs = Boolean(
            fileForReview.isLfsPointer || fileForReview.lfs === "expanded" || body.isLfs === true,
          );
          const fingerprint = effectiveIsLfs
            ? pointerFingerprint
            : computeFileFingerprint(parsed.canonicalUrl, fileForReview);
          await reviewMrFile({
            canonicalUrl: parsed.canonicalUrl,
            baseSha,
            headSha,
            file: fileForReview,
            fingerprint,
            config: effectiveConfig,
            secrets: { env },
            store,
            repoDir: repoDir ?? undefined,
            auth: cached?.auth,
            sourceBranch: cached?.snapshot.head.ref,
            targetBranch: cached?.snapshot.base.ref,
            fetchRemoteBlob,
            engineIds,
            forceRefresh: body.force === true,
            roundRobinOffset,
            signal,
            cliRunnerOverride: options.cliRunnerOverride,
            fetchOverride: options.reviewFetchOverride,
            env,
            onEvent: (event) => {
              write(event);
            },
          });
        }
      },
      onFinally: () => {
        store.close();
      },
    });
  });
  disallowOtherMethods(app, "/api/mr/review");
}
