import { runCodeRabbitMrReview } from "../../plugins/coderabbit.js";
import { formatAnnotatedPatchForPrompt, parsePatchHunks } from "../context.js";
import type { ResolvedReviewEngine } from "../engines.js";
import { computeFileFingerprint } from "../fingerprint.js";
import { isTrivialMoveFile } from "../move.js";
import type { EngineReviewResult, FileTriageEntry, MrFileDiff } from "../types.js";
import {
  AsyncEventQueue,
  collectMrChangedPaths,
  computeMrCustomPromptHash,
  engineCacheFields,
  isAbortError,
  isCodeRabbitPluginEngine,
  makeAbortError,
  throwIfAborted,
} from "./helpers.js";
import { runHolisticEngineClusters } from "./holistic.js";
import { computeSynthesisInputsHash } from "./merge.js";
import { buildL2ReusePlan } from "./reuse-plan.js";
import { runRetryableEngineWorkers } from "./retryable-workers.js";
import type {
  ReviewableMrFile,
  ReviewMrOptions,
  ReviewStreamEvent,
} from "./types.js";

export interface MrEngineStageOutcome {
  failedEngines: Map<string, string>;
  skippedEngines: Map<string, { reason: string; doneFiles?: number; totalFiles?: number }>;
  succeededEngineIds: Set<string>;
}

function createEngineStageOutcome(): MrEngineStageOutcome {
  return {
    failedEngines: new Map(),
    skippedEngines: new Map(),
    succeededEngineIds: new Set(),
  };
}

function recordEngineStageEvent(
  outcome: MrEngineStageOutcome,
  event: ReviewStreamEvent,
): void {
  if (event.type === "engine_retry") {
    outcome.failedEngines.delete(event.engineId);
    outcome.skippedEngines.delete(event.engineId);
  } else if (event.type === "engine_error") {
    outcome.failedEngines.set(event.engineId, event.error);
    outcome.skippedEngines.delete(event.engineId);
    outcome.succeededEngineIds.delete(event.engineId);
  } else if (event.type === "engine_skipped") {
    if (!outcome.failedEngines.has(event.engineId)) {
      outcome.skippedEngines.set(event.engineId, {
        reason: event.reason,
        doneFiles: event.doneFiles,
        totalFiles: event.totalFiles,
      });
      outcome.succeededEngineIds.delete(event.engineId);
    }
  } else if (event.type === "engine_done") {
    if (
      !outcome.failedEngines.has(event.engineId) &&
      !outcome.skippedEngines.has(event.engineId)
    ) {
      outcome.succeededEngineIds.add(event.engineId);
    }
  }
}

