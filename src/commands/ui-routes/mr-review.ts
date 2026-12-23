import { createRiskBudget } from "../../lib/mr/reviewer/risk-budget.js";
import crypto from "node:crypto";
import type { Hono } from "hono";
import { CONFIG_SCHEMA_VERSION, defaultMrConfig, type Config } from "../../lib/config.js";
import { MrAuthRequiredError } from "../../lib/mr/auth.js";
import {
  expandMrLfs,
  fetchFileBlob,
  getCachedMrSnapshot,
} from "../../lib/mr/export.js";
import { computeFileFingerprint } from "../../lib/mr/fingerprint.js";
import { findLocalRepo } from "../../lib/mr/git-diff.js";
import { syncMrReviewMarkdown } from "../../lib/mr/markdown.js";
import {
  isFunnelEnabled,
  resolveTargetReviewEngines,
  reviewMr,
  reviewMrFile,
} from "../../lib/mr/reviewer.js";
import { readReviewActivity, reserveReview, type ReviewReservation } from "../../lib/mr/reviewer/activity.js";
import { openMrStore, resolveMrStoreDbPath, type MrStore } from "../../lib/mr/store.js";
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

/** Registers `/api/mr/review`, `/api/mr/review/cancel`, and `/api/mr/comments*` routes. */
export function registerMrReviewRoutes(
  app: Hono<UiHonoEnv>,
  options: CreateMrRouteHandlerOptions,
): void {
  const { cwd, env, activeAbortControllers, isClosing } = options;
  let roundRobinCounter = 0;
  const activeReviewControllers = new Map<
    string,
    { controller: AbortController; mrKey: string; retry?: (engineId: string) => boolean }
  >();

  app.get("/api/mr/activity", async (c) => {
    const parsed = safeParseMrUrl(requireNonEmptyString(c.req.query("url"), "url"));
    const headSha = requireNonEmptyString(c.req.query("headSha"), "headSha");
    const activity = await readReviewActivity(resolveMrStoreDbPath({ env }), parsed.canonicalUrl, headSha);
    return jsonResponse(c, 200, { activity });
  });
  disallowOtherMethods(app, "/api/mr/activity");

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
    if (
      body.sourceEngineId !== undefined &&
      body.sourceEngineId !== null &&
      typeof body.sourceEngineId !== "string"
    ) {
      throw new HttpError(400, "sourceEngineId must be a string");
    }
    const sourceEngineId =
      typeof body.sourceEngineId === "string" && body.sourceEngineId.trim()
        ? body.sourceEngineId.trim()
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
        sourceEngineId,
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

  app.post("/api/mr/review/retry", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    const reviewId = requireNonEmptyString(body?.reviewId, "reviewId");
    const engineId = requireNonEmptyString(body?.engineId, "engineId");
    const entry = activeReviewControllers.get(reviewId);
    if (!entry || entry.controller.signal.aborted || !entry.retry?.(engineId)) {
      throw new HttpError(409, "Engine is no longer eligible for retry in this review");
    }
    return jsonResponse(c, 200, { ok: true });
  });
  disallowOtherMethods(app, "/api/mr/review/retry");

  app.post("/api/mr/review", async (c) => {
    const startedAt = Date.now();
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

    if (body.riskReview !== undefined && typeof body.riskReview !== "boolean") {
      throw new HttpError(400, "riskReview must be a boolean");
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
    if (body.synthesisOnly !== undefined && typeof body.synthesisOnly !== "boolean") {
      throw new HttpError(400, "synthesisOnly must be a boolean");
    }
    const isSynthesisOnly = body.synthesisOnly === true;
    if (isSynthesisOnly && scope !== "mr") {
      throw new HttpError(400, "synthesisOnly is only supported when scope is mr");
    }
    if (body.skipTrivialMoves !== undefined && typeof body.skipTrivialMoves !== "boolean") {
      throw new HttpError(400, "skipTrivialMoves must be a boolean");
    }
    if (body.resume !== undefined && typeof body.resume !== "boolean") {
      throw new HttpError(400, "resume must be a boolean");
    }
    if (body.incremental !== undefined && typeof body.incremental !== "boolean") {
      throw new HttpError(400, "incremental must be a boolean");
    }
    const isIncremental = body.incremental === true;
    if (
      body.reviewId !== undefined &&
      body.reviewId !== null &&
      (typeof body.reviewId !== "string" || !body.reviewId.trim())
    ) {
      throw new HttpError(400, "reviewId must be a non-empty string");
    }
    const reviewId =
      typeof body.reviewId === "string" && body.reviewId.trim()
        ? body.reviewId.trim()
        : crypto.randomUUID();

    const rawEngineIds = body.engineIds ?? body.engines;
    const retryEngineId = body.retryEngineId === undefined
      ? undefined : requireNonEmptyString(body.retryEngineId, "retryEngineId");
    const retryPlanner = body.retryPlanner === true;
    if (body.retryPlanner !== undefined && typeof body.retryPlanner !== "boolean" ||
        retryPlanner && (scope !== "mr" || isSynthesisOnly || retryEngineId || body.force ||
          body.forceSynthesis || body.resume || rawEngineIds || body.files || body.paths || !body.headSha || !body.baseSha)) {
      throw new HttpError(400, "Planner retry requires a whole MR and a specific revision");
    }
    if (retryEngineId && (scope !== "mr" || isSynthesisOnly || isIncremental || body.force ||
        body.forceSynthesis || body.resume || rawEngineIds || body.files || !body.headSha)) {
      throw new HttpError(400, "Engine retry requires a whole MR and a specific HEAD");
    }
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

    let reservation: ReviewReservation | null = null;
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
        const mrConfig = effectiveConfig.mr ?? defaultMrConfig();
        if (!isSynthesisOnly) {
          const { targetEngines } = resolveTargetReviewEngines(
            effectiveConfig,
            { env },
            engineIds,
          );
          if (retryPlanner && (!mrConfig.funnel?.planner_enabled ||
              store.getFileIndex(parsed.canonicalUrl)?.baseSha !== baseSha)) {
            throw new HttpError(409, "Planner disabled or MR base changed");
          }
          if (retryEngineId || retryPlanner) {
            if (retryEngineId && (mrConfig.mode !== "cross_review" ||
                !targetEngines.some(e => e.id === retryEngineId && e.available))) {
              throw new HttpError(409, "Selected cross-review engine is unavailable");
            }
            if (!mrFiles.length || !headSha || store.getFileIndex(parsed.canonicalUrl)?.headSha !== headSha ||
                [...activeReviewControllers.values()].some(entry => entry.mrKey === parsed.canonicalUrl)) {
              throw new HttpError(409, "MR revision changed or review is still running");
            }
          }
          if (targetEngines.length === 0 && !isFunnelEnabled(mrConfig.funnel)) {
            throw new HttpError(400, "No review engines enabled");
          }
        } else if (!mrConfig.synthesizer_enabled) {
          throw new HttpError(400, "Synthesis is disabled in MR config");
        }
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
      reservation = await reserveReview(store, parsed.canonicalUrl, headSha, scope === "file" ? 1 : mrFiles.length, scope);
      if (!reservation) throw new HttpError(409, "A review is already running for this MR");
      if (scope === "file" && targetFile) {
        const effectiveIsLfs = Boolean(
          targetFile.isLfsPointer || targetFile.lfs === "expanded" || body.isLfs === true,
        );
        const fingerprint = effectiveIsLfs
          ? pointerFingerprint
          : computeFileFingerprint(parsed.canonicalUrl, targetFile);

        const key = { canonicalUrl: parsed.canonicalUrl, path: targetFile.path, fingerprint, isLfs: effectiveIsLfs };
        if (body.force === true) store.deleteEngineReviews(key);
        if (body.force === true || body.forceSynthesis === true) store.deleteSyntheses(key);
      }
    } catch (error) {
      reservation?.release();
      store.close();
      throw error;
    }

    const roundRobinOffset = roundRobinCounter;
    roundRobinCounter = (roundRobinCounter + 1) % Number.MAX_SAFE_INTEGER;
    const pingIntervalMs = options.reviewPingIntervalMs ?? 15_000;
    const reviewController = new AbortController();
    activeReviewControllers.set(reviewId, {
      controller: reviewController,
      mrKey: parsed.canonicalUrl,
    });

    const reqSignal = c.req.raw.signal;
    const incoming = c.env?.incoming;
    const outgoing = c.env?.outgoing;
    const socket = outgoing?.socket ?? incoming?.socket;

    return createNdjsonStreamResponse(c, {
      activeAbortControllers,
      pingIntervalMs,
      run: async ({ write, signal: streamSignal }) => {
        let clientDisconnected = false;
        const abortOnDisconnect = (reason?: unknown) => {
          clientDisconnected = true;
          if (!reviewController.signal.aborted) {
            reviewController.abort(
              reason instanceof Error
                ? reason
                : new Error(typeof reason === "string" && reason ? reason : "Client disconnected"),
            );
          }
        };
        const onStreamAbort = () => {
          clientDisconnected = true;
          if (!reviewController.signal.aborted) {
            reviewController.abort(streamSignal.reason);
          }
        };
        const onReqSignalAbort = () => {
          abortOnDisconnect(reqSignal.reason ?? "Client disconnected");
        };
        const onOutgoingClose = () => {
          if (!outgoing?.writableFinished) {
            abortOnDisconnect("Client disconnected");
          }
        };
        const onIncomingAborted = () => {
          abortOnDisconnect("Client disconnected");
        };
        const onSocketClose = () => {
          if (!outgoing?.writableFinished) {
            abortOnDisconnect("Client disconnected");
          }
        };

        streamSignal.addEventListener("abort", onStreamAbort, { once: true });
        reqSignal.addEventListener("abort", onReqSignalAbort, { once: true });
        outgoing?.on("close", onOutgoingClose);
        incoming?.on("aborted", onIncomingAborted);
        socket?.on("close", onSocketClose);
        socket?.on("end", onSocketClose);
        socket?.on("error", onSocketClose);

        if (
          streamSignal.aborted ||
          reqSignal.aborted ||
          outgoing?.destroyed ||
          socket?.destroyed
        ) {
          abortOnDisconnect(
            streamSignal.aborted ? streamSignal.reason : reqSignal.reason ?? "Client disconnected",
          );
        }
        try {
          const fetchRemoteBlob = async (sha: string, sidePath: string) =>
            await fetchFileBlob(snapshotMeta, sha, sidePath, {
              repoDir,
              auth: cached?.auth,
              env,
              fetchImpl: options.fetchImpl,
            });

          if (scope === "mr") {
            await reviewMr({
              ...(body.riskReview === true ? { riskReview: true, riskBudget: createRiskBudget(mrFiles, startedAt) } : {}),
              canonicalUrl: parsed.canonicalUrl,
              baseSha,
              headSha,
              title: mrTitle,
              files: mrFiles,
              targetPaths,
              priorityPath,
              skipTrivialMoves: body.skipTrivialMoves !== false,
              resume: !isIncremental && body.resume === true,
              incremental: isIncremental,
              retryEngineId, retryPlanner,
              registerEngineRetry: (retry) => {
                const entry = activeReviewControllers.get(reviewId);
                if (entry?.controller === reviewController) entry.retry = retry ?? undefined;
              },
              config: effectiveConfig,
              secrets: { env },
              store,
              repoDir: repoDir ?? undefined,
              auth: cached?.auth,
              sourceBranch: cached?.snapshot.head.ref,
              targetBranch: cached?.snapshot.base.ref,
              fetchRemoteBlob,
              engineIds,
              forceRefresh: !isIncremental && !isSynthesisOnly && body.force === true,
              forceSynthesis: body.forceSynthesis === true,
              synthesisOnly: isSynthesisOnly,
              roundRobinOffset,
              signal: reviewController.signal,
              cliRunnerOverride: options.cliRunnerOverride,
              fetchOverride: options.reviewFetchOverride,
              env,
              onEvent: (event) => {
                write(event);
              },
            }, reservation);
          } else {
            const fileForReview = targetFile!;
            const effectiveIsLfs = Boolean(
              fileForReview.isLfsPointer || fileForReview.lfs === "expanded" || body.isLfs === true,
            );
            const fingerprint = effectiveIsLfs
              ? pointerFingerprint
              : computeFileFingerprint(parsed.canonicalUrl, fileForReview);
            try {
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
                forceSynthesis: body.forceSynthesis === true,
                roundRobinOffset,
                signal: reviewController.signal,
                cliRunnerOverride: options.cliRunnerOverride,
                fetchOverride: options.reviewFetchOverride,
                env,
                onEvent: (event) => {
                  reservation.update(event);
                  write(event);
                },
              });
            } catch (error) {
              if (
                error instanceof Error &&
                error.name === "AbortError" &&
                reviewController.signal.aborted &&
                !streamSignal.aborted &&
                !clientDisconnected
              ) {
                write({
                  type: "cancelled",
                  reviewedCount: 0,
                  totalFiles: 1,
                  remainingCount: 1,
                  progress: null,
                });
              }
              throw error;
            }
          }
        } finally {
          streamSignal.removeEventListener("abort", onStreamAbort);
          reqSignal.removeEventListener("abort", onReqSignalAbort);
          outgoing?.off("close", onOutgoingClose);
          incoming?.off("aborted", onIncomingAborted);
          socket?.off("close", onSocketClose);
          socket?.off("end", onSocketClose);
          socket?.off("error", onSocketClose);
        }
      },
      onFinally: () => {
        reservation.release();
        activeReviewControllers.delete(reviewId);
        store.close();
      },
    });
  });
  disallowOtherMethods(app, "/api/mr/review");

  app.post("/api/mr/review/cancel", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    if (body?.reviewId !== undefined && body.reviewId !== null && typeof body.reviewId !== "string") {
      throw new HttpError(400, "reviewId must be a string");
    }
    if (body?.url !== undefined && body.url !== null && typeof body.url !== "string") {
      throw new HttpError(400, "url must be a string");
    }
    if (
      body?.canonicalUrl !== undefined &&
      body.canonicalUrl !== null &&
      typeof body.canonicalUrl !== "string"
    ) {
      throw new HttpError(400, "canonicalUrl must be a string");
    }
    const reviewId =
      typeof body?.reviewId === "string" && body.reviewId.trim() ? body.reviewId.trim() : undefined;
    const rawUrl =
      typeof body?.url === "string" && body.url.trim()
        ? body.url.trim()
        : typeof body?.canonicalUrl === "string" && body.canonicalUrl.trim()
          ? body.canonicalUrl.trim()
          : undefined;
    const targetMrKey = rawUrl ? safeParseMrUrl(rawUrl).canonicalUrl : undefined;

    let cancelled = false;
    if (reviewId) {
      const entry = activeReviewControllers.get(reviewId);
      if (entry && (!targetMrKey || entry.mrKey === targetMrKey)) {
        if (!entry.controller.signal.aborted) {
          entry.controller.abort(new Error("Review cancelled by user"));
        }
        cancelled = true;
      }
    } else if (targetMrKey) {
      for (const entry of activeReviewControllers.values()) {
        if (entry.mrKey === targetMrKey) {
          if (!entry.controller.signal.aborted) {
            entry.controller.abort(new Error("Review cancelled by user"));
          }
          cancelled = true;
        }
      }
    }
    return jsonResponse(c, 200, { ok: true, cancelled });
  });
  disallowOtherMethods(app, "/api/mr/review/cancel");
}
