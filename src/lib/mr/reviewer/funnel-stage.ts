import type { ReviewPlan } from "../planner/index.js";
import { runPlannerStage } from "./planner-stage.js";
import { defaultMrFunnelConfig } from "../../config.js";
import { formatAnnotatedPatchForPrompt, parsePatchHunks } from "../context.js";
import { computeFileFingerprint } from "../fingerprint.js";
import { resolveL1TriageEngine, runFunnelL1Triage } from "../funnel.js";
import { classifyFileL0, isTrivialMoveFile } from "../move.js";
import type { FileTriageEntry, MrFunnelConfig, MrFunnelL1Status } from "../types.js";
import { AsyncEventQueue, isAbortError } from "./helpers.js";
import type {
  ReviewableMrFile,
  ReviewMrOptions,
  ReviewStreamEvent,
} from "./types.js";

export interface MrFunnelStageResult {
  reviewables: ReviewableMrFile[];
  skippedFiles: string[];
  plan?: ReviewPlan;
}

export async function* runMrFunnelStage(params: {
  options: ReviewMrOptions;
  funnelConfig?: MrFunnelConfig;
  timeoutMs: number;
  onReviewables: (files: readonly ReviewableMrFile[]) => void;
  emitEvent: (event: ReviewStreamEvent) => Promise<void>;
}): AsyncGenerator<ReviewStreamEvent, MrFunnelStageResult, void> {
  const { options, timeoutMs, emitEvent } = params;
  const funnelConfig: MrFunnelConfig = params.funnelConfig ?? defaultMrFunnelConfig();

  const targetSet =
    options.targetPaths && options.targetPaths.length > 0
      ? new Set(options.targetPaths)
      : null;
  const candidateFiles = targetSet
    ? options.files.filter((file) => targetSet.has(file.path))
    : [...options.files];
  const totalFiles = candidateFiles.length;
  const effectiveFilterCategories =
    options.skipTrivialMoves === false
      ? funnelConfig.filter_categories.filter((c) => c !== "rename_or_move")
      : funnelConfig.filter_categories;

  const skippedFiles: string[] = [];
  const l0Triages: FileTriageEntry[] = [];
  const nonL0Paths: string[] = [];
  const postL0Reviewables: ReviewableMrFile[] = [];
  let l0Filtered = 0;

  for (const file of candidateFiles) {
    const fingerprint = computeFileFingerprint(options.canonicalUrl, file);
    if (funnelConfig.l0_enabled) {
      const l0Entry = classifyFileL0(file, effectiveFilterCategories, {
        canonicalUrl: options.canonicalUrl,
        fingerprint,
      });
      if (l0Entry) {
        // Both layers share a row. A pass-through L0 classification must not evict L1.
        const keepL1 = !l0Entry.skipDeepCr && funnelConfig.l1_enabled &&
          options.store?.getFileTriage(options.canonicalUrl, file.path, fingerprint)?.layer === "l1";
        if (!keepL1) {
          l0Triages.push(l0Entry);
        }
        if (l0Entry.skipDeepCr) {
          l0Filtered += 1;
          skippedFiles.push(file.path);
          continue;
        }
      } else {
        nonL0Paths.push(file.path);
      }
    } else if (options.skipTrivialMoves !== false && isTrivialMoveFile(file)) {
      skippedFiles.push(file.path);
      continue;
    }

    if (parsePatchHunks(file.patch).length === 0) {
      skippedFiles.push(file.path);
      continue;
    }
    const isLfs = Boolean(file.isLfsPointer || file.lfs === "expanded");
    const annotatedPatch = formatAnnotatedPatchForPrompt(file);
    postL0Reviewables.push({
      file,
      fingerprint,
      isLfs,
      annotatedPatch,
      patchBytes: Buffer.byteLength(annotatedPatch, "utf8"),
    });
  }

  if (!options.resume && options.store) {
    if (!funnelConfig.l0_enabled) {
      options.store.deleteFileTriages({
        canonicalUrl: options.canonicalUrl,
        layer: "l0",
        ...(targetSet ? { paths: candidateFiles.map((f) => f.path) } : {}),
      });
    } else if (nonL0Paths.length > 0) {
      options.store.deleteFileTriages({
        canonicalUrl: options.canonicalUrl,
        layer: "l0",
        paths: nonL0Paths,
      });
    }
  }

  if (l0Triages.length > 0) {
    options.store?.saveFileTriages(options.canonicalUrl, l0Triages);
  }

  let reviewables: ReviewableMrFile[] = postL0Reviewables;
  let l1Filtered = 0;
  let l1Triages: FileTriageEntry[] = [];

  let l1Status: MrFunnelL1Status;
  let l1ProviderId: string | undefined;
  let l1ProviderName: string | undefined;
  let l1Model: string | undefined;
  let l1InputCount: number | undefined = postL0Reviewables.length;
  let l1CachedCount: number | undefined;
  let l1AnalyzedCount: number | undefined;
  let l1Reason: string | undefined;
  let l1Message: string | undefined;
  let shouldRunL1 = false;

  const rawL1ProviderId = funnelConfig.l1_provider_id?.trim();

  const riskReview = options.riskReview === true;
  if (riskReview) {
    l1Status = "skipped";
    l1Reason = "Risk review uses its own initial assessment";
    l1InputCount = 0;
  } else if (!funnelConfig.l1_enabled) {
    if (!options.resume && !options.retryPlanner && options.store) {
      options.store.deleteFileTriages({
        canonicalUrl: options.canonicalUrl,
        layer: "l1",
        ...(targetSet ? { paths: candidateFiles.map((f) => f.path) } : {}),
      });
    }
    l1Status = "disabled";
    l1Reason = "L1 semantic triage is disabled in MR funnel settings";
    l1Message = l1Reason;
  } else if (postL0Reviewables.length === 0) {
    l1Status = "skipped";
    l1Reason = "No files remained after L0 pre-filtering";
    l1Message = l1Reason;
  } else {
    try {
      const preResolvedL1 = resolveL1TriageEngine({
        canonicalUrl: options.canonicalUrl,
        repoDir: options.repoDir,
        funnelConfig,
        config: options.config,
        secrets: options.secrets,
      });
      l1ProviderId = preResolvedL1.providerId;
      l1ProviderName = preResolvedL1.providerName ?? l1ProviderId;
      l1Model = preResolvedL1.model;
      if (preResolvedL1.engine) {
        l1Status = "running";
        shouldRunL1 = true;
      } else if (!rawL1ProviderId || preResolvedL1.disabled) {
        l1Status = "skipped";
        l1Reason =
          preResolvedL1.error ??
          "No available triage provider or local CLI for L1 auto-select; failing open to Deep CR";
        l1Message = l1Reason;
      } else {
        l1Status = "error";
        l1Reason =
          preResolvedL1.error ??
          `L1 triage engine "${rawL1ProviderId}" is unavailable; failing open to Deep CR`;
        l1Message = l1Reason;
      }
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      l1Status = "error";
      l1ProviderId = rawL1ProviderId;
      l1ProviderName = rawL1ProviderId;
      l1Reason = msg;
      l1Message = `L1 triage bypassed (${msg}); failing open to Deep CR`;
    }
  }

  const l0Event: ReviewStreamEvent = {
    type: "funnel_stage",
    stage: "l0",
    totalFiles,
    l0Filtered,
    l1Filtered: 0,
    deepCrFiles: postL0Reviewables.length,
    ...(l0Triages.length > 0 ? { triages: l0Triages } : {}),
    entries: l0Triages,
    l1Status,
    ...(l1ProviderName ? { l1ProviderName } : {}),
    ...(l1Model ? { l1Model, model: l1Model } : {}),
    ...(l1InputCount !== undefined ? { l1InputCount } : {}),
    ...(l1Reason ? { l1Reason } : {}),
    ...(l1ProviderId ? { providerId: l1ProviderId } : {}),
    ...(l1Message ? { message: l1Message } : {}),
  };
  await emitEvent(l0Event);
  yield l0Event;

  if (shouldRunL1) {
    l1Status = "running";
    const l1StartEv: ReviewStreamEvent = {
      type: "funnel_stage",
      stage: "l1_start",
      totalFiles,
      l0Filtered,
      l1Filtered: 0,
      deepCrFiles: postL0Reviewables.length,
      l1Status,
      ...(l1ProviderName ? { l1ProviderName } : {}),
      ...(l1Model ? { l1Model, model: l1Model } : {}),
      l1InputCount,
      ...(l1ProviderId ? { providerId: l1ProviderId } : {}),
    };
    await emitEvent(l1StartEv);
    yield l1StartEv;

    try {
      const l1Queue = new AsyncEventQueue<ReviewStreamEvent>();
      const l1Promise = runFunnelL1Triage({
        canonicalUrl: options.canonicalUrl,
        repoDir: options.repoDir,
        items: postL0Reviewables.map((r) => ({ file: r.file, fingerprint: r.fingerprint })),
        funnelConfig,
        config: options.config,
        secrets: options.secrets,
        store: options.store,
        forceRefresh: options.forceRefresh,
        cacheOnly: options.retryPlanner,
        timeoutMs,
        signal: options.signal,
        env: options.env,
        cliRunnerOverride: options.cliRunnerOverride,
        fetchOverride: options.fetchOverride,
        onTokenSpeed: (engineId, sample) => {
          l1Queue.push({ type: "token_speed", stage: "prefilter", engineId, ...sample });
        },
        onProgress: (info) => {
          const filteredCount = info.filteredCount ?? 0;
          l1Queue.push({
            type: "funnel_stage",
            stage: "l1_progress",
            totalFiles,
            l0Filtered,
            l1Filtered: filteredCount,
            deepCrFiles: Math.max(0, postL0Reviewables.length - filteredCount),
            l1Done: info.done,
            l1Total: info.total,
            l1BatchIndex: info.batchIndex,
            l1TotalBatches: info.totalBatches,
            l1RequestsDone: info.requestsDone,
            l1RequestsTotal: info.requestsTotal,
            l1InFlight: info.inFlight,
            l1Concurrency: info.concurrency,
            l1EtaSeconds: info.etaSeconds,
            ...(info.triages && info.triages.length > 0 ? { triages: info.triages } : {}),
            l1Status: "running",
            ...(info.providerName ?? l1ProviderName
              ? { l1ProviderName: info.providerName ?? l1ProviderName }
              : {}),
            ...(info.model ?? l1Model ? { l1Model: info.model ?? l1Model, model: info.model ?? l1Model } : {}),
            ...(info.inputCount !== undefined ? { l1InputCount: info.inputCount } : {}),
            ...(info.cachedCount !== undefined ? { l1CachedCount: info.cachedCount } : {}),
            ...(info.analyzedCount !== undefined ? { l1AnalyzedCount: info.analyzedCount } : {}),
            message: info.message,
            ...(info.providerId ?? l1ProviderId ? { providerId: info.providerId ?? l1ProviderId } : {}),
          });
        },
      }).finally(() => l1Queue.finish());

      for await (const progEv of l1Queue) {
        await emitEvent(progEv);
        yield progEv;
      }
      const l1Result = await l1Promise;

      l1Triages = l1Result.triages;
      const triageByPath = new Map(l1Result.triages.map((t) => [t.path, t]));
      const nextReviewables: ReviewableMrFile[] = [];
      for (const item of postL0Reviewables) {
        const entry = triageByPath.get(item.file.path);
        if (entry?.skipDeepCr) {
          l1Filtered += 1;
          skippedFiles.push(item.file.path);
        } else {
          nextReviewables.push(item);
        }
      }
      reviewables = nextReviewables;

      l1ProviderId = l1Result.providerId ?? l1ProviderId;
      l1ProviderName = l1Result.providerName ?? l1ProviderName ?? l1ProviderId;
      l1Model = l1Result.model ?? l1Model;
      l1InputCount = l1Result.inputCount ?? postL0Reviewables.length;
      l1CachedCount = l1Result.cachedCount ?? 0;
      l1AnalyzedCount = l1Result.analyzedCount ?? 0;
      if (l1Result.error) {
        l1Status = "error";
        l1Reason = l1Result.error;
        l1Message = l1Result.error;
      } else {
        l1Status = "completed";
        if (l1CachedCount === l1InputCount && l1InputCount > 0) {
          l1Reason = "All files served from L1 triage cache";
        }
      }

      const l1DoneEv: ReviewStreamEvent = {
        type: "funnel_stage",
        stage: "l1_done",
        totalFiles,
        l0Filtered,
        l1Filtered,
        deepCrFiles: reviewables.length,
        triages: l1Result.triages,
        entries: l1Result.triages,
        l1Status,
        ...(l1ProviderName ? { l1ProviderName } : {}),
        ...(l1Model ? { l1Model, model: l1Model } : {}),
        l1InputCount,
        l1CachedCount,
        l1AnalyzedCount,
        ...(l1Reason ? { l1Reason } : {}),
        ...(l1ProviderId ? { providerId: l1ProviderId } : {}),
        ...(l1Message ? { message: l1Message } : {}),
      };
      await emitEvent(l1DoneEv);
      yield l1DoneEv;
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      const msg = error instanceof Error ? error.message : String(error);
      reviewables = postL0Reviewables;
      l1Status = "error";
      l1ProviderId = l1ProviderId ?? rawL1ProviderId;
      l1ProviderName = l1ProviderName ?? l1ProviderId;
      l1InputCount = postL0Reviewables.length;
      l1CachedCount = 0;
      l1AnalyzedCount = 0;
      l1Reason = msg;
      l1Message = `L1 triage bypassed (${msg}); failing open to Deep CR`;

      const l1DoneErrEv: ReviewStreamEvent = {
        type: "funnel_stage",
        stage: "l1_done",
        totalFiles,
        l0Filtered,
        l1Filtered: 0,
        deepCrFiles: reviewables.length,
        entries: [],
        l1Status,
        ...(l1ProviderName ? { l1ProviderName } : {}),
        ...(l1Model ? { l1Model, model: l1Model } : {}),
        l1InputCount,
        l1CachedCount,
        l1AnalyzedCount,
        l1Reason,
        ...(l1ProviderId ? { providerId: l1ProviderId } : {}),
        message: l1Message,
      };
      await emitEvent(l1DoneErrEv);
      yield l1DoneErrEv;
    }
  }

  params.onReviewables(reviewables);
  if (!riskReview && options.retryPlanner && funnelConfig.l1_enabled && postL0Reviewables.length &&
      (l1Status !== "completed" || l1CachedCount !== postL0Reviewables.length)) {
    const error = l1Reason || "Pre-filter cache unavailable. Use Update review to refresh it.";
    const event: ReviewStreamEvent = { type: "planner_error", error };
    await emitEvent(event);
    yield event;
    throw new Error(error);
  }
  const plan = riskReview ? undefined : yield* runPlannerStage({
    options, funnelConfig, reviewables, triages: [...l0Triages, ...l1Triages], emitEvent,
  });
  const l2StartEv: ReviewStreamEvent = {
    type: "funnel_stage",
    stage: "l2_start",
    totalFiles,
    l0Filtered,
    l1Filtered,
    deepCrFiles: reviewables.length,
    l1Status,
    ...(l1ProviderName ? { l1ProviderName } : {}),
    ...(l1Model ? { l1Model, model: l1Model } : {}),
    ...(l1InputCount !== undefined ? { l1InputCount } : {}),
    ...(l1CachedCount !== undefined ? { l1CachedCount } : {}),
    ...(l1AnalyzedCount !== undefined ? { l1AnalyzedCount } : {}),
    ...(l1Reason ? { l1Reason } : {}),
    ...(l1ProviderId ? { providerId: l1ProviderId } : {}),
    ...(l1Message ? { message: l1Message } : {}),
  };
  await emitEvent(l2StartEv);
  yield l2StartEv;

  return { reviewables, skippedFiles, plan };
}
