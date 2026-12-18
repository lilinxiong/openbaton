import fs from "node:fs";
import { defaultMrConfig, defaultMrFunnelConfig } from "../config.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  resolveAvailableEngines,
  type ResolvedReviewEngine,
} from "./engines.js";
import { runMrFunnelStage } from "./reviewer/funnel-stage.js";
import { throwIfAborted } from "./reviewer/helpers.js";
import { stageHolisticReviewDir } from "./reviewer/holistic.js";
import { runHolisticSynthesisStage } from "./reviewer/holistic-synthesis.js";
import {
  runMrCrossReviewStage,
  runMrLoadBalanceStage,
} from "./reviewer/multi-engine.js";
import type {
  ReviewMrOptions,
  ReviewMrOutput,
  ReviewStreamEvent,
} from "./reviewer/types.js";
import type { EngineReviewResult, SynthesizedReviewResult } from "./types.js";

export {
  CONTEXT_CHARS,
  HOLISTIC_CLUSTER_DIFF_BUDGET,
  INPUT_BYTES,
  MAX_HUNKS_PER_BATCH,
  RISK_ORDER,
} from "./reviewer/types.js";

export type {
  BuildHunkBatchesOptions,
  HunkBatchItem,
  ReviewMrFileOptions,
  ReviewMrFileOutput,
  ReviewMrOptions,
  ReviewMrOutput,
  ReviewStreamEvent,
} from "./reviewer/types.js";

export {
  HOLISTIC_REVIEW_SYSTEM_PROMPT,
  HOLISTIC_SYNTHESIS_SYSTEM_PROMPT,
  REVIEW_SYSTEM_PROMPT,
  SYNTHESIS_SYSTEM_PROMPT,
} from "./reviewer/prompts.js";

export { buildReviewResponseSchema } from "./reviewer/helpers.js";

export {
  buildHunkBatches,
  computeSynthesisInputsHash,
  mergePartResults,
} from "./reviewer/merge.js";

export { reviewMrFile, streamReviewMrFile } from "./reviewer/single-file.js";

/**
 * Holistic whole-MR streaming code review with full manifest staging, trivial-move filtering,
 * priority-first directory clustering (~140KB budget), live NDJSON finding/file streaming,
 * immediate per-file SQLite persistence, and holistic cross-file synthesis.
 */
export async function* streamReviewMr(
  options: ReviewMrOptions,
): AsyncGenerator<ReviewStreamEvent, ReviewMrOutput, void> {
  throwIfAborted(options.signal);

  const mrConfig = options.config.mr ?? defaultMrConfig();
  const timeoutMs = mrConfig.timeout_sec * 1000 || DEFAULT_ENGINE_TIMEOUT_MS;
  const idleTimeoutMs =
    timeoutMs < 10_000 ? timeoutMs : Math.max(timeoutMs, 600_000);
  const totalTimeoutMs =
    timeoutMs < 10_000 ? timeoutMs : Math.max(timeoutMs * 4, 1_200_000);

  const emitEvent = async (event: ReviewStreamEvent) => {
    if (options.onEvent) {
      await options.onEvent(event);
    }
  };

  const { reviewables, skippedFiles } = yield* runMrFunnelStage({
    options,
    funnelConfig: mrConfig.funnel ?? defaultMrFunnelConfig(),
    timeoutMs,
    emitEvent,
  });

  const allResolved = resolveAvailableEngines(options.config, options.secrets);
  const byId = new Map(allResolved.map((e) => [e.id, e]));
  let targetEngines: ResolvedReviewEngine[];
  if (options.engineIds && options.engineIds.length > 0) {
    targetEngines = [];
    for (const id of options.engineIds) {
      const found = byId.get(id);
      if (found) targetEngines.push(found);
    }
  } else {
    targetEngines = allResolved.filter((e) => e.enabled);
  }

  if (reviewables.length === 0 || targetEngines.length === 0) {
    const doneEv: ReviewStreamEvent = {
      type: "done",
      scope: "mr",
      engines: [],
      synthesis: null,
      syntheses: [],
      skippedFiles,
    };
    await emitEvent(doneEv);
    yield doneEv;
    return { engines: {}, syntheses: [], skippedFiles };
  }

  let stageDir: string | null = null;
  const ensureStageDir = (): string => {
    if (!stageDir) {
      stageDir = stageHolisticReviewDir(
        {
          canonicalUrl: options.canonicalUrl,
          title: options.title,
          baseSha: options.baseSha,
          headSha: options.headSha,
          files: options.files,
        },
        reviewables,
      );
    }
    return stageDir;
  };

  const resultsByPath = new Map<string, Map<string, EngineReviewResult>>();
  for (const item of reviewables) {
    resultsByPath.set(item.file.path, new Map());
  }
  const resultsByEngineId = new Map<string, EngineReviewResult[]>();

  try {
    if (mrConfig.mode === "load_balance") {
      yield* runMrLoadBalanceStage({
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
      });
    } else {
      yield* runMrCrossReviewStage({
        options,
        targetEngines,
        reviewables,
        skippedFiles,
        maxConcurrencySetting: mrConfig.max_concurrency,
        ensureStageDir,
        timeoutMs,
        idleTimeoutMs,
        totalTimeoutMs,
        resultsByPath,
        resultsByEngineId,
        emitEvent,
      });
    }

    throwIfAborted(options.signal);

    let syntheses: SynthesizedReviewResult[] = [];
    if (mrConfig.mode === "cross_review" && mrConfig.synthesizer_enabled) {
      syntheses = yield* runHolisticSynthesisStage({
        options,
        synthesizerEngineId: mrConfig.synthesizer_engine_id,
        byId,
        reviewables,
        resultsByPath,
        ensureStageDir,
        timeoutMs,
        idleTimeoutMs,
        totalTimeoutMs,
        emitEvent,
      });
    }

    const enginesObj: Record<string, EngineReviewResult[]> = {};
    const flatEngines: EngineReviewResult[] = [];
    for (const [engId, list] of resultsByEngineId.entries()) {
      enginesObj[engId] = list;
      flatEngines.push(...list);
    }

    const doneEvent: ReviewStreamEvent = {
      type: "done",
      scope: "mr",
      engines: flatEngines,
      synthesis: null,
      syntheses,
      skippedFiles,
    };
    await emitEvent(doneEvent);
    yield doneEvent;

    return {
      engines: enginesObj,
      syntheses,
      skippedFiles,
    };
  } finally {
    if (stageDir) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true });
      } catch {
        // ignore stage dir cleanup errors
      }
    }
  }
}

export async function reviewMr(
  options: ReviewMrOptions,
): Promise<ReviewMrOutput> {
  const iter = streamReviewMr(options);
  while (true) {
    const next = await iter.next();
    if (next.done) {
      return next.value;
    }
  }
}
