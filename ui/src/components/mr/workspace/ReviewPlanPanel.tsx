/** @jsxImportSource preact */
import { openTraceModal } from "../../TraceModalRouting";
import type { ReviewStreamEvent, TranslateFn } from "../../../types";
import { useEffect, useState } from "preact/hooks";
import { formatTokenSpeed, finishToolActivity, ToolActivityPanel } from "./TokenSpeedPanel";
import type { ReviewPlan, ToolActivity } from "../../../types/mr-stream";

type PlannerActivity = Extract<ReviewStreamEvent, { type: "planner_activity" }>;

type PlanState =
  | (Extract<ReviewStreamEvent, { type: "planner_start" }>
      & Pick<PlannerActivity, "phase" | "outputChars" | "outputTokens" | "reasoningTokens" | "outputTokensPerSecond" | "outputSpeedEstimated" | "tools">
      & { startedAt: number; lastActivityAt?: number })
  | (Extract<ReviewStreamEvent, { type: "planner_error" }> & { tools?: ToolActivity; outputTokens?: number; reasoningTokens?: number })
  | { type: "planner_done"; plan: ReviewPlan; active: Record<string, string[]>; synthesis?: string; tools?: ToolActivity; traceId?: string; outputTokens?: number; reasoningTokens?: number }
  | null;

export type ReviewPlanState = PlanState;

export function finishReviewPlan(state: PlanState): PlanState {
  if (state?.type === "planner_start") return null;
  if (state?.type !== "planner_done" || (!state.synthesis && !Object.keys(state.active).length)) return state;
  return { ...state, active: {}, synthesis: undefined };
}

export function nextReviewPlan(state: PlanState, event: ReviewStreamEvent): PlanState {
  switch (event.type) {
    case "planner_start":
      return { ...event, startedAt: Date.now() };
    case "planner_activity":
      if (state?.type !== "planner_start") return state;
      return {
        ...state,
        phase: event.phase ?? state.phase,
        outputTokens: event.phase === "waiting" ? event.outputTokens : event.outputTokens ?? state.outputTokens,
        reasoningTokens: event.phase === "waiting" ? event.reasoningTokens : event.reasoningTokens ?? state.reasoningTokens,
        tools: event.tools ?? state.tools,
        outputChars: event.outputChars ?? state.outputChars,
        outputTokensPerSecond: event.outputTokensPerSecond === undefined ? state.outputTokensPerSecond : event.outputTokensPerSecond,
        outputSpeedEstimated: event.outputSpeedEstimated ?? state.outputSpeedEstimated,
        lastActivityAt: event.phase === "waiting" ? event.lastResponseAt
          : event.lastResponseAt ?? (event.phase ? state.lastActivityAt : Date.now()),
      };
    case "planner_error":
      return { ...event, traceId: event.traceId ?? state?.traceId, tools: finishToolActivity(state?.tools), outputTokens: state?.outputTokens, reasoningTokens: state?.reasoningTokens };
    case "planner_done":
      return { ...event, traceId: event.traceId ?? state?.traceId, active: {}, tools: finishToolActivity(state?.tools), outputTokens: state?.outputTokens, reasoningTokens: state?.reasoningTokens };
    case "cancelled":
    case "error":
    case "done":
      return finishReviewPlan(state);
  }
  if (state?.type !== "planner_done") return state;
  switch (event.type) {
    case "engine_progress": {
      const tasks = state.active[event.engineId] ?? [];
      if (!event.taskId || tasks.includes(event.taskId)) return state;
      return { ...state, active: { ...state.active, [event.engineId]: [...tasks, event.taskId] } };
    }
    case "engine_task_done":
    case "engine_retry":
    case "engine_done":
    case "engine_error":
    case "engine_skipped": {
      const tasks = state.active[event.engineId];
      if (!tasks) return state;
      const remaining = event.type === "engine_task_done" ? tasks.filter(id => id !== event.taskId) : [];
      const active = { ...state.active };
      if (remaining.length) active[event.engineId] = remaining;
      else delete active[event.engineId];
      return { ...state, active };
    }
    case "synthesis_task":
      return { ...state, synthesis: event.taskId };
    case "synthesis_done":
    case "synthesis_error":
      return { ...state, synthesis: undefined };
  }
  return state;
}

