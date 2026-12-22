import { defaultMrConfig } from "../../config.js";
import { extractHunkContexts, parsePatchHunks } from "../context.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  resolveAvailableEngines,
  type ResolvedReviewEngine,
} from "../engines.js";
import type {
  EngineReviewContextMeta,
  EngineReviewResult,
  SynthesizedReviewResult,
} from "../types.js";
import {
  AsyncEventQueue,
  computeMrCustomPromptHash,
  engineCacheFields,
  isAbortError,
  isCodeRabbitPluginEngine,
  isEngineUsableForSynthesis,
  isSynthesizerProviderDisabled,
  makeAbortError,
  throwIfAborted,
  toContextMeta,
} from "./helpers.js";
import { buildHunkBatches, computeSynthesisInputsHash } from "./merge.js";
import { executeSingleFileEngine, runSynthesis } from "./single-file-runners.js";
import type {
  HunkBatchItem,
  ReviewMrFileOptions,
  ReviewMrFileOutput,
  ReviewStreamEvent,
} from "./types.js";

export async function* streamReviewMrFile(
  options: ReviewMrFileOptions,
): AsyncGenerator<ReviewStreamEvent, ReviewMrFileOutput, void> {
  throwIfAborted(options.signal);

  const mrConfig = options.config.mr ?? defaultMrConfig();
  const timeoutMs = mrConfig.timeout_sec * 1000 || DEFAULT_ENGINE_TIMEOUT_MS;
  const isLfs = Boolean(options.file.isLfsPointer || options.file.lfs === "expanded");
  const hunks = parsePatchHunks(options.file.patch);

  const emitEvent = async (event: ReviewStreamEvent) => {
    if (options.onEvent) {
      await options.onEvent(event);
    }
  };

  if (hunks.length === 0) {
    const doneEvent: ReviewStreamEvent = {
      type: "done",
      engines: [],
      synthesis: null,
    };
    await emitEvent(doneEvent);
    yield doneEvent;
    return { engines: [], synthesis: null };
  }

  const allResolved = resolveAvailableEngines(options.config, options.secrets);
  const byId = new Map(allResolved.map((e) => [e.id, e]));

  let targetEngines: ResolvedReviewEngine[];
  if (options.engineIds && options.engineIds.length > 0) {
    targetEngines = [];
    for (const id of options.engineIds) {
      const found = byId.get(id);
      if (found && !(found.providerId && !found.enabled)) {
        targetEngines.push(found);
      }
    }
  } else {
    targetEngines = allResolved.filter((e) => e.enabled);
  }

  if (targetEngines.length === 0) {
    const doneEvent: ReviewStreamEvent = {
      type: "done",
      engines: [],
      synthesis: null,
    };
    await emitEvent(doneEvent);
    yield doneEvent;
    return { engines: [], synthesis: null };
  }

  const ensureContextAndBatches = (() => {
    let cachedPromise: Promise<{
      contextMeta: EngineReviewContextMeta;
      batches: HunkBatchItem[][];
    }> | null = null;
    return () => {
      if (!cachedPromise) {
        cachedPromise = (async () => {
          const extracted = await extractHunkContexts({
            file: options.file,
            baseSha: options.baseSha,
            headSha: options.headSha,
            repoDir: options.repoDir,
            fetchRemoteBlob: options.fetchRemoteBlob,
            signal: options.signal,
          });
          const batches = buildHunkBatches(hunks, extracted.perHunk, {
            filePath: options.file.path,
          });
          return {
            contextMeta: toContextMeta(extracted),
            batches,
          };
        })();
      }
      return cachedPromise;
    };
  })();

  const resultsByEngineId = new Map<string, EngineReviewResult>();
  let sharedContextMeta: EngineReviewContextMeta | undefined;
  const promptHash = computeMrCustomPromptHash(mrConfig.custom_prompt);

  if (mrConfig.mode === "load_balance") {
    const offset =
      ((options.roundRobinOffset ?? 0) % targetEngines.length +
        targetEngines.length) %
      targetEngines.length;
    const rotated = [
      ...targetEngines.slice(offset),
      ...targetEngines.slice(0, offset),
    ];

    let satisfied = false;
    if (!options.forceRefresh && options.store) {
      for (const engine of rotated) {
        const expectedModel = (engine.candidateModels[0] ?? engine.model ?? "").trim();
        const cached = options.store.getEngineReview({
          canonicalUrl: options.canonicalUrl,
          path: options.file.path,
          fingerprint: options.fingerprint,
          isLfs,
          engineId: engine.id,
          ...(expectedModel ? { expectedModel } : {}),
          ...(!isCodeRabbitPluginEngine(engine)
            ? engineCacheFields(options.config, engine, promptHash, true)
            : {}),
        });
        if (cached && !cached.error) {
          resultsByEngineId.set(engine.id, cached);
          sharedContextMeta = cached.context;
          const ev: ReviewStreamEvent = {
            type: "engine_cached",
            engineId: engine.id,
            result: cached,
          };
          await emitEvent(ev);
          yield ev;
          satisfied = true;
          break;
        }
      }
    }

    if (!satisfied) {
      for (const engine of rotated) {
        throwIfAborted(options.signal);
        if (!engine.available) {
          const msg = engine.unavailableReason ?? `Engine "${engine.id}" is unavailable`;
          resultsByEngineId.set(engine.id, {
            engineId: engine.id,
            engineName: engine.name,
            engineKind: engine.kind,
            model: engine.candidateModels[0] ?? engine.model ?? "",
            items: [],
            error: msg,
            updatedAt: Date.now(),
          });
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
          try {
            const outcome = await executeSingleFileEngine({
              engine,
              options,
              isLfs,
              timeoutMs,
              ensureContextAndBatches,
              getSharedContextMeta: () => sharedContextMeta,
              setSharedContextMeta: (meta) => {
                sharedContextMeta = meta;
              },
              resultsByEngineId,
              pushEvent: (ev) => queue.push(ev),
            });
            if (outcome.abortedError !== undefined) {
              queue.fail(outcome.abortedError);
              throw outcome.abortedError;
            }
            return outcome.ok;
          } finally {
            queue.finish();
          }
        })();

        for await (const ev of queue) {
          await emitEvent(ev);
          yield ev;
        }

        const ok = await runPromise;
        if (ok) {
          break;
        }
      }
    }

    const orderedResults = rotated
      .map((e) => resultsByEngineId.get(e.id))
      .filter((r): r is EngineReviewResult => Boolean(r));
    const doneEvent: ReviewStreamEvent = {
      type: "done",
      engines: orderedResults,
      synthesis: null,
    };
    await emitEvent(doneEvent);
    yield doneEvent;
    return {
      engines: orderedResults,
      synthesis: null,
      ...(sharedContextMeta ? { context: sharedContextMeta } : {}),
    };
  }

  // cross_review mode
  const cacheMissEngines: ResolvedReviewEngine[] = [];
  for (const engine of targetEngines) {
    if (!options.forceRefresh && options.store) {
      const expectedModel = (engine.candidateModels[0] ?? engine.model ?? "").trim();
      const cached = options.store.getEngineReview({
        canonicalUrl: options.canonicalUrl,
        path: options.file.path,
        fingerprint: options.fingerprint,
        isLfs,
        engineId: engine.id,
        ...(expectedModel ? { expectedModel } : {}),
        ...(!isCodeRabbitPluginEngine(engine)
          ? engineCacheFields(options.config, engine, promptHash, true)
          : {}),
      });
      if (cached && !cached.error) {
        resultsByEngineId.set(engine.id, cached);
        sharedContextMeta = sharedContextMeta ?? cached.context;
        const ev: ReviewStreamEvent = {
          type: "engine_cached",
          engineId: engine.id,
          result: cached,
        };
        await emitEvent(ev);
        yield ev;
        continue;
      }
    }

    if (!engine.available) {
      const msg = engine.unavailableReason ?? `Engine "${engine.id}" is unavailable`;
      resultsByEngineId.set(engine.id, {
        engineId: engine.id,
        engineName: engine.name,
        engineKind: engine.kind,
        model: engine.candidateModels[0] ?? engine.model ?? "",
        items: [],
        error: msg,
        updatedAt: Date.now(),
      });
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

    cacheMissEngines.push(engine);
  }

  if (cacheMissEngines.length > 0) {
    const queue = new AsyncEventQueue<ReviewStreamEvent>();
    let fatalAbortError: unknown = null;

    const workers = cacheMissEngines.map(async (engine) => {
      if (options.signal?.aborted) {
        fatalAbortError = makeAbortError(options.signal.reason);
        return;
      }

      const outcome = await executeSingleFileEngine({
        engine,
        options,
        isLfs,
        timeoutMs,
        ensureContextAndBatches,
        getSharedContextMeta: () => sharedContextMeta,
        setSharedContextMeta: (meta) => {
          sharedContextMeta = meta;
        },
        resultsByEngineId,
        pushEvent: (ev) => queue.push(ev),
      });
      if (outcome.abortedError !== undefined) {
        fatalAbortError = outcome.abortedError;
        return;
      }
    });

    const allWorkersDone = Promise.all(workers).then(
      () => {
        if (fatalAbortError !== null) {
          queue.fail(fatalAbortError);
        } else {
          queue.finish();
        }
      },
      (err) => queue.fail(err),
    );

    for await (const ev of queue) {
      await emitEvent(ev);
      yield ev;
    }
    await allWorkersDone;
  }

  throwIfAborted(options.signal);

  const orderedResults = targetEngines
    .map((e) => resultsByEngineId.get(e.id))
    .filter((r): r is EngineReviewResult => Boolean(r));
  const succeededResults = orderedResults.filter((r) => !r.error);

  let synthesis: SynthesizedReviewResult | null = null;
  if (
    mrConfig.synthesizer_enabled &&
    succeededResults.length >= 1 &&
    !isSynthesizerProviderDisabled(options.config, mrConfig.synthesizer_engine_id, byId)
  ) {
    const synthesizer = byId.get(mrConfig.synthesizer_engine_id);
    if (!synthesizer) {
      const ev: ReviewStreamEvent = {
        type: "synthesis_error",
        error: `Configured synthesizer engine "${mrConfig.synthesizer_engine_id}" was not found`,
      };
      await emitEvent(ev);
      yield ev;
    } else if (!isEngineUsableForSynthesis(synthesizer)) {
      const ev: ReviewStreamEvent = {
        type: "synthesis_error",
        error:
          synthesizer.unavailableReason ??
          `Synthesizer engine "${synthesizer.id}" lacks models or API key`,
      };
      await emitEvent(ev);
      yield ev;
    } else {
      const synthesizerModel =
        (synthesizer.candidateModels[0] ?? synthesizer.model ?? "").trim() || null;
      const inputsHash = computeSynthesisInputsHash(
        synthesizer.id,
        succeededResults,
        { synthesizerModel, customPromptHash: engineCacheFields(options.config, synthesizer, promptHash).promptHash },
      );
      const cachedSynthesis =
        !options.forceRefresh && !options.forceSynthesis && options.store
          ? options.store.getSynthesis({
              canonicalUrl: options.canonicalUrl,
              path: options.file.path,
              fingerprint: options.fingerprint,
              isLfs,
              inputsHash,
            })
          : null;

      if (cachedSynthesis) {
        synthesis = cachedSynthesis;
        const ev: ReviewStreamEvent = {
          type: "synthesis_cached",
          result: cachedSynthesis,
        };
        await emitEvent(ev);
        yield ev;
      } else {
        const startEv: ReviewStreamEvent = {
          type: "synthesis_start",
          synthesizerEngineId: synthesizer.id,
          synthesizerName: synthesizer.name,
        };
        await emitEvent(startEv);
        yield startEv;

        try {
          const queue = new AsyncEventQueue<ReviewStreamEvent>();
          const runPromise = runSynthesis({
            synthesizer,
            file: options.file,
            hunks,
            succeededEngines: succeededResults,
            inputsHash,
            config: options.config,
            secrets: options.secrets,
            canonicalUrl: options.canonicalUrl,
            baseSha: options.baseSha,
            headSha: options.headSha,
            repoDir: options.repoDir,
            timeoutMs,
            signal: options.signal,
            cliRunnerOverride: options.cliRunnerOverride,
            fetchOverride: options.fetchOverride,
            env: options.env,
            emit: (ev) => queue.push(ev),
          });
          void runPromise.then(() => queue.finish(), () => queue.finish());
          for await (const ev of queue) {
            await emitEvent(ev);
            yield ev;
          }
          const synthResult = await runPromise;
          options.store?.saveSynthesis({
            canonicalUrl: options.canonicalUrl,
            path: options.file.path,
            fingerprint: options.fingerprint,
            isLfs,
            result: synthResult,
          });
          synthesis = synthResult;
          const doneSynthEv: ReviewStreamEvent = {
            type: "synthesis_done",
            result: synthResult,
          };
          await emitEvent(doneSynthEv);
          yield doneSynthEv;
        } catch (error) {
          if (isAbortError(error)) {
            throw error;
          }
          const errEv: ReviewStreamEvent = {
            type: "synthesis_error",
            error: error instanceof Error ? error.message : String(error),
          };
          await emitEvent(errEv);
          yield errEv;
        }
      }
    }
  }

  const doneEvent: ReviewStreamEvent = {
    type: "done",
    engines: orderedResults,
    synthesis,
  };
  await emitEvent(doneEvent);
  yield doneEvent;

  return {
    engines: orderedResults,
    synthesis,
    ...(sharedContextMeta ? { context: sharedContextMeta } : {}),
  };
}

export async function reviewMrFile(
  options: ReviewMrFileOptions,
): Promise<ReviewMrFileOutput> {
  const iter = streamReviewMrFile(options);
  while (true) {
    const next = await iter.next();
    if (next.done) {
      return next.value;
    }
  }
}