async function executeMrEngineRun(params: {
  engine: ResolvedReviewEngine;
  dirtyFiles: readonly ReviewableMrFile[];
  skippedFiles: readonly string[];
  options: ReviewMrOptions;
  ensureStageDir: () => string;
  timeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  resultsByPath: Map<string, Map<string, EngineReviewResult>>;
  pushEvent: (ev: ReviewStreamEvent) => void;
  onEngineErrorFlag: () => void;
  onEngineSkippedFlag: () => void;
}): Promise<EngineReviewResult[]> {
  const {
    engine,
    dirtyFiles,
    skippedFiles,
    options,
    ensureStageDir,
    timeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    resultsByPath,
    pushEvent,
    onEngineErrorFlag,
    onEngineSkippedFlag,
  } = params;

  if (isCodeRabbitPluginEngine(engine)) {
    const runCodeRabbit = options.codeRabbitRunnerOverride ?? runCodeRabbitMrReview;
    return runCodeRabbit({
      canonicalUrl: options.canonicalUrl,
      baseSha: options.baseSha,
      headSha: options.headSha,
      files: dirtyFiles.map((item) => item.file),
      changedPaths: collectMrChangedPaths(options.files),
      excludedPaths: skippedFiles,
      repoDir: options.repoDir,
      config: options.config,
      auth: options.auth,
      sourceBranch: options.sourceBranch,
      targetBranch: options.targetBranch,
      env: options.env,
      signal: options.signal,
      store: options.store,
      fingerprintsByPath: new Map(
        dirtyFiles.map((item) => [
          item.file.path,
          { fingerprint: item.fingerprint, isLfs: item.isLfs },
        ]),
      ),
      cliRunnerOverride: options.cliRunnerOverride,
      timeoutMs,
      idleTimeoutMs,
      totalTimeoutMs,
      onEvent: (ev) => {
        if (ev.type === "engine_file_done") {
          resultsByPath.get(ev.path)?.set(engine.id, ev.result);
        }
        if (ev.type === "engine_error") onEngineErrorFlag();
        if (ev.type === "engine_skipped") onEngineSkippedFlag();
        pushEvent(ev);
      },
    });
  }

  return runHolisticEngineClusters({
    engine,
    mrMeta: {
      canonicalUrl: options.canonicalUrl,
      title: options.title,
      baseSha: options.baseSha,
      headSha: options.headSha,
      files: options.files,
    },
    dirtyFiles,
    priorityPath: options.priorityPath,
    plan: options.reviewPlan,
    riskReview: options.riskReview,
    resume: options.resume,
    riskBudget: options.riskBudget,
    resultsByPath,
    stageDir: ensureStageDir(),
    repoDir: options.repoDir,
    config: options.config,
    secrets: options.secrets,
    store: options.store,
    timeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    signal: options.signal,
    cliRunnerOverride: options.cliRunnerOverride,
    fetchOverride: options.fetchOverride,
    env: options.env,
    emit: (ev) => {
      if (ev.type === "engine_file_done") {
        resultsByPath.get(ev.path)?.set(engine.id, ev.result);
      }
      if (ev.type === "engine_error") onEngineErrorFlag();
      if (ev.type === "engine_skipped") onEngineSkippedFlag();
      pushEvent(ev);
    },
  });
}

