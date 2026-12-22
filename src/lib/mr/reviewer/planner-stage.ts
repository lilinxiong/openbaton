import { resolvePlannerPrompt } from "../planner/prompt.js";
import { createHash } from "node:crypto";
import { snapshotText } from "../../agent/snapshot.js";
import { computeFileFingerprint } from "../fingerprint.js";
import { invokeReviewEngine } from "../engines.js";
import { resolveL1TriageEngine } from "../funnel.js";
import { runReviewPlanner, type ReviewPlan } from "../planner/index.js";
import type { FileTriageEntry, MrFunnelConfig } from "../types.js";
import { AsyncEventQueue, isAbortError, throwIfAborted } from "./helpers.js";
import type { ReviewableMrFile, ReviewMrOptions, ReviewStreamEvent } from "./types.js";
import { HOLISTIC_CLUSTER_DIFF_BUDGET } from "./types.js";

export async function* runPlannerStage(params: {
  options: ReviewMrOptions;
  funnelConfig: MrFunnelConfig;
  reviewables: readonly ReviewableMrFile[];
  triages?: readonly FileTriageEntry[];
  emitEvent: (event: ReviewStreamEvent) => Promise<void>;
}): AsyncGenerator<ReviewStreamEvent, ReviewPlan | undefined, void> {
  const { options, funnelConfig, reviewables, emitEvent } = params;
  if (!funnelConfig.planner_enabled || reviewables.length === 0) return undefined;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const activity = new AsyncEventQueue<ReviewStreamEvent>();
  let trailing: ReturnType<typeof setTimeout> | undefined;
  const finishActivity = () => {
    clearTimeout(trailing);
    activity.finish();
  };
  signal.addEventListener("abort", finishActivity, { once: true });
  let lastEventAt = 0;
  let lastResponseAt: number | undefined;
  let outputChars = 0;
  let outputBytes = 0;
  let firstOutputAt: number | undefined;
  let latestOutputAt: number | undefined;
  let measuredTokens: number | undefined;
  const speed = () => {
    if (firstOutputAt === undefined || latestOutputAt === undefined) return null;
    const elapsed = latestOutputAt - firstOutputAt;
    const rate = (measuredTokens ?? outputBytes / 4) * 1_000 / elapsed;
    return elapsed >= 100 && Number.isFinite(rate) && rate > 0 && rate <= 10_000
      ? Math.round(rate) || null : null;
  };
  let phase: "waiting" | "generating" | "validating" = "waiting";
  const flush = () => {
    clearTimeout(trailing);
    trailing = undefined;
    if (signal.aborted) return;
    lastEventAt = Date.now();
    activity.push({ type: "planner_activity", phase, outputChars, lastResponseAt,
      outputTokensPerSecond: speed(), outputSpeedEstimated: measuredTokens === undefined });
  };
  const report = () => {
    if (signal.aborted || trailing) return;
    const delay = lastEventAt + 1_000 - Date.now();
    if (delay <= 0) flush();
    else trailing = setTimeout(flush, delay);
  };
  const setPhase = (next: typeof phase) => {
    phase = next;
    flush();
  };
  const onActivity = () => {
    lastResponseAt = Date.now();
    report();
  };
  const onTextChunk = (chunk: string) => {
    if (!chunk) return;
    outputChars += chunk.length;
    outputBytes += Buffer.byteLength(chunk);
    latestOutputAt = performance.now();
    firstOutputAt ??= latestOutputAt;
    lastResponseAt = Date.now();
    if (phase !== "generating") setPhase("generating");
    else report();
  };
  const resetOutput = () => {
    outputChars = 0;
    outputBytes = 0;
    firstOutputAt = undefined;
    latestOutputAt = undefined;
    measuredTokens = undefined;
    lastResponseAt = undefined;
    setPhase("waiting");
  };
  const onOutputUsage = (outputTokens: number, reasoningTokens = 0) => {
    if (!Number.isFinite(outputTokens) || !Number.isFinite(reasoningTokens) || reasoningTokens < 0) return;
    const tokens = outputTokens - reasoningTokens;
    if (firstOutputAt === undefined || latestOutputAt === firstOutputAt || !Number.isFinite(tokens) || tokens <= 0) return;
    measuredTokens = tokens;
    latestOutputAt = performance.now();
    report();
  };
  try {
    throwIfAborted(options.signal);
    const providerId = funnelConfig.planner_provider_id?.trim();
    const model = funnelConfig.planner_model?.trim();
    if (!providerId || !model) throw new Error("Review planner requires an explicit provider and model");
    const start: ReviewStreamEvent = { type: "planner_start", totalFiles: reviewables.length, providerId, model };
    await emitEvent(start);
    yield start;

    const resolved = resolveL1TriageEngine({
      canonicalUrl: options.canonicalUrl,
      repoDir: options.repoDir,
      config: options.config,
      secrets: options.secrets,
      funnelConfig: { ...funnelConfig, l1_enabled: true, l1_provider_id: providerId, l1_model: model },
    });
    if (!resolved.engine) throw new Error(resolved.error ?? "Review planner provider unavailable");
    if (resolved.model !== model) throw new Error("Review planner provider did not resolve the requested model");
    const triageByPath = new Map(params.triages?.map(t => [t.path, t]) ?? []);
    const engine = resolved.engine;
    const planningPrompt = resolvePlannerPrompt(funnelConfig.planner_custom_prompt);
    const cacheScope = createHash("sha256").update(JSON.stringify([
      options.canonicalUrl, providerId, model, planningPrompt,
      engine.kind, engine.protocol, engine.baseUrl, engine.cli, engine.command, engine.args,
      engine.providerId ? options.config.providers?.[engine.providerId]?.agent_runtime : undefined,
    ])).digest("hex");
    const pending = runReviewPlanner({
      files: reviewables.map(item => {
        const triage = triageByPath.get(item.file.path) ?? options.store?.getFileTriage(options.canonicalUrl, item.file.path, item.fingerprint);
        return { path: item.file.path, fingerprint: item.fingerprint, summary: triage?.summary, semantic: triage?.semantic,
          priority: triage?.priority, status: item.file.status, plus: item.file.plus, minus: item.file.minus,
          estimatedTokens: Math.ceil(item.patchBytes / 4) };
      }),
      snapshotHead: JSON.stringify([options.baseSha, options.headSha, Boolean(options.repoDir)]),
      validateContext: async path => (await snapshotText(options, path, 1)) !== undefined,
      contextFiles: options.files.map(file => file.path),
      contextFingerprints: Object.fromEntries(options.files.map(file => [file.path, computeFileFingerprint(options.canonicalUrl, file)])),
      planningPrompt,
      budgetTokens: HOLISTIC_CLUSTER_DIFF_BUDGET / 4,
      cacheScope,
      cache: options.store ? {
        get: hash => options.store!.getReviewPlan(options.canonicalUrl, hash),
        getPrevious: () => options.store!.getLatestReviewPlan(options.canonicalUrl, cacheScope),
        set: (_, plan) => options.store!.saveReviewPlan(options.canonicalUrl, {
          ...plan, revision: { headSha: options.headSha, baseSha: options.baseSha },
        }),
      } : undefined,
      forceRefresh: options.forceRefresh,
      signal,
      onValidating: () => setPhase("validating"),
      invoke: async request => {
        resetOutput();
        const response = await invokeReviewEngine({
          engine, strictModel: true, config: options.config, secrets: options.secrets,
          systemPrompt: request.systemPrompt,
          userPrompt: request.prompt, jsonSchema: request.schema,
          disableTimeouts: true, onActivity, onTextChunk, onOutputUsage, onAttemptStart: () => {
            if (outputChars > 0 || lastResponseAt !== undefined) resetOutput();
          }, canonicalUrl: options.canonicalUrl, repoDir: options.repoDir,
          baseSha: options.baseSha, headSha: options.headSha, outputMode: "json", signal: request.signal,
          env: options.env, cliRunnerOverride: options.cliRunnerOverride, fetchOverride: options.fetchOverride,
        });
        if (outputChars === 0 && response.rawText) onTextChunk(response.rawText);
        if (measuredTokens === undefined && firstOutputAt !== undefined && latestOutputAt !== firstOutputAt) {
          latestOutputAt = performance.now();
        }
        return response.parsed;
      },
    });
    // Attach rejection handling immediately while the generator streams activity.
    const outcome = pending.then(plan => ({ plan }), error => ({ error })).finally(() => {
      if (trailing) flush();
      finishActivity();
    });
    for await (const event of activity) {
      signal.throwIfAborted();
      await emitEvent(event);
      yield event;
    }
    signal.throwIfAborted();
    const result = await outcome;
    if ("error" in result) throw result.error;
    signal.throwIfAborted();
    const plan = result.plan;
    const done: ReviewStreamEvent = { type: "planner_done", plan: { inputHash: plan.inputHash, tasks: plan.tasks } };
    await emitEvent(done);
    yield done;
    return plan;
  } catch (error) {
    throwIfAborted(options.signal);
    if (isAbortError(error)) throw error;
    const event: ReviewStreamEvent = { type: "planner_error", error: error instanceof Error ? error.message : String(error) };
    await emitEvent(event);
    yield event;
    throw error;
  } finally {
    signal.removeEventListener("abort", finishActivity);
    controller.abort();
    finishActivity();
  }
}
