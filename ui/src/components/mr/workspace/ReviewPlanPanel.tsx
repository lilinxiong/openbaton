/** @jsxImportSource preact */
import type { ReviewStreamEvent, TranslateFn } from "../../../types";
import type { ReviewPlan } from "../../../types/mr-stream";

type PlanState =
  | Extract<ReviewStreamEvent, { type: "planner_start" | "planner_error" }>
  | { type: "planner_done"; plan: ReviewPlan; active: Record<string, string>; synthesis?: string }
  | null;

export type ReviewPlanState = PlanState;

export function nextReviewPlan(state: PlanState, event: ReviewStreamEvent): PlanState {
  switch (event.type) {
    case "planner_start":
    case "planner_error":
      return event;
    case "planner_done":
      return { ...event, active: {} };
    case "cancelled":
    case "error":
    case "done":
      return state?.type === "planner_done" ? { ...state, active: {}, synthesis: undefined }
        : state?.type === "planner_start" ? null : state;
  }
  if (state?.type !== "planner_done") return state;
  switch (event.type) {
    case "engine_progress":
      if (event.taskId && state.active[event.engineId] !== event.taskId) {
        return { ...state, active: { ...state.active, [event.engineId]: event.taskId } };
      }
      break;
    case "engine_done":
    case "engine_error":
    case "engine_skipped": {
      const active = { ...state.active };
      delete active[event.engineId];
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

export function ReviewPlanPanel({ state, t, covered, onSelect }: {
  state: PlanState;
  t: TranslateFn;
  covered: (path: string) => boolean;
  onSelect: (path: string) => void;
}) {
  if (!state) return null;
  if (state.type === "planner_start") {
    return <div class="field-hint" role="status">{t("plannerRunning", {
      count: state.totalFiles, provider: state.providerId, model: state.model,
    })}</div>;
  }
  if (state.type === "planner_error") {
    return <div class="notice warning" role="alert">{t("plannerError", { error: state.error })}</div>;
  }
  const tasks = state.plan.tasks;
  const active = new Set(Object.values(state.active));
  return (
    <details class="mr-funnel-inspector" id="mr-review-plan">
      <summary style={{ cursor: "pointer" }}>{t("plannerBatches", { count: tasks.length })}</summary>
      <div style={{ maxHeight: "36vh", overflowY: "auto", overflowWrap: "anywhere" }}>
        {tasks.map(task => {
          const done = task.primaryPaths.filter(covered).length;
          return (
            <details key={task.id} style={{ paddingBlock: "6px" }}>
              <summary style={{ cursor: "pointer" }}>
                <strong>{task.id} · {task.title}</strong> · {done}/{task.primaryPaths.length}
                {active.has(task.id) && done < task.primaryPaths.length && " · " + t("plannerActive")}
                {state.synthesis === task.id && " · " + t("plannerSynthesis")}
              </summary>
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
              <div><strong>{t("plannerDeps")}</strong> · {task.dependsOn.join(", ") || "—"}</div>
            </details>
          );
        })}
      </div>
    </details>
  );
}
