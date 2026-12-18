import fs from "node:fs";
import { isRecord } from "../../types.js";
import { createLineBuffer, defaultCliRunner } from "../mr/engines.js";
import type { ReviewStreamEvent } from "../mr/reviewer.js";
import type { EngineReviewResult, ReviewHunkItem } from "../mr/types.js";
import { redactProxyCredentials } from "../proxy.js";
import { assertCodeRabbitHostAllowed } from "./coderabbit/lifecycle.js";
import { parseCodeRabbitNdjsonFinding } from "./coderabbit/parser.js";
import {
  buildCodeRabbitReviewEnv,
  makeAbortError,
  nullableString,
  resolveCodeRabbitBinary,
} from "./coderabbit/runner.js";
import {
  DEFAULT_REVIEW_TIMEOUT_MS,
  type RunCodeRabbitMrReviewOptions,
} from "./coderabbit/types.js";
import {
  isSafeGitShaOrRef,
  prepareCodeRabbitReviewWorkspace,
  type PreparedCodeRabbitWorkspace,
} from "./coderabbit/worktree.js";

export type {
  CodeRabbitAuthStatus,
  CodeRabbitInstallSource,
  CodeRabbitPluginStatus,
  PluginJobAction,
  PluginJobState,
  PluginSubprocessRequest,
  PluginSubprocessResult,
  PluginSubprocessRunner,
  RunCodeRabbitMrReviewOptions,
  RunCodeRabbitPluginActionOptions,
  RunCodeRabbitPluginActionResult,
} from "./coderabbit/types.js";

export {
  defaultPluginSubprocessRunner,
  detectCodeRabbitInstallSource,
  resolveCodeRabbitBinary,
} from "./coderabbit/runner.js";

export {
  assertCodeRabbitHostAllowed,
  getCodeRabbitStatus,
  runCodeRabbitPluginAction,
} from "./coderabbit/lifecycle.js";

/**
 * Run a whole-MR CodeRabbit Review inside `repoDir` directly when clean-aligned with no
 * excluded paths, or inside an isolated ephemeral bare repo + sparse-checkout detached worktree.
 * Enforces the host-whitelist hard-gate before touching disk or spawning CodeRabbit.
 */
