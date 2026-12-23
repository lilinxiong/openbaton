import { computeMrCustomPromptHash, engineCacheFields } from "./config-drift.js";
import { runCodeRabbitMrReview } from "../../plugins/coderabbit.js";
import type { Config } from "../../config.js";
import { formatAnnotatedPatchForPrompt, type ParsedPatchHunk } from "../context.js";
import {
  invokeReviewEngine,
  type CliRunnerOverride,
  type ResolvedReviewEngine,
  type ReviewFetchLike,
} from "../engines.js";
import type { MrSecretsData, MrSecretsTarget } from "../secrets.js";
import {
  reconcileSynthesisFindings,
  type SynthesisInputFindingRef,
} from "../synthesis-meta.js";
import type {
  EngineReviewContextMeta,
  EngineReviewResult,
  MrFileDiff,
  ReviewHunkItem,
  SynthesizedReviewResult,
} from "../types.js";
import {
  buildReviewResponseSchema,
  buildSynthesisResponseSchema,
  collectMrChangedPaths,
  isAbortError,
  isCodeRabbitPluginEngine,
  serializePromptRow,
  throwIfAborted,
  validateReviewItems,
  validateSynthesisItems,
} from "./helpers.js";
import { buildSynthesisBatches, mergePartResults } from "./merge.js";
import {
  REVIEW_SYSTEM_PROMPT,
  SYNTHESIS_SYSTEM_PROMPT,
  appendCustomReviewPrompt,
} from "./prompts.js";
import type {
  HunkBatchItem,
  ReviewMrFileOptions,
  ReviewStreamEvent,
} from "./types.js";

export async function runSingleEngineFileReview(options: {
  engine: ResolvedReviewEngine;
  file: MrFileDiff;
  batches: readonly HunkBatchItem[][];
  contextMeta: EngineReviewContextMeta;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  canonicalUrl?: string;
  baseSha?: string;
  headSha?: string;
  repoDir?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cliRunnerOverride?: CliRunnerOverride;
  fetchOverride?: ReviewFetchLike;
  env?: NodeJS.ProcessEnv;
  emit: (event: ReviewStreamEvent) => void;
}): Promise<EngineReviewResult> {
  const {
    engine,
    file,
    batches,
    contextMeta,
    config,
    secrets,
    timeoutMs,
    signal,
    cliRunnerOverride,
    fetchOverride,
    env,
    emit,
  } = options;

  const startedAt = Date.now();
  const total = batches.length;
  const partsByHunk = new Map<number, ReviewHunkItem[]>();
  const completeItems: ReviewHunkItem[] = [];
  let lastModel = engine.candidateModels[0] ?? engine.model ?? "";

  for (let i = 0; i < total; i += 1) {
    throwIfAborted(signal);
    const batch = batches[i];
    const done = i + 1;
    const expectedHunks = new Set(batch.map((row) => row.hunk));
    const annotatedDiff = formatAnnotatedPatchForPrompt({
      path: file.path,
      patch: file.patch,
    });
    const userPrompt = JSON.stringify({
      path: file.path,
      status: file.status,
      ...(annotatedDiff ? { annotatedDiff } : {}),
      hunks: batch.map((row) => serializePromptRow(row)),
    });

    const response = await invokeReviewEngine({
      reviewStage: "review",
      reviewScope: { path: file.path, batch: done, batches: total },
      engine,
      onTokenSpeed: (sample) => emit({ type: "token_speed", stage: "review", engineId: engine.id, ...sample }),
      config,
      secrets,
      systemPrompt: appendCustomReviewPrompt(
        REVIEW_SYSTEM_PROMPT,
        config.mr?.custom_prompt,
      ),
      userPrompt,
      jsonSchema: buildReviewResponseSchema(expectedHunks.size),
      timeoutMs,
      canonicalUrl: options.canonicalUrl,
      baseSha: options.baseSha,
      headSha: options.headSha,
      repoDir: options.repoDir,
      signal,
      env,
      cliRunnerOverride,
      fetchOverride,
    });

    lastModel = response.model;
    const validatedByHunk = validateReviewItems(response.parsed, expectedHunks, file);
    const continuingHunk = i + 1 < total ? batches[i + 1][0].hunk : null;
    const completedInBatch: ReviewHunkItem[] = [];

    for (const row of batch) {
      const item = validatedByHunk.get(row.hunk)!;
      const list = partsByHunk.get(row.hunk) ?? [];
      list.push(item);
      partsByHunk.set(row.hunk, list);
      if (row.hunk !== continuingHunk) {
        partsByHunk.delete(row.hunk);
        completedInBatch.push(mergePartResults(list));
      }
    }

    completeItems.push(...completedInBatch);
    emit({
      type: "engine_batch",
      engineId: engine.id,
      engineName: engine.name,
      model: lastModel,
      items: completedInBatch,
      done,
      total,
      context: contextMeta,
    });
  }

  return {
    engineId: engine.id,
    engineName: engine.name,
    engineKind: engine.kind,
    model: lastModel,
    items: completeItems,
    context: contextMeta,
    durationMs: Date.now() - startedAt,
    updatedAt: Date.now(),
  };
}