export async function* runMrLoadBalanceStage(params: {
  options: ReviewMrOptions;
  targetEngines: readonly ResolvedReviewEngine[];
  reviewables: readonly ReviewableMrFile[];
  skippedFiles: readonly string[];
  ensureStageDir: () => string;
  timeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  resultsByPath: Map<string, Map<string, EngineReviewResult>>;
  resultsByEngineId: Map<string, EngineReviewResult[]>;
  emitEvent: (event: ReviewStreamEvent) => Promise<void>;
}): AsyncGenerator<ReviewStreamEvent, MrEngineStageOutcome, void> {
  const outcome = createEngineStageOutcome();
  const {
    options,
    targetEngines,
    reviewables,
    skippedFiles,
    ensureStageDir,
    timeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    resultsByPath,
    resultsByEngineId,
    emitEvent,
  } = params;

  const offset =
    ((options.roundRobinOffset ?? 0) % targetEngines.length + targetEngines.length) %
    targetEngines.length;
  const rotated = [
    ...targetEngines.slice(offset),
    ...targetEngines.slice(0, offset),
  ];

  const promptHash = computeMrCustomPromptHash(options.config.mr?.custom_prompt);
  const allowUnsetPromptHash = options.incremental !== true;
  let remaining: ReviewableMrFile[] = [];
  for (const item of reviewables) {
    let hit = false;
    if (!options.forceRefresh && options.store) {
      for (const engine of rotated) {
        const expectedModel = (engine.candidateModels[0] ?? engine.model ?? "").trim();
        const cached = options.store.getEngineReview({
          canonicalUrl: options.canonicalUrl,
          path: item.file.path,
          fingerprint: item.fingerprint,
          isLfs: item.isLfs,
          engineId: engine.id,
          ...(expectedModel ? { expectedModel } : {}),
          ...(!isCodeRabbitPluginEngine(engine)
            ? engineCacheFields(options.config, engine, promptHash, allowUnsetPromptHash)
            : {}),
        });
        if (cached && !cached.error && (!options.riskReview || cached.context?.complete !== false)) {
          resultsByPath.get(item.file.path)!.set(engine.id, cached);
          const list = resultsByEngineId.get(engine.id) ?? [];
          list.push(cached);
          resultsByEngineId.set(engine.id, list);
          const ev: ReviewStreamEvent = {
            type: "engine_cached",
            engineId: engine.id,
            path: item.file.path,
            result: cached,
          };
          await emitEvent(ev);
          yield ev;
          hit = true;
          break;
        }
      }
    }
    if (!hit) remaining.push(item);
  }

  const plan = buildL2ReusePlan(reviewables, rotated, resultsByPath, true);
  await emitEvent(plan);
  yield plan;

  for (const engine of rotated) {
    if (remaining.length === 0) break;
    throwIfAborted(options.signal);
    if (!engine.available) {
      const msg = engine.unavailableReason ?? `Engine "${engine.id}" is unavailable`;
      const errEv: ReviewStreamEvent = {
        type: "engine_error",
        engineId: engine.id,
        engineName: engine.name,
        error: msg,
      };
      recordEngineStageEvent(outcome, errEv);
      await emitEvent(errEv);
      yield errEv;
      continue;
    }

    const queue = new AsyncEventQueue<ReviewStreamEvent>();
    const runPromise = (async () => {
      let emittedEngineError = false;
      let emittedEngineSkipped = false;
      try {
        const fileResults = await executeMrEngineRun({
          engine,
          dirtyFiles: remaining,
          skippedFiles,
          options,
          ensureStageDir,
          timeoutMs,
          idleTimeoutMs,
          totalTimeoutMs,
          resultsByPath,
          pushEvent: (ev) => queue.push(ev),
          onEngineErrorFlag: () => {
            emittedEngineError = true;
          },
          onEngineSkippedFlag: () => {
            emittedEngineSkipped = true;
          },
        });
        const list = resultsByEngineId.get(engine.id) ?? [];
        list.push(...fileResults);
        resultsByEngineId.set(engine.id, list);
        if (emittedEngineError || emittedEngineSkipped) {
          remaining = remaining.filter(
            (item) => !resultsByPath.get(item.file.path)?.has(engine.id),
          );
          if (!emittedEngineError && remaining.length === 0) {
            queue.push({
              type: "engine_done",
              engineId: engine.id,
              results: list,
            });
            return true;
          }
          return false;
        }
        queue.push({
          type: "engine_done",
          engineId: engine.id,
          results: list,
        });
        remaining = [];
        return true;
      } catch (error) {
        if (isAbortError(error)) {
          queue.fail(error);
          throw error;
        }
        remaining = remaining.filter(
          (item) => !resultsByPath.get(item.file.path)?.has(engine.id),
        );
        const msg = error instanceof Error ? error.message : String(error);
        if (!emittedEngineError) {
          queue.push({
            type: "engine_error",
            engineId: engine.id,
            engineName: engine.name,
            error: msg,
          });
        }
        return false;
      } finally {
        queue.finish();
      }
    })();

    for await (const ev of queue) {
      recordEngineStageEvent(outcome, ev);
      await emitEvent(ev);
      yield ev;
    }
    const ok = await runPromise;
    if (ok) break;
  }

  return outcome;
}

