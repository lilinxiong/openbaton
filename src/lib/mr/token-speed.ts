import { randomUUID } from "node:crypto";
import type { ReviewTraceScope } from "../trace/review-title.js";

export interface ToolActivity {
  count: number;
  elapsedMs: number;
  active: { id: string; name: string; startedAt: number }[];
  last?: { name: string; durationMs: number; failed: boolean };
}

export interface TokenSpeedSample {
  tools?: ToolActivity;
  callId: string;
  traceId?: string;
  taskTitle?: string;
  reviewScope?: ReviewTraceScope;
  agentPhase?: import("../agent/types.js").AgentActivityPhase;
  outputTokens?: number;
  reasoningTokens?: number;
  outputTokensPerSecond: number | null;
  outputSpeedEstimated: boolean;
  done: boolean;
}

export function createTokenSpeedMeter(report: (sample: TokenSpeedSample) => void, reviewScope?: ReviewTraceScope) {
  let taskTitle: string | undefined;
  const callId = randomUUID();
  let traceId: string | undefined;
  let tools: ToolActivity | undefined;
  let agentPhase: TokenSpeedSample["agentPhase"];
  let usage: Pick<TokenSpeedSample, "outputTokens" | "reasoningTokens"> = {};
  let bytes = 0;
  let first: number | undefined;
  let latest: number | undefined;
  let measured: number | undefined;
  let lastEmitAt = -Infinity;
  let previousRate: number | null = null;
  let previousEstimated = true;
  const emit = (done = false, force = false) => {
    const elapsed = first === undefined || latest === undefined ? 0 : latest - first;
    const rate = (measured ?? bytes / 4) * 1_000 / elapsed;
    const outputTokensPerSecond = elapsed >= 100 && Number.isFinite(rate) && rate > 0 && rate <= 10_000
      ? Math.round(rate) || null : null;
    const outputSpeedEstimated = measured === undefined;
    const now = performance.now();
    if (!done && !force && now - lastEmitAt < 750
      && !(previousRate === null && outputTokensPerSecond !== null)
      && previousEstimated === outputSpeedEstimated) return;
    lastEmitAt = now;
    previousRate = outputTokensPerSecond;
    previousEstimated = outputSpeedEstimated;
    report({
      callId,
      ...(reviewScope ? { reviewScope } : {}),
      ...(taskTitle ? { taskTitle } : {}),
      ...(traceId ? { traceId } : {}),
      agentPhase,
      ...usage,
      ...(tools ? { tools } : {}),
      outputTokensPerSecond,
      outputSpeedEstimated,
      done,
    });
  };
  return {
    callId,
    setTaskTitle(title: string) {
      const next = title.trim();
      if (!next || next === taskTitle) return;
      taskTitle = next;
      emit(false, true);
    },
    bindTrace(id: string) {
      if (!id || traceId === id) return;
      traceId = id;
      emit(false, true);
    },
    toolActivity(activity: ToolActivity) {
      tools = activity;
      emit(false, true);
    },
    agentActivity(phase: NonNullable<TokenSpeedSample["agentPhase"]>) {
      if (phase === agentPhase) return;
      agentPhase = phase;
      emit(false, true);
    },
    reset() {
      taskTitle = undefined;
      agentPhase = undefined;
      usage = {};
      tools = undefined;
      bytes = 0;
      first = latest = measured = undefined;
      emit(false, true);
    },
    text(chunk: string) {
      if (!chunk) return;
      bytes += Buffer.byteLength(chunk);
      latest = performance.now();
      first ??= latest;
      emit();
    },
    usage(outputTokens: number, reasoningTokens?: number) {
      if (!Number.isFinite(outputTokens) || outputTokens < 0) return;
      usage = { outputTokens, reasoningTokens };
      const tokens = outputTokens - (reasoningTokens ?? 0);
      if (!Number.isFinite(outputTokens) || !Number.isFinite(reasoningTokens ?? 0)
        || (reasoningTokens ?? 0) < 0 || first === undefined || latest === first || tokens <= 0) return;
      measured = tokens;
      latest = performance.now();
      emit();
    },
    finish() {
      if (measured === undefined && first !== undefined && latest !== first) latest = performance.now();
      emit(true);
    },
  };
}