export function ReviewPlanPanel({ state, t, covered, onSelect, onRetry }: {
  state: PlanState;
  t: TranslateFn;
  covered: (path: string) => boolean;
  onSelect: (path: string) => void;
  onRetry?: () => void;
}) {
  if (!state) return <div class="mr-funnel-inspector">{t("plannerWaitingEngine")}</div>;
  if (state.type === "planner_start") {
    return <div id="mr-review-plan" class="mr-funnel-inspector" role="status"><strong>{t("plannerLabel")}</strong>
      <div class="field-hint">{t("plannerRunning", {
      count: state.totalFiles, provider: state.providerId, model: state.model,
    })}</div>
      <div>{t(state.phase === "reasoning" ? "plannerReasoning" : state.phase === "generating" ? "plannerGenerating" : state.phase === "validating" ? "plannerValidating" : "plannerWaitingResponse")}</div>
      <progress style={{ width: "100%" }} aria-label={t("plannerLabel")} />
      {Boolean(state.outputChars) && <div class="field-hint">{t("plannerOutputChars", { count: state.outputChars ?? 0 })}</div>}
      <PlannerUsage state={state} t={t} />
      <div class="field-hint">{formatTokenSpeed(t, state.outputTokensPerSecond, state.outputSpeedEstimated) ?? t("plannerOutputSpeed", { count: "—" })}</div>
      {state.tools && <ToolActivityPanel tools={state.tools} t={t} />}
      {state.traceId && <TraceLink traceId={state.traceId} />}
      <PlannerElapsed key={state.startedAt} state={state} t={t} />
    </div>;
  }
  if (state.type === "planner_error") {
    return <div id="mr-review-plan" class="notice warning mr-planner-error" role="alert">
      <strong>{t("plannerLabel")}</strong>
      <div class="mr-planner-error-message">{state.error ? t("plannerError", { error: state.error }) : t("plannerMissingPlan") }</div>
      {state.tools && <ToolActivityPanel tools={state.tools} t={t} />}
      <PlannerUsage state={state} t={t} />
      {state.traceId && <TraceLink traceId={state.traceId} />}
      {onRetry && <button type="button" class="btn btn-sm" onClick={onRetry}>{t("plannerRetry")}</button>}
    </div>;
  }
  const tasks = state.plan.tasks;
  const active = new Set(Object.values(state.active).flat());
  const titles = new Map(tasks.map(task => [task.id, task.title]));
  return (
    <details class="mr-funnel-inspector" id="mr-review-plan" open>
      <summary style={{ cursor: "pointer" }}>{t("plannerBatches", { count: tasks.length })}</summary>
      {state.tools && <ToolActivityPanel tools={state.tools} t={t} />}
      <PlannerUsage state={state} t={t} />
      {state.traceId && <TraceLink traceId={state.traceId} />}
      <div style={{ maxHeight: "36vh", overflowY: "auto", overflowWrap: "anywhere" }}>
        {tasks.map(task => {
          const done = task.primaryPaths.filter(covered).length;
          return (
            <details key={task.id} style={{ paddingBlock: "6px" }}>
              <summary style={{ cursor: "pointer" }}>
                <strong>{task.title}</strong> · {done}/{task.primaryPaths.length}
                {active.has(task.id) && " · " + t("plannerActive")}
                {state.synthesis === task.id && " · " + t("plannerSynthesis")}
              </summary>
              <div class="field-hint mono">{task.id}</div>
              <div class="field-hint">{task.reason}</div>
              <strong>{t("plannerPrimary")}</strong>
              {task.primaryPaths.map(path => (
                <div key={path}>
                  <button type="button" class="btn btn-sm mono"
                    style={{ whiteSpace: "normal", textAlign: "left", maxWidth: "100%" }}
                    onClick={() => onSelect(path)}>{covered(path) ? "✓ " : ""}{path}</button>
                </div>
              ))}
              <div><strong>{t("plannerContext")}</strong> · {task.contextPaths.join(", ") || "—"}</div>
              <div><strong>{t("plannerDeps")}</strong> · {task.dependsOn.map(id => titles.get(id) ?? id).join(", ") || "—"}</div>
            </details>
          );
        })}
      </div>
    </details>
  );
}

function PlannerElapsed({ state, t }: {
  state: Extract<PlanState, { type: "planner_start" }>;
  t: TranslateFn;
}) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = (since: number) => Math.max(0, Math.floor((now - since) / 1000));
  return <div class="field-hint">
    {t("plannerElapsed", { seconds: seconds(state.startedAt) })}
    {state.lastActivityAt !== undefined && " · " + t("plannerLastActivity", { seconds: seconds(state.lastActivityAt) })}
  </div>;
}

function TraceLink({ traceId }: { traceId: string }) {
  return <button type="button" class="btn btn-sm" aria-haspopup="dialog" onClick={() => openTraceModal(traceId)}>Trace</button>;
}

function PlannerUsage({ state, t }: {
  state: { outputTokens?: number; reasoningTokens?: number };
  t: TranslateFn;
}) {
  if (state.outputTokens === undefined) return null;
  return <div class="field-hint">
    {t("plannerOutputTokens", { count: state.outputTokens })}
    {state.reasoningTokens !== undefined && " · " + t("plannerReasoningTokens", { count: state.reasoningTokens })}
  </div>;
}