export async function runSynthesis(options: {
  synthesizer: ResolvedReviewEngine;
  file: MrFileDiff;
  hunks: readonly ParsedPatchHunk[];
  succeededEngines: readonly EngineReviewResult[];
  inputsHash: string;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  canonicalUrl?: string;
  baseSha?: string;
  headSha?: string;
  repoDir?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  cliRunnerOverride?: CliRunnerOverride;
  fetchOverride?: ReviewFetchLike;
  env?: NodeJS.ProcessEnv;
  emit: (event: ReviewStreamEvent) => void;
}): Promise<SynthesizedReviewResult> {
  const {
    synthesizer,
    file,
    hunks,
    succeededEngines,
    inputsHash,
    config,
    secrets,
    timeoutMs,
    signal,
    cliRunnerOverride,
    fetchOverride,
    env,
  } = options;

  const batches = buildSynthesisBatches(file.path, hunks, succeededEngines);
  const allItems: ReviewHunkItem[] = [];
  let lastModel = synthesizer.candidateModels[0] ?? synthesizer.model ?? "";

  for (const [index, batch] of batches.entries()) {
    throwIfAborted(signal);
    const expectedHunks = new Set(batch.map((h) => h.hunk));
    const userPrompt = JSON.stringify({
      path: file.path,
      status: file.status,
      hunks: batch,
    });
    const response = await invokeReviewEngine({
      reviewStage: "synthesis",
      reviewScope: { path: file.path, batch: index + 1, batches: batches.length },
      engine: synthesizer,
      onTokenSpeed: (sample) => options.emit({ type: "token_speed", stage: "synthesis", engineId: synthesizer.id, ...sample }),
      config,
      secrets,
      systemPrompt: appendCustomReviewPrompt(
        SYNTHESIS_SYSTEM_PROMPT,
        config.mr?.custom_prompt,
      ),
      userPrompt,
      jsonSchema: buildSynthesisResponseSchema(),
      timeoutMs,
      canonicalUrl: options.canonicalUrl,
      baseSha: options.baseSha,
      headSha: options.headSha,
      repoDir: options.repoDir,
      signal,
      env,
      cliRunnerOverride,
      fetchOverride,
    });
    lastModel = response.model;
    const validated = validateSynthesisItems(response.parsed, expectedHunks, file);
    const inputFindings: SynthesisInputFindingRef[] = [];
    for (const row of batch) {
      for (const f of row.findings) {
        if (f.findingId && f.risk !== "none") {
          inputFindings.push({
            findingId: f.findingId,
            engineName: f.engineName,
            item: {
              hunk: row.hunk,
              ...(f.side ? { side: f.side } : {}),
              ...(f.oldLine !== undefined ? { oldLine: f.oldLine } : {}),
              ...(f.newLine !== undefined ? { newLine: f.newLine } : {}),
              ...(f.endOldLine !== undefined ? { endOldLine: f.endOldLine } : {}),
              ...(f.endNewLine !== undefined ? { endNewLine: f.endNewLine } : {}),
              ...(f.codeSnippet !== undefined ? { codeSnippet: f.codeSnippet } : {}),
              ...(f.title ? { title: f.title } : {}),
              risk: f.risk,
              reason: f.reason,
              suggestion: f.suggestion,
            },
          });
        }
      }
    }
    allItems.push(
      ...reconcileSynthesisFindings({
        emitted: validated,
        inputFindings,
      }),
    );
  }

  return {
    synthesizerEngineId: synthesizer.id,
    synthesizerName: synthesizer.name,
    model: lastModel,
    items: allItems,
    inputsHash,
    updatedAt: Date.now(),
  };
}

