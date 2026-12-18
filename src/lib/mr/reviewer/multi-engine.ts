import { runCodeRabbitMrReview } from "../../plugins/coderabbit.js";
import type { ResolvedReviewEngine } from "../engines.js";
import type { EngineReviewResult } from "../types.js";
import {
  AsyncEventQueue,
  collectMrChangedPaths,
  computeMrCustomPromptHash,
  isAbortError,
  isCodeRabbitPluginEngine,
  makeAbortError,
  throwIfAborted,
} from "./helpers.js";
import { runHolisticEngineClusters } from "./holistic.js";
import type {
  ReviewableMrFile,
  ReviewMrOptions,
  ReviewStreamEvent,
} from "./types.js";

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
  } = params;

  if (isCodeRabbitPluginEngine(engine)) {
    return runCodeRabbitMrReview({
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
}): AsyncGenerator<ReviewStreamEvent, void, void> {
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
            ? { promptHash, allowUnsetPromptHash }
            : {}),
        });
        if (cached && !cached.error) {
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
      await emitEvent(errEv);
      yield errEv;
      continue;
    }

    const queue = new AsyncEventQueue<ReviewStreamEvent>();
    const runPromise = (async () => {
      let emittedEngineError = false;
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
        });
        const list = resultsByEngineId.get(engine.id) ?? [];
        list.push(...fileResults);
        resultsByEngineId.set(engine.id, list);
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
      await emitEvent(ev);
      yield ev;
    }
    const ok = await runPromise;
    if (ok) break;
  }
}

export async function* runMrCrossReviewStage(params: {
  options: ReviewMrOptions;
  targetEngines: readonly ResolvedReviewEngine[];
  reviewables: readonly ReviewableMrFile[];
  skippedFiles: readonly string[];
  maxConcurrencySetting: number;
  ensureStageDir: () => string;
  timeoutMs: number;
  idleTimeoutMs: number;
  totalTimeoutMs: number;
  resultsByPath: Map<string, Map<string, EngineReviewResult>>;
  resultsByEngineId: Map<string, EngineReviewResult[]>;
  emitEvent: (event: ReviewStreamEvent) => Promise<void>;
}): AsyncGenerator<ReviewStreamEvent, void, void> {
  const {
    options,
    targetEngines,
    reviewables,
    skippedFiles,
    maxConcurrencySetting,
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
            ? { promptHash, allowUnsetPromptHash }
            : {}),
        });
        if (cached && !cached.error) {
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
      await emitEvent(ev);
      yield ev;
      continue;
    }

    if (!engine.available) {
      const msg = engine.unavailableReason ?? `Engine "${engine.id}" is unavailable`;
      const errEv: ReviewStreamEvent = {
        type: "engine_error",
        engineId: engine.id,
        engineName: engine.name,
        error: msg,
      };
      await emitEvent(errEv);
      yield errEv;
      continue;
    }

    dirtyByEngine.set(engine.id, dirty);
    activeEngines.push(engine);
  }

  if (activeEngines.length > 0) {
    const queue = new AsyncEventQueue<ReviewStreamEvent>();
    const maxConcurrency = Math.max(
      1,
      Math.min(maxConcurrencySetting, activeEngines.length),
    );
    let nextIdx = 0;
    let fatalAbortError: unknown = null;

    const workers = Array.from({ length: maxConcurrency }, async () => {
      while (true) {
        if (options.signal?.aborted) {
          fatalAbortError = makeAbortError(options.signal.reason);
          return;
        }
        const idx = nextIdx;
        nextIdx += 1;
        if (idx >= activeEngines.length) return;

        const engine = activeEngines[idx];
        const dirty = dirtyByEngine.get(engine.id) ?? [];
        let emittedEngineError = false;
        try {
          const fileResults = await executeMrEngineRun({
            engine,
            dirtyFiles: dirty,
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
          });
          const combined = [...(resultsByEngineId.get(engine.id) ?? []), ...fileResults];
          resultsByEngineId.set(engine.id, combined);
          queue.push({
            type: "engine_done",
            engineId: engine.id,
            results: combined,
          });
        } catch (error) {
          if (isAbortError(error)) {
            fatalAbortError = error;
            return;
          }
          const msg = error instanceof Error ? error.message : String(error);
          if (!emittedEngineError) {
            queue.push({
              type: "engine_error",
              engineId: engine.id,
              engineName: engine.name,
              error: msg,
            });
          }
        }
      }
    });

    const allDone = Promise.all(workers).then(
      () => {
        if (fatalAbortError !== null) queue.fail(fatalAbortError);
        else queue.finish();
      },
      (err) => queue.fail(err),
    );

    for await (const ev of queue) {
      await emitEvent(ev);
      yield ev;
    }
    await allDone;
  }
}
