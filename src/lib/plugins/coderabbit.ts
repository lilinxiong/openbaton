import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../types.js";
import {
  DEFAULT_CODERABBIT_BATCH_SIZE,
  MAX_CODERABBIT_BATCH_SIZE,
  MIN_CODERABBIT_BATCH_SIZE,
} from "../config.js";
import { createLineBuffer, defaultCliRunner } from "../mr/engines.js";
import type { ReviewStreamEvent } from "../mr/reviewer.js";
import type { EngineReviewResult, ReviewHunkItem } from "../mr/types.js";
import { redactProxyCredentials } from "../proxy.js";
import { backfillCodeRabbitArtifactSeverities } from "./coderabbit/artifact-severity.js";
import { assertCodeRabbitHostAllowed, getCodeRabbitUsage } from "./coderabbit/lifecycle.js";
import { parseCodeRabbitNdjsonFinding } from "./coderabbit/parser.js";
import {
  buildCodeRabbitReviewEnv,
  makeAbortError,
  nullableString,
  resolveCodeRabbitBinary,
} from "./coderabbit/runner.js";
import {
  DEFAULT_REVIEW_TIMEOUT_MS,
  type CodeRabbitEngineSkippedEvent,
  type CodeRabbitUsageSummary,
  type RunCodeRabbitMrReviewOptions,
} from "./coderabbit/types.js";
import {
  isSafeGitShaOrRef,
  listGitDiffPaths,
  prepareCodeRabbitReviewWorkspace,
  type PreparedCodeRabbitWorkspace,
} from "./coderabbit/worktree.js";
import {
  escapeMinimatchPath,
  normalizeRepoRelativePath,
} from "./coderabbit/yaml-filters.js";

export type {
  CodeRabbitAuthStatus,
  CodeRabbitBillingPeriodUsage,
  CodeRabbitEngineSkippedEvent,
  CodeRabbitIncludedReviewsUsage,
  CodeRabbitInstallSource,
  CodeRabbitPluginStatus,
  CodeRabbitReviewCreditsUsage,
  CodeRabbitUsageSummary,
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
  getCodeRabbitUsage,
  parseAuthStatusOutput,
  parseCodeRabbitUsageOutput,
  runCodeRabbitPluginAction,
} from "./coderabbit/lifecycle.js";

export { escapeMinimatchPath };

/** Check whether a CodeRabbit CLI error message indicates a rolling-window/rate-limit/quota failure. */
export function isCodeRabbitQuotaError(message: string): boolean {
  const normalized = message.toLowerCase();
  if (/too\s+many\s+files/i.test(normalized)) return false;
  return /\b(quota|rate[\s_-]*limit|too\s+many\s+requests|429|limit\s+(?:exceeded|reached)|monthly\s+limit|rolling\s+window|usage\s+limit|out\s+of\s+(?:reviews|credits)|credits?\s+exhausted|no\s+(?:reviews|credits)\s+remaining)\b/i.test(
    normalized,
  );
}

function hasPaidCodeRabbitCredits(usage: CodeRabbitUsageSummary): boolean {
  const billingStatus = usage.billingPeriod?.usageBillingStatus?.trim().toLowerCase();
  if (billingStatus === "active" || billingStatus === "enabled") {
    return true;
  }
  const prepaid = usage.reviewCredits?.prepaid;
  if (prepaid?.state === "available" && (prepaid.balanceCents ?? 0) > 0) {
    return true;
  }
  const legacyCli = usage.reviewCredits?.legacyCli;
  if (legacyCli?.state === "available" && (legacyCli.balanceCents ?? 0) > 0) {
    return true;
  }
  return false;
}

function formatResetCountdown(fullCapacityInMs: number | undefined, resetsAt?: string | null): string {
  if (typeof fullCapacityInMs === "number" && Number.isFinite(fullCapacityInMs) && fullCapacityInMs > 0) {
    const mins = Math.max(1, Math.ceil(fullCapacityInMs / 60_000));
    return `resets in ~${mins}m`;
  }
  if (resetsAt) {
    return `resets at ${resetsAt}`;
  }
  return "";
}

