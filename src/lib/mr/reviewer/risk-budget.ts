import type { MrReviewProgress, MrFileDiff, EngineReviewResult, SynthesizedReviewResult } from "../types.js";
import type { RiskBudget } from "./risk-contract.js";
import type { ReviewMrOptions, ReviewableMrFile } from "./types.js";
import { makeAbortError, throwIfAborted } from "./helpers.js";

export function createRiskBudget(files: readonly MrFileDiff[], startedAt = Date.now()): RiskBudget {
  const large = files.length >= 100 ||
    files.reduce((n, file) => n + file.plus + file.minus, 0) >= 3000 ||
    files.reduce((n, file) => n + Buffer.byteLength(file.patch), 0) >= 500 * 1024;
  const duration = (large ? 15 : 10) * 60_000;
  return { startedAt, deadlineAt: startedAt + duration, reviewUntil: startedAt + duration * 0.8 };
}

// An engine may hit the review cutoff before the global synthesis deadline.
// Only mark a timeout if that cutoff actually prevented file coverage.
const expiredReviews = new WeakSet<RiskBudget>();
export function markReviewExpired(budget: RiskBudget) {
  expiredReviews.add(budget);
}

export function startRiskDeadline(options: ReviewMrOptions) {
  const budget = options.riskBudget ? { ...options.riskBudget } : createRiskBudget(options.files);
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const reason = makeAbortError("MR review deadline exceeded");
  const expire = () => controller.abort(reason);
  const remaining = budget.deadlineAt - Date.now();
  const timer = remaining > 0 ? setTimeout(expire, remaining) : undefined;
  if (!timer) expire();
  return {
    options: { ...options, riskBudget: budget, signal },
    check(afterReview = false) {
      // Also enforce the wall clock while a busy event loop delays timer callbacks.
      if (Date.now() >= budget.deadlineAt || (afterReview && expiredReviews.has(budget))) expire();
      throwIfAborted(signal);
    },
    expired: () => signal.reason === reason,
    close: () => clearTimeout(timer),
  };
}

/** Partial paths go back through normal engine cache lookup, without duplicate results. */
export function validateRiskResume(
  reviewed: Set<string>,
  complete: (path: string) => boolean,
  byPath: Map<string, Map<string, EngineReviewResult>>,
  byEngine: Map<string, EngineReviewResult[]>,
) {
  byEngine.clear();
  for (const path of reviewed) {
    const cached = byPath.get(path);
    if (!cached || !complete(path)) {
      reviewed.delete(path);
      cached?.clear();
      continue;
    }
    for (const [id, result] of cached) {
      const list = byEngine.get(id) ?? [];
      list.push(result);
      byEngine.set(id, list);
    }
  }
}

export function pendingRiskInput(result: EngineReviewResult) {
  return result.context?.complete === false ||
    result.items.some(item => item.risk === "unknown" || item.verdict === "needs_verification");
}

export function finalizeRiskProgress(params: {
  options: ReviewMrOptions;
  files: readonly ReviewableMrFile[];
  engineIds: string[];
  results: ReadonlyMap<string, ReadonlyMap<string, EngineReviewResult>>;
  syntheses: ReadonlyMap<string, SynthesizedReviewResult>;
  synthesisEnabled: boolean;
  synthesisFailed: boolean;
  engineFailed: boolean;
  previous?: MrReviewProgress;
}): MrReviewProgress {
  const { options, files, engineIds, results, syntheses, synthesisEnabled, previous } = params;
  const prior = previous?.riskReview ? previous : undefined;
  const priorCoverage = new Set([...(prior?.reviewedPaths ?? []), ...(prior?.pendingPaths ?? [])]);
  const partial = options.synthesisOnly && options.targetPaths?.length;
  const reviewed = new Set(partial ? prior?.reviewedPaths : []);
  const pending = new Set(partial ? prior?.pendingPaths : []);
  let failed = params.engineFailed;
  for (const { file: { path } } of files) {
    reviewed.delete(path);
    pending.delete(path);
    const reviews = results.get(path);
    const inputs = [...(reviews?.values() ?? [])].filter(result => !result.error);
    const missing = options.config.mr?.mode !== "load_balance" &&
      engineIds.some(id => !reviews?.has(id) || reviews.get(id).error);
    if (!inputs.length || missing || (prior && !priorCoverage.has(path))) {
      failed = true;
      continue;
    }
    const synthesis = synthesisEnabled ? syntheses.get(path) : undefined;
    if ((synthesisEnabled || options.synthesisOnly) && !synthesis) {
      failed = true;
      continue;
    }
    if (!synthesis) {
      if (inputs.some(pendingRiskInput)) pending.add(path);
      else reviewed.add(path);
      continue;
    }
    // Missing votes are reconciled as needs_verification too. Only an explicit
    // unanswered question is a normal pending result after a synthesis error.
    const awaiting = synthesis.items.some(item => item.verdict === "needs_verification" || item.risk === "unknown");
    if (awaiting) {
      pending.add(path);
      if (params.synthesisFailed && !inputs.some(pendingRiskInput)) failed = true;
    } else if (synthesis.inputsHash.startsWith("incomplete:") || synthesis.items.some(item => !item.verdict) ||
        (!synthesis.items.length && inputs.some(r => r.items.some(i => i.risk !== "none")))) {
      failed = true;
    } else {
      reviewed.add(path);
    }
  }
  const totalFiles = Math.max(files.length, prior?.totalFiles ?? 0, reviewed.size + pending.size);
  const remainingCount = totalFiles - reviewed.size;
  const needsVerification = !failed && pending.size > 0 && remainingCount === pending.size;
  return {
    status: failed || params.synthesisFailed || remainingCount > 0 ? "error" : "completed",
    headSha: options.headSha, riskReview: true, totalFiles, remainingCount,
    reviewedPaths: [...reviewed], updatedAt: new Date().toISOString(),
    ...(pending.size ? { pendingPaths: [...pending] } : {}),
    ...(needsVerification ? { reason: "needs_verification" as const } : {}),
  };
}
