import type { ResolvedReviewEngine } from "../engines.js";
import { AsyncEventQueue, throwIfAborted } from "./helpers.js";
import type { ReviewMrOptions, ReviewStreamEvent } from "./types.js";

export async function* runRetryableEngineWorkers({ engines, options, run }: {
  engines: readonly ResolvedReviewEngine[];
  options: ReviewMrOptions;
  run: (engine: ResolvedReviewEngine, emit: (event: ReviewStreamEvent) => void) => Promise<void>;
}): AsyncGenerator<ReviewStreamEvent, void, void> {
  const queue = new AsyncEventQueue<ReviewStreamEvent | { type: "settled"; engineId: string; error?: unknown }>();
  const byId = new Map(engines.map((engine) => [engine.id, engine]));
  const running = new Set<string>();
  const failed = new Set<string>();
  const retryPending = new Set<string>();
  let active = true;
  let fatalError: unknown;
  const start = (engine: ResolvedReviewEngine) => {
    running.add(engine.id);
    void Promise.resolve().then(() => {
      throwIfAborted(options.signal);
      return run(engine, (event) => queue.push(event));
    }).then(
      () => queue.push({ type: "settled", engineId: engine.id }),
      (error) => queue.push({ type: "settled", engineId: engine.id, error }),
    );
  };
  const retry = (engineId: string): boolean => {
    const engine = byId.get(engineId);
    if (!active || options.signal?.aborted || !engine || !failed.has(engineId) || retryPending.has(engineId)) return false;
    failed.delete(engineId);
    queue.push({ type: "engine_retry", engineId });
    if (running.has(engineId)) retryPending.add(engineId);
    else start(engine);
    return true;
  };
  try {
    options.registerEngineRetry?.(retry);
    for (const engine of engines) start(engine);
    for await (const event of queue) {
      if (event.type === "settled") {
        running.delete(event.engineId);
        if (event.error !== undefined) fatalError = event.error;
        if (retryPending.delete(event.engineId) && !options.signal?.aborted && fatalError === undefined) start(byId.get(event.engineId)!);
        if (running.size === 0) break;
        continue;
      }
      if (event.type === "engine_error") failed.add(event.engineId);
      yield event;
    }
    if (fatalError !== undefined) throw fatalError;
    throwIfAborted(options.signal);
  } finally {
    active = false;
    options.registerEngineRetry?.(null);
    queue.finish();
  }
}
