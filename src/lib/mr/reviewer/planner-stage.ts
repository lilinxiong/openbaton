import { reviewRef } from "../../trace/review-title.js";
import { startTrace } from "../../trace/index.js";
import type { ToolActivity } from "../token-speed.js";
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
  // The SDK can finish successfully before the plan is validated and saved.
  // Keep a separate parent run so that both outcomes remain inspectable.
  const trace = startTrace({
    reviewRef: reviewRef(options.canonicalUrl), provider: funnelConfig.planner_provider_id?.trim(),
    runtime: "workflow", stage: "planner", model: funnelConfig.planner_model?.trim(),
    engineId: funnelConfig.planner_provider_id?.trim(), headSha: options.headSha, baseSha: options.baseSha,
    totalFiles: reviewables.length,
  }, options.env, typeof options.secrets === "object" && options.secrets && "engineApiKeys" in options.secrets
    ? Object.values(options.secrets.engineApiKeys) : []);
  const traceId = trace.id || undefined;
  trace.event("plan.start", { totalFiles: reviewables.length });
  let attempt = 0;
  let step = "setup";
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
  let tools: ToolActivity | undefined;
  let outputChars = 0;
  let outputTokensPerSecond: number | null = null;
  let outputSpeedEstimated = true;
  let outputTokens: number | undefined;
  let reasoningTokens: number | undefined;
  let phase: "waiting" | "reasoning" | "generating" | "validating" = "waiting";
  const flush = () => {
    clearTimeout(trailing);
    trailing = undefined;
    if (signal.aborted) return;
    lastEventAt = Date.now();
    trace.event("plan.activity", { phase, outputChars, outputTokens, reasoningTokens });
    activity.push({ type: "planner_activity", phase, outputChars, lastResponseAt, ...(tools ? { tools } : {}),
      outputTokensPerSecond, outputSpeedEstimated, outputTokens, reasoningTokens });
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
    lastResponseAt = Date.now();
    if (phase !== "generating") setPhase("generating");
    else report();
  };
  const resetOutput = () => {
    tools = undefined;
    outputChars = 0;
    outputTokens = reasoningTokens = undefined;
    outputTokensPerSecond = null;
    outputSpeedEstimated = true;
    lastResponseAt = undefined;
    setPhase("waiting");
  };
  try {
    throwIfAborted(options.signal);
    const providerId = funnelConfig.planner_provider_id?.trim();
    const model = funnelConfig.planner_model?.trim();
    if (!providerId || !model) throw new Error("Review planner requires an explicit provider and model");
    const start: ReviewStreamEvent = { type: "planner_start", traceId, totalFiles: reviewables.length, providerId, model };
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
      recoverDraft: true,
      onDiagnostic: diagnostic => {
        const failed = diagnostic.kind === "validation-error";
        trace.event(failed ? "plan.invalid" : diagnostic.kind === "incremental-fallback" ? "plan.fallback" : "plan.repair", { ...diagnostic, failed });
      },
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
        get: hash => {
          const cached = options.store!.getReviewPlan(options.canonicalUrl, hash);
          trace.event("plan.cache", { status: cached ? "hit" : "miss" });
          return cached;
        },
        getPrevious: () => options.store!.getLatestReviewPlan(options.canonicalUrl, cacheScope),
        set: (_, plan) => {
          step = "saving";
          trace.event("plan.validated", { taskCount: plan.tasks.length });
          options.store!.saveReviewPlan(options.canonicalUrl, {
            ...plan, revision: { headSha: options.headSha, baseSha: options.baseSha },
          });
          trace.event("plan.saved", { taskCount: plan.tasks.length });
        },
      } : undefined,
      forceRefresh: options.forceRefresh,
      signal,
      onValidating: () => { step = "validating"; setPhase("validating"); },
      invoke: async request => {
        step = "invoking";
        trace.event("plan.invoke", { attempt: ++attempt });
        resetOutput();
        const response = await invokeReviewEngine({
          reviewStage: "planner", parentTraceId: traceId,
          onSdkTrace: (childId, runtime) => trace.event("plan.sdk", { traceId: childId, runtime }),
          engine, strictModel: true, config: options.config, secrets: options.secrets,
          systemPrompt: request.systemPrompt,
          userPrompt: request.prompt, jsonSchema: request.schema,
          disableTimeouts: true, onActivity, onTextChunk, onTokenSpeed: sample => {
            outputTokensPerSecond = sample.outputTokensPerSecond;
            outputSpeedEstimated = sample.outputSpeedEstimated;
            outputTokens = sample.outputTokens;
            reasoningTokens = sample.reasoningTokens;
            if (sample.agentPhase && phase !== sample.agentPhase && phase !== "validating") {
              lastResponseAt = Date.now();
              setPhase(sample.agentPhase);
            } else if (sample.done && outputTokens !== undefined) flush();
            if (sample.tools !== tools) {
              tools = sample.tools;
              flush();
            } else if (outputTokensPerSecond !== null && !sample.done) {
              report();
            }
          }, onAttemptStart: () => {
            if (outputChars > 0 || lastResponseAt !== undefined) resetOutput();
          }, canonicalUrl: options.canonicalUrl, repoDir: options.repoDir,
          baseSha: options.baseSha, headSha: options.headSha, outputMode: "json", signal: request.signal,
          env: options.env, cliRunnerOverride: options.cliRunnerOverride, fetchOverride: options.fetchOverride,
        });
        if (outputChars === 0 && response.rawText) onTextChunk(response.rawText);
        step = "validating";
        if (outputTokens !== undefined) trace.event("usage", { output_tokens: outputTokens, reasoning_output_tokens: reasoningTokens });
        const draft = response.parsed as { tasks?: unknown[] } | undefined;
        trace.event("plan.response", { outputChars, taskCount: Array.isArray(draft?.tasks) ? draft.tasks.length : undefined });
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
    const done: ReviewStreamEvent = { type: "planner_done", traceId, plan: { inputHash: plan.inputHash, tasks: plan.tasks } };
    await emitEvent(done);
    trace.event("plan.ready", { taskCount: plan.tasks.length });
    trace.finish("success", { taskCount: plan.tasks.length });
    yield done;
    return plan;
  } catch (error) {
    throwIfAborted(options.signal);
    if (isAbortError(error)) throw error;
    const event: ReviewStreamEvent = { type: "planner_error", traceId, error: error instanceof Error ? error.message : String(error) };
    trace.event("plan.error", { failed: true, phase: step, error: event.error });
    trace.finish("error", { phase: step, error: event.error });
    await emitEvent(event);
    yield event;
    throw error;
  } finally {
    trace.finish("cancelled", { phase: step });
    signal.removeEventListener("abort", finishActivity);
    controller.abort();
    finishActivity();
  }
}