function formatQuotaExhaustedReason(usage: CodeRabbitUsageSummary): string {
  const ir = usage.includedReviews;
  const remaining = ir?.remaining ?? 0;
  const limit = ir?.limit;
  const quotaText = limit !== undefined ? `${remaining}/${limit} remaining` : `${remaining} remaining`;
  const resetText = formatResetCountdown(ir?.fullCapacityInMs, usage.billingPeriod?.resetsAt);
  return resetText
    ? `CodeRabbit rolling window quota exhausted (${quotaText}; ${resetText})`
    : `CodeRabbit rolling window quota exhausted (${quotaText})`;
}

function collectTargetKeepPaths(files: readonly import("../mr/types.js").MrFileDiff[]): string[] {
  const out: string[] = [];
  for (const file of files) {
    const p = normalizeRepoRelativePath(file.path);
    if (p) out.push(p);
    const oldP = normalizeRepoRelativePath(file.oldPath);
    if (oldP) out.push(oldP);
  }
  return [...new Set(out)];
}

/**
 * Partition MR files into deterministic directory-grouped batches of at most `batchSize` files.
 */
export function partitionFilesIntoBatches(
  files: readonly import("../mr/types.js").MrFileDiff[],
  batchSize: number,
): import("../mr/types.js").MrFileDiff[][] {
  if (files.length === 0) return [];
  const effectiveBatchSize = Math.max(1, Math.trunc(batchSize));
  if (files.length <= effectiveBatchSize) {
    return [files.slice()];
  }

  const byDir = new Map<string, import("../mr/types.js").MrFileDiff[]>();
  for (const file of files) {
    const norm = normalizeRepoRelativePath(file.path);
    const dir = path.posix.dirname(norm);
    const key = dir === "." ? "" : dir;
    const list = byDir.get(key);
    if (list) {
      list.push(file);
    } else {
      byDir.set(key, [file]);
    }
  }

  const sortedDirs = [...byDir.keys()].sort((a, b) => a.localeCompare(b));
  const batches: import("../mr/types.js").MrFileDiff[][] = [];
  let currentBatch: import("../mr/types.js").MrFileDiff[] = [];

  for (const dir of sortedDirs) {
    const group = byDir.get(dir)!;
    if (group.length <= effectiveBatchSize) {
      if (currentBatch.length + group.length <= effectiveBatchSize) {
        currentBatch.push(...group);
      } else {
        if (currentBatch.length > 0) {
          batches.push(currentBatch);
        }
        currentBatch = [...group];
      }
    } else {
      if (currentBatch.length > 0) {
        batches.push(currentBatch);
        currentBatch = [];
      }
      for (let i = 0; i < group.length; i += effectiveBatchSize) {
        const slice = group.slice(i, i + effectiveBatchSize);
        if (slice.length === effectiveBatchSize) {
          batches.push(slice);
        } else {
          currentBatch = slice;
        }
      }
    }
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }
  return batches;
}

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

  const emitSkippedEvent = async (event: CodeRabbitEngineSkippedEvent) => {
    // Cast cleanly until Worker 2 merges `engine_skipped` into `ReviewStreamEvent`.
    await emitEvent(event as unknown as ReviewStreamEvent);
  };

  if (options.files.length === 0) {
    return [];
  }

  if (!options.skipQuotaCheck && (!options.cliRunnerOverride || options.usageRunnerOverride)) {
    const usage = await getCodeRabbitUsage({
      config: options.config,
      env,
      cwd: options.repoDir,
      subprocessRunner: options.usageRunnerOverride,
    });
    const included = usage.includedReviews;
    if (
      included?.state === "available" &&
      typeof included.remaining === "number" &&
      included.remaining <= 0 &&
      !hasPaidCodeRabbitCredits(usage)
    ) {
      await emitSkippedEvent({
        type: "engine_skipped",
        engineId: "coderabbit",
        engineName: "CodeRabbit Review",
        reason: formatQuotaExhaustedReason(usage),
        doneFiles: 0,
        totalFiles: options.files.length,
      });
      return [];
    }
  }

  const crConfig = options.config.plugins?.coderabbit;
  const rawBatchSize = crConfig?.batch_size;
  const effectiveBatchSize =
    typeof rawBatchSize === "number" &&
    Number.isSafeInteger(rawBatchSize) &&
    rawBatchSize >= MIN_CODERABBIT_BATCH_SIZE &&
    rawBatchSize <= MAX_CODERABBIT_BATCH_SIZE
      ? rawBatchSize
      : DEFAULT_CODERABBIT_BATCH_SIZE;
  const shouldBatch = crConfig?.batch_review === true && options.files.length > effectiveBatchSize;
  const batches = shouldBatch
    ? partitionFilesIntoBatches(options.files, effectiveBatchSize)
    : [options.files.slice()];
  const totalBatches = batches.length;

  const baseExcludedPaths = [
    ...new Set(
      (options.excludedPaths ?? [])
        .map((p) => normalizeRepoRelativePath(p))
        .filter(Boolean),
    ),
  ];

  let workspace: PreparedCodeRabbitWorkspace | null = null;

  try {
    workspace = prepareCodeRabbitReviewWorkspace({
      repoDir: options.repoDir,
      canonicalUrl: options.canonicalUrl,
      baseSha,
      headSha,
      changedPaths: options.changedPaths,
      excludedPaths: baseExcludedPaths,
      targetPaths: collectTargetKeepPaths(options.files),
      forceWorktree: shouldBatch,
      auth: options.auth,
      sourceBranch: options.sourceBranch,
      targetBranch: options.targetBranch,
      env,
    });
    const { safeBase, reviewCwd } = workspace;
    const allDiffPaths = listGitDiffPaths(reviewCwd, safeBase, env);

    const model = "coderabbit-cli";
    const childEnv = buildCodeRabbitReviewEnv(options.config, env);
    const runCli = options.cliRunnerOverride ?? defaultCliRunner;
    const timeoutMs =
      options.timeoutMs ??
      (options.config.mr?.timeout_sec
        ? options.config.mr.timeout_sec * 1000
        : DEFAULT_REVIEW_TIMEOUT_MS);

    await emitEvent({
      type: "engine_start",
      engineId: "coderabbit",
      engineName: "CodeRabbit Review",
      model,
      totalFiles: options.files.length,
    });

    const finalizedResults: EngineReviewResult[] = [];
    let completedBatches = 0;
    let completedFilesCount = 0;

    for (let batchIdx = 0; batchIdx < totalBatches; batchIdx++) {
      if (options.signal?.aborted) {
        throw makeAbortError(options.signal.reason);
      }

      const batchFiles = batches[batchIdx];
      const batchFilePaths = batchFiles.map((f) => f.path);
      const batchKeepSet = new Set(collectTargetKeepPaths(batchFiles));
      const extraDiffExcludes = allDiffPaths.filter((p) => !batchKeepSet.has(p));
      const batchExcludedPaths = [
        ...new Set([...baseExcludedPaths, ...extraDiffExcludes]),
      ];

      if (shouldBatch || batchExcludedPaths.length > 0) {
        workspace.setExcludedPaths(batchExcludedPaths);
      }

      if (shouldBatch) {
        await emitEvent({
          type: "engine_progress",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          clusterIndex: batchIdx + 1,
          totalClusters: totalBatches,
          totalFiles: options.files.length,
          paths: batchFilePaths,
          message: `CodeRabbit batch ${batchIdx + 1}/${totalBatches} (${batchFiles.length} files)`,
        });
      }

      const batchStartMs = Date.now();
      const findingsByPath = new Map<string, ReviewHunkItem[]>();
      for (const file of batchFiles) {
        findingsByPath.set(file.path, []);
      }

      let sawComplete = false;
      let reportedFindingsCount = 0;
      let matchedFindingsCount = 0;
      let finalized = false;
      let batchFatalError: string | null = null;
      const pendingEvents: Promise<void>[] = [];

      const finalizeBatchFiles = async () => {
        if (finalized) return;
        finalized = true;
        backfillCodeRabbitArtifactSeverities(reviewCwd, findingsByPath, {
          homeDir: env.HOME?.trim() || undefined,
        });
        const durationMs = Date.now() - batchStartMs;
        const updatedAt = Date.now();
        for (const file of batchFiles) {
          const items = findingsByPath.get(file.path) ?? [];
          const result: EngineReviewResult = {
            engineId: "coderabbit",
            engineName: "CodeRabbit Review",
            engineKind: "plugin",
            model,
            items: [...items],
            context: { mode: "coderabbit-cli", complete: true, parserVersion: 2 },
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
              : batchFilePaths;
          await emitEvent({
            type: "engine_progress",
            engineId: "coderabbit",
            engineName: "CodeRabbit Review",
            clusterIndex: batchIdx + 1,
            totalClusters: totalBatches,
            totalFiles: options.files.length,
            paths: eventPaths.length > 0 ? eventPaths : batchFilePaths,
            message: redactProxyCredentials(msg),
          });
          return;
        }

        if (eventType === "finding" || eventType === "unverified_finding") {
          const mapped = parseCodeRabbitNdjsonFinding(parsed, eventType, batchFiles);
          if (!mapped) return;
          matchedFindingsCount += 1;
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
          if (!batchFatalError) {
            batchFatalError = errMsg;
          }
          return;
        }

        if (eventType === "complete") {
          sawComplete = true;
          const reportedFindings =
            typeof parsed.findings === "number" && Number.isFinite(parsed.findings) && parsed.findings > 0
              ? parsed.findings
              : 0;
          const reportedUnverified =
            typeof parsed.unverifiedFindings === "number" &&
            Number.isFinite(parsed.unverifiedFindings) &&
            parsed.unverifiedFindings > 0
              ? parsed.unverifiedFindings
              : 0;
          reportedFindingsCount = Math.max(
            reportedFindingsCount,
            reportedFindings + reportedUnverified,
          );
        }
      };

      let sawStreamChunks = false;
      const lineBuf = createLineBuffer((line) => {
        pendingEvents.push(handleNdjsonLine(line));
      });

      let runResult: Awaited<ReturnType<typeof runCli>> | null = null;
      let thrownErrorMsg: string | null = null;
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
        thrownErrorMsg = redactProxyCredentials(
          error instanceof Error ? error.message : String(error),
        );
      }

      if (runResult && !sawStreamChunks && runResult.stdout) {
        lineBuf.push(runResult.stdout);
      }
      lineBuf.flush();
      await Promise.all(pendingEvents);

      let effectiveErr = thrownErrorMsg ?? batchFatalError;
      if (!effectiveErr && sawComplete && reportedFindingsCount > 0 && matchedFindingsCount === 0) {
        effectiveErr = `CodeRabbit reported ${reportedFindingsCount} finding(s) in complete event, but 0 matched files in batch ${batchIdx + 1}/${totalBatches}`;
      }
      if (!effectiveErr && runResult && runResult.exitCode !== 0 && !sawComplete) {
        effectiveErr = redactProxyCredentials(
          runResult.stderr.trim() ||
            runResult.stdout.trim() ||
            `CodeRabbit CLI exited with code ${runResult.exitCode}`,
        );
      }

      if (effectiveErr) {
        if (completedBatches >= 1 && isCodeRabbitQuotaError(effectiveErr)) {
          await emitSkippedEvent({
            type: "engine_skipped",
            engineId: "coderabbit",
            engineName: "CodeRabbit Review",
            reason: `Remaining CodeRabbit batches skipped due to quota/rate limit after ${completedBatches}/${totalBatches} batches (${completedFilesCount}/${options.files.length} files reviewed): ${effectiveErr}`,
            doneFiles: completedFilesCount,
            totalFiles: options.files.length,
          });
          return finalizedResults;
        }
        await emitEvent({
          type: "engine_error",
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          error: effectiveErr,
        });
        throw new Error(effectiveErr);
      }

      if (!finalized) {
        await finalizeBatchFiles();
      }
      completedBatches += 1;
      completedFilesCount += batchFiles.length;
    }

    return finalizedResults;
  } finally {
    workspace?.cleanup();
  }
}