export async function runCodeRabbitMrReview(
  options: RunCodeRabbitMrReviewOptions,
): Promise<EngineReviewResult[]> {
  assertCodeRabbitHostAllowed({
    config: options.config,
    canonicalUrl: options.canonicalUrl,
    repoDir: options.repoDir,
  });

  if (options.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const env = options.env ?? process.env;
  const baseSha = options.baseSha.trim();
  const headSha = options.headSha.trim();
  if (!isSafeGitShaOrRef(baseSha) || !isSafeGitShaOrRef(headSha)) {
    throw new Error("Invalid baseSha or headSha for CodeRabbit review");
  }

  if (!options.repoDir || !fs.existsSync(options.repoDir)) {
    throw new Error(
      "CodeRabbit Review requires a local git repository checkout (configure MR workspace_dirs)",
    );
  }

  const command =
    resolveCodeRabbitBinary(env) ?? (options.cliRunnerOverride ? "coderabbit" : null);
  if (!command) {
    throw new Error("CodeRabbit CLI is not installed");
  }

  const emitEvent = async (event: ReviewStreamEvent) => {
    if (options.onEvent) {
      await options.onEvent(event);
    }
  };

  if (options.files.length === 0) {
    return [];
  }

  let workspace: PreparedCodeRabbitWorkspace | null = null;

  try {
    workspace = prepareCodeRabbitReviewWorkspace({
      repoDir: options.repoDir,
      canonicalUrl: options.canonicalUrl,
      baseSha,
      headSha,
      changedPaths: options.changedPaths,
      excludedPaths: options.excludedPaths,
      auth: options.auth,
      sourceBranch: options.sourceBranch,
      targetBranch: options.targetBranch,
      env,
    });
    const { safeBase, reviewCwd } = workspace;

    const reviewStartMs = Date.now();
    const model = "coderabbit-cli";
    const filePaths = options.files.map((f) => f.path);

    await emitEvent({
      type: "engine_start",
      engineId: "coderabbit",
      engineName: "CodeRabbit Review",
      model,
      totalFiles: options.files.length,
    });

    const findingsByPath = new Map<string, ReviewHunkItem[]>();
    for (const file of options.files) {
      findingsByPath.set(file.path, []);
    }

    let sawComplete = false;
    let finalized = false;
    let fatalError: string | null = null;
    const finalizedResults: EngineReviewResult[] = [];
    const pendingEvents: Promise<void>[] = [];

    const finalizeAllFiles = async () => {
      if (finalized) return;
      finalized = true;
      const durationMs = Date.now() - reviewStartMs;
      const updatedAt = Date.now();
      for (const file of options.files) {
        const items = findingsByPath.get(file.path) ?? [];
        const result: EngineReviewResult = {
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          engineKind: "plugin",
          model,
          items: [...items],
          context: { mode: "coderabbit-cli", complete: true },
          durationMs,
          updatedAt,
        };
        const fpMeta = options.fingerprintsByPath?.get(file.path);
        if (options.store && fpMeta) {
          options.store.saveEngineReview({
            canonicalUrl: options.canonicalUrl,
            path: file.path,
            fingerprint: fpMeta.fingerprint,
            isLfs: fpMeta.isLfs,
            result,
          });
        }
        finalizedResults.push(result);
        await emitEvent({
          type: "engine_file_done",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          path: file.path,
          result,
        });
      }
    };

    const handleNdjsonLine = async (rawLine: string) => {
      const trimmed = rawLine.replace(/\r$/, "").trim();
      if (!trimmed) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        return;
      }
      if (!isRecord(parsed)) return;

      const eventType = typeof parsed.type === "string" ? parsed.type.trim() : "";
      if (!eventType) return;

      if (eventType === "review_context" || eventType === "status" || eventType === "progress") {
        const msg =
          nullableString(parsed.message ?? parsed.status ?? parsed.stage ?? parsed.phase) ??
          `CodeRabbit: ${eventType}`;
        const eventPaths = Array.isArray(parsed.files)
          ? parsed.files.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          : Array.isArray(parsed.paths)
            ? parsed.paths.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
            : filePaths;
        await emitEvent({
          type: "engine_progress",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          clusterIndex: 1,
          totalClusters: 1,
          paths: eventPaths.length > 0 ? eventPaths : filePaths,
          message: redactProxyCredentials(msg),
        });
        return;
      }

      if (eventType === "finding" || eventType === "unverified_finding") {
        const mapped = parseCodeRabbitNdjsonFinding(parsed, eventType, options.files);
        if (!mapped) return;
        const list = findingsByPath.get(mapped.file.path);
        if (list) {
          list.push(mapped.item);
        } else {
          findingsByPath.set(mapped.file.path, [mapped.item]);
        }
        await emitEvent({
          type: "engine_finding",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          model,
          path: mapped.file.path,
          finding: mapped.item,
        });
        return;
      }

      if (eventType === "error" || eventType === "action_required") {
        const errMsg = redactProxyCredentials(
          nullableString(parsed.message ?? parsed.error ?? parsed.reason ?? parsed.action) ??
            `CodeRabbit returned ${eventType}`,
        );
        if (!fatalError) {
          fatalError = errMsg;
          await emitEvent({
            type: "engine_error",
            engineId: "coderabbit",
            engineName: "CodeRabbit Review",
            error: errMsg,
          });
        }
        return;
      }

      if (eventType === "complete") {
        sawComplete = true;
        if (!fatalError) {
          await finalizeAllFiles();
        }
      }
    };

    let sawStreamChunks = false;
    const lineBuf = createLineBuffer((line) => {
      pendingEvents.push(handleNdjsonLine(line));
    });

    const childEnv = buildCodeRabbitReviewEnv(options.config, env);
    const runCli = options.cliRunnerOverride ?? defaultCliRunner;
    const timeoutMs =
      options.timeoutMs ??
      (options.config.mr?.timeout_sec
        ? options.config.mr.timeout_sec * 1000
        : DEFAULT_REVIEW_TIMEOUT_MS);

    let runResult;
    try {
      runResult = await runCli({
        cli: "coderabbit",
        command,
        args: ["review", "--agent", "--fresh", "--base-commit", safeBase],
        stdin: "",
        env: childEnv,
        timeoutMs,
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        cwd: reviewCwd,
        onStdoutChunk: (chunk) => {
          sawStreamChunks = true;
          lineBuf.push(chunk);
        },
        signal: options.signal,
        model,
      });
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      const errMsg = redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      );
      if (!fatalError) {
        fatalError = errMsg;
        await emitEvent({
          type: "engine_error",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          error: errMsg,
        });
      }
      throw new Error(errMsg);
    }

    if (!sawStreamChunks && runResult.stdout) {
      lineBuf.push(runResult.stdout);
    }
    lineBuf.flush();
    await Promise.all(pendingEvents);

    if (fatalError) {
      throw new Error(fatalError);
    }

    if (runResult.exitCode !== 0 && !sawComplete) {
      const errMsg = redactProxyCredentials(
        runResult.stderr.trim() ||
          runResult.stdout.trim() ||
          `CodeRabbit CLI exited with code ${runResult.exitCode}`,
      );
      await emitEvent({
        type: "engine_error",
        engineId: "coderabbit",
        engineName: "CodeRabbit Review",
        error: errMsg,
      });
      throw new Error(errMsg);
    }

    if (!finalized) {
      await finalizeAllFiles();
    }

    return finalizedResults;
  } finally {
    workspace?.cleanup();
  }
}