export async function executeSingleFileEngine(params: {
  engine: ResolvedReviewEngine;
  options: ReviewMrFileOptions;
  isLfs: boolean;
  timeoutMs: number;
  ensureContextAndBatches: () => Promise<{
    contextMeta: EngineReviewContextMeta;
    batches: HunkBatchItem[][];
  }>;
  getSharedContextMeta: () => EngineReviewContextMeta | undefined;
  setSharedContextMeta: (meta: EngineReviewContextMeta) => void;
  resultsByEngineId: Map<string, EngineReviewResult>;
  pushEvent: (ev: ReviewStreamEvent) => void;
}): Promise<{ ok: boolean; abortedError?: unknown }> {
  const {
    engine,
    options,
    isLfs,
    timeoutMs,
    ensureContextAndBatches,
    getSharedContextMeta,
    setSharedContextMeta,
    resultsByEngineId,
    pushEvent,
  } = params;
  let emittedEngineError = false;
  try {
    let result: EngineReviewResult;
    if (isCodeRabbitPluginEngine(engine)) {
      const pluginResults = await runCodeRabbitMrReview({
        canonicalUrl: options.canonicalUrl,
        baseSha: options.baseSha,
        headSha: options.headSha,
        files: [options.file],
        changedPaths: collectMrChangedPaths([options.file]),
        repoDir: options.repoDir,
        config: options.config,
        auth: options.auth,
        sourceBranch: options.sourceBranch,
        targetBranch: options.targetBranch,
        env: options.env,
        signal: options.signal,
        store: options.store,
        fingerprintsByPath: new Map([
          [options.file.path, { fingerprint: options.fingerprint, isLfs }],
        ]),
        cliRunnerOverride: options.cliRunnerOverride,
        onEvent: (ev) => {
          if (ev.type === "engine_error") emittedEngineError = true;
          pushEvent(ev);
        },
      });
      result = pluginResults[0] ?? {
        engineId: engine.id,
        engineName: engine.name,
        engineKind: engine.kind,
        model: engine.candidateModels[0] ?? engine.model ?? "coderabbit-cli",
        items: [],
        context: { mode: "coderabbit-cli", complete: true },
        updatedAt: Date.now(),
      };
    } else {
      const { contextMeta, batches } = await ensureContextAndBatches();
      setSharedContextMeta(contextMeta);
      result = await runSingleEngineFileReview({
        engine,
        file: options.file,
        batches,
        contextMeta,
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
        emit: pushEvent,
      });
      options.store?.saveEngineReview({
        canonicalUrl: options.canonicalUrl,
        path: options.file.path,
        fingerprint: options.fingerprint,
        isLfs,
        promptHash: engineCacheFields(options.config, engine, computeMrCustomPromptHash(options.config.mr?.custom_prompt)).promptHash,
        result,
      });
    }
    resultsByEngineId.set(engine.id, result);
    pushEvent({ type: "engine_done", engineId: engine.id, result });
    return { ok: true };
  } catch (error) {
    if (isAbortError(error)) {
      return { ok: false, abortedError: error };
    }
    const msg = error instanceof Error ? error.message : String(error);
    const sharedContextMeta = getSharedContextMeta();
    resultsByEngineId.set(engine.id, {
      engineId: engine.id,
      engineName: engine.name,
      engineKind: engine.kind,
      model: engine.candidateModels[0] ?? engine.model ?? "",
      items: [],
      ...(sharedContextMeta ? { context: sharedContextMeta } : {}),
      error: msg,
      updatedAt: Date.now(),
    });
    if (!emittedEngineError) {
      pushEvent({
        type: "engine_error",
        engineId: engine.id,
        engineName: engine.name,
        error: msg,
      });
    }
    return { ok: false };
  }
}