export async function* runMrCrossReviewStage(params: {
  options: ReviewMrOptions;
  targetEngines: readonly ResolvedReviewEngine[];
  reviewables: readonly ReviewableMrFile[];
  skippedFiles: readonly string[];
  ensureStageDir: () => string;
  timeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  resultsByPath: Map<string, Map<string, EngineReviewResult>>;
  resultsByEngineId: Map<string, EngineReviewResult[]>;
  emitEvent: (event: ReviewStreamEvent) => Promise<void>;
}): AsyncGenerator<ReviewStreamEvent, MrEngineStageOutcome, void> {
  const outcome = createEngineStageOutcome();
  const {
    options,
    targetEngines,
    reviewables,
    skippedFiles,
    ensureStageDir,
    timeoutMs,
    idleTimeoutMs,
    totalTimeoutMs,
    resultsByPath,
    resultsByEngineId,
    emitEvent,
  } = params;

  const promptHash = computeMrCustomPromptHash(options.config.mr?.custom_prompt);
  const allowUnsetPromptHash = options.incremental !== true;
  const dirtyByEngine = new Map<string, ReviewableMrFile[]>();
  const activeEngines: ResolvedReviewEngine[] = [];

  for (const engine of targetEngines) {
    const dirty: ReviewableMrFile[] = [];
    const expectedModel = (engine.candidateModels[0] ?? engine.model ?? "").trim();
    for (const item of reviewables) {
      if (!options.forceRefresh && options.store) {
        const cached = options.store.getEngineReview({
          canonicalUrl: options.canonicalUrl,
          path: item.file.path,
          fingerprint: item.fingerprint,
          isLfs: item.isLfs,
          engineId: engine.id,
          ...(expectedModel ? { expectedModel } : {}),
          ...(!isCodeRabbitPluginEngine(engine)
            ? engineCacheFields(options.config, engine, promptHash, allowUnsetPromptHash)
            : {}),
        });
        if (cached && !cached.error && (!options.riskReview || cached.context?.complete !== false)) {
          resultsByPath.get(item.file.path)!.set(engine.id, cached);
          const list = resultsByEngineId.get(engine.id) ?? [];
          list.push(cached);
          resultsByEngineId.set(engine.id, list);
          const ev: ReviewStreamEvent = {
            type: "engine_cached",
            engineId: engine.id,
            path: item.file.path,
            result: cached,
          };
          await emitEvent(ev);
          yield ev;
          continue;
        }
      }
      dirty.push(item);
    }

    if (dirty.length === 0) {
      const ev: ReviewStreamEvent = {
        type: "engine_done",
        engineId: engine.id,
        results: resultsByEngineId.get(engine.id) ?? [],
      };
      recordEngineStageEvent(outcome, ev);
      await emitEvent(ev);
      yield ev;
      continue;
    }

    if (!engine.available || (options.retryEngineId && options.retryEngineId !== engine.id)) {
      const msg = engine.unavailableReason ?? (engine.available ? "Review incomplete; retry this engine separately" : `Engine "${engine.id}" is unavailable`);
      const errEv: ReviewStreamEvent = {
        type: "engine_error",
        engineId: engine.id,
        engineName: engine.name,
        error: msg,
      };
      recordEngineStageEvent(outcome, errEv);
      await emitEvent(errEv);
      yield errEv;
      continue;
    }

    dirtyByEngine.set(engine.id, dirty);
    activeEngines.push(engine);
  }

  const plan = buildL2ReusePlan(reviewables, targetEngines, resultsByPath, false);
  await emitEvent(plan);
  yield plan;

  if (activeEngines.length > 0) {
    const workers = runRetryableEngineWorkers({
      engines: activeEngines,
      options,
      run: async (engine, pushEvent) => {
        const dirty = (dirtyByEngine.get(engine.id) ?? []).filter((item) => {
          const existing = resultsByPath.get(item.file.path)?.get(engine.id);
          return !existing || Boolean(existing.error);
        });
        let emittedEngineError = false;
        let emittedEngineSkipped = false;
        try {
          if (dirty.length > 0) await executeMrEngineRun({
            engine, dirtyFiles: dirty, skippedFiles, options, ensureStageDir,
            timeoutMs, idleTimeoutMs, totalTimeoutMs, resultsByPath, pushEvent,
            onEngineErrorFlag: () => { emittedEngineError = true; },
            onEngineSkippedFlag: () => { emittedEngineSkipped = true; },
          });
          const combined = [...resultsByPath.values()].flatMap((perFile) => {
            const result = perFile.get(engine.id);
            return result ? [result] : [];
          });
          resultsByEngineId.set(engine.id, combined);
          if (!emittedEngineError && !emittedEngineSkipped) {
            pushEvent({ type: "engine_done", engineId: engine.id, results: combined });
          }
        } catch (error) {
          if (isAbortError(error)) throw error;
          if (!emittedEngineError) pushEvent({
            type: "engine_error", engineId: engine.id, engineName: engine.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      },
    });
    for await (const ev of workers) {
      recordEngineStageEvent(outcome, ev);
      await emitEvent(ev);
      yield ev;
    }
  }

  return outcome;
}

export function countSynthesisCandidateFiles(params: {
  options: ReviewMrOptions;
  synthesizer: ResolvedReviewEngine;
  reviewables: readonly ReviewableMrFile[];
  resultsByPath: ReadonlyMap<string, ReadonlyMap<string, EngineReviewResult>>;
  customPromptHash: string;
}): number {
  const { options, synthesizer, reviewables, resultsByPath, customPromptHash } = params;
  const synthesizerModel =
    (synthesizer.candidateModels[0] ?? synthesizer.model ?? "").trim() || null;
  let count = 0;
  for (const item of reviewables) {
    const perFileMap = resultsByPath.get(item.file.path);
    const succeeded = perFileMap
      ? Array.from(perFileMap.values()).filter((r) => !r.error)
      : [];
    if (succeeded.length === 0) continue;
    if (!succeeded.some((r) => r.items.some((it) => it.risk !== "none"))) continue;
    if (!options.forceRefresh && !options.forceSynthesis && options.store) {
      const inputsHash = computeSynthesisInputsHash(synthesizer.id, succeeded, {
        synthesizerModel,
        customPromptHash: engineCacheFields(options.config, synthesizer, customPromptHash).promptHash,
      });
      if (
        options.store.getSynthesis({
          canonicalUrl: options.canonicalUrl,
          path: item.file.path,
          fingerprint: item.fingerprint,
          isLfs: item.isLfs,
          inputsHash,
        })
      ) {
        continue;
      }
    }
    count += 1;
  }
  return count;
}

export function loadPersistedReviewablesForSynthesis(params: {
  options: ReviewMrOptions;
  candidateFiles: readonly MrFileDiff[];
  byId: ReadonlyMap<string, ResolvedReviewEngine>;
  targetEngines: readonly ResolvedReviewEngine[];
}): {
  reviewables: ReviewableMrFile[];
  skippedFiles: string[];
  resultsByPath: Map<string, Map<string, EngineReviewResult>>;
  resultsByEngineId: Map<string, EngineReviewResult[]>;
} {
  const { options, candidateFiles, targetEngines } = params;
  const persistedTriages = !options.riskReview && options.store
    ? options.store.listFileTriages(options.canonicalUrl)
    : [];
  const triageByKey = new Map<string, FileTriageEntry>();
  for (const entry of persistedTriages) {
    triageByKey.set(`${entry.path}\0${entry.fingerprint}`, entry);
  }
  const promptHash = computeMrCustomPromptHash(options.config.mr?.custom_prompt);
  const allowUnsetPromptHash = options.incremental !== true;
  const eligibleEngines = targetEngines.filter(
    (engine) => !engine.providerId || engine.enabled,
  );

  const reviewables: ReviewableMrFile[] = [];
  const skippedFiles: string[] = [];
  const resultsByPath = new Map<string, Map<string, EngineReviewResult>>();
  const resultsByEngineId = new Map<string, EngineReviewResult[]>();

  for (const file of candidateFiles) {
    if (
      (options.skipTrivialMoves !== false && isTrivialMoveFile(file)) ||
      parsePatchHunks(file.patch).length === 0
    ) {
      skippedFiles.push(file.path);
      continue;
    }
    const fingerprint = computeFileFingerprint(options.canonicalUrl, file);
    const isLfs = Boolean(file.isLfsPointer || file.lfs === "expanded");
    const triage = triageByKey.get(`${file.path}\0${fingerprint}`);
    if (triage?.skipDeepCr) {
      skippedFiles.push(file.path);
      continue;
    }
    const matchingReviews: EngineReviewResult[] = [];
    if (options.store) {
      for (const engine of eligibleEngines) {
        const expectedModel = (engine.candidateModels[0] ?? engine.model ?? "").trim();
        const cached = options.store.getEngineReview({
          canonicalUrl: options.canonicalUrl,
          path: file.path,
          fingerprint,
          isLfs,
          engineId: engine.id,
          ...(expectedModel ? { expectedModel } : {}),
          ...(!isCodeRabbitPluginEngine(engine)
            ? engineCacheFields(options.config, engine, promptHash, allowUnsetPromptHash)
            : {}),
        });
        if (cached && !cached.error) {
          matchingReviews.push(cached);
        }
      }
    }
    const annotatedPatch = formatAnnotatedPatchForPrompt(file);
    reviewables.push({
      file,
      fingerprint,
      isLfs,
      annotatedPatch,
      patchBytes: Buffer.byteLength(annotatedPatch, "utf8"),
    });
    const perFileMap = new Map<string, EngineReviewResult>();
    for (const result of matchingReviews) {
      perFileMap.set(result.engineId, result);
      const list = resultsByEngineId.get(result.engineId) ?? [];
      list.push(result);
      resultsByEngineId.set(result.engineId, list);
    }
    resultsByPath.set(file.path, perFileMap);
  }

  return { reviewables, skippedFiles, resultsByPath, resultsByEngineId };
}

export function summarizeEngineStageResults(params: {
  targetEngines: readonly ResolvedReviewEngine[];
  reviewables: readonly ReviewableMrFile[];
  resultsByPath: ReadonlyMap<string, ReadonlyMap<string, EngineReviewResult>>;
  stageOutcome?: MrEngineStageOutcome;
  errorByEngineId: ReadonlyMap<string, string>;
  skippedEngineIds: ReadonlySet<string>;
  treatUnstartedAsSucceeded: boolean;
}): {
  failedEngines: Array<{
    engineId: string;
    engineName: string;
    error: string;
    doneFiles: number;
    totalFiles: number;
  }>;
  succeededEngines: Array<{
    engineId: string;
    engineName: string;
    doneFiles: number;
    totalFiles: number;
  }>;
} {
  const {
    targetEngines,
    reviewables,
    resultsByPath,
    stageOutcome,
    errorByEngineId,
    skippedEngineIds,
    treatUnstartedAsSucceeded,
  } = params;
  const failedEngines: Array<{
    engineId: string;
    engineName: string;
    error: string;
    doneFiles: number;
    totalFiles: number;
  }> = [];
  const succeededEngines: Array<{
    engineId: string;
    engineName: string;
    doneFiles: number;
    totalFiles: number;
  }> = [];
  for (const engine of targetEngines) {
    let doneFiles = 0;
    for (const item of reviewables) {
      const res = resultsByPath.get(item.file.path)?.get(engine.id);
      if (res && !res.error) doneFiles += 1;
    }
    const err = stageOutcome?.failedEngines.get(engine.id) ?? errorByEngineId.get(engine.id);
    if (err !== undefined) {
      failedEngines.push({
        engineId: engine.id,
        engineName: engine.name,
        error: err,
        doneFiles,
        totalFiles: reviewables.length,
      });
    } else if (
      stageOutcome?.skippedEngines.has(engine.id) ||
      skippedEngineIds.has(engine.id)
    ) {
      // Cleanly skipped engines do not count as failures.
    } else if (
      stageOutcome?.succeededEngineIds.has(engine.id) ||
      treatUnstartedAsSucceeded
    ) {
      succeededEngines.push({
        engineId: engine.id,
        engineName: engine.name,
        doneFiles,
        totalFiles: reviewables.length,
      });
    }
  }
  return { failedEngines, succeededEngines };
}

export function preloadResumeEngineReviews(params: {
  options: ReviewMrOptions;
  reviewables: readonly ReviewableMrFile[];
  reviewedPathSet: ReadonlySet<string>;
  targetEngines: readonly ResolvedReviewEngine[];
  customPromptHash: string;
  resultsByPath: Map<string, Map<string, EngineReviewResult>>;
  resultsByEngineId: Map<string, EngineReviewResult[]>;
}): void {
  const {
    options,
    reviewables,
    reviewedPathSet,
    targetEngines,
    customPromptHash,
    resultsByPath,
    resultsByEngineId,
  } = params;
  if (!options.store || reviewedPathSet.size === 0) return;
  for (const item of reviewables) {
    if (!reviewedPathSet.has(item.file.path)) continue;
    for (const engine of targetEngines) {
      const expectedModel = (engine.candidateModels[0] ?? engine.model ?? "").trim();
      const cached = options.store.getEngineReview({
        canonicalUrl: options.canonicalUrl,
        path: item.file.path,
        fingerprint: item.fingerprint,
        isLfs: item.isLfs,
        engineId: engine.id,
        ...(expectedModel ? { expectedModel } : {}),
        ...(!isCodeRabbitPluginEngine(engine)
          ? engineCacheFields(options.config, engine, customPromptHash, true)
          : {}),
      });
      if (cached && !cached.error && (!options.riskReview || cached.context?.complete !== false)) {
        resultsByPath.get(item.file.path)!.set(engine.id, cached);
        const list = resultsByEngineId.get(engine.id) ?? [];
        list.push(cached);
        resultsByEngineId.set(engine.id, list);
      }
    }
  }
}
