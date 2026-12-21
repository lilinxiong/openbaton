import { useEffect, useState } from "preact/hooks";
import type { TranslateFn, UiUpdateJob, UpdateStage, UpdateStageEntry } from "../../types";

export type StepVisualState = "pending" | "running" | "done" | "failed" | "skipped";

const BASE_WORK_STAGES: readonly UpdateStage[] = ["checking", "installing", "syncing"];
const ALL_WORK_STAGES: readonly UpdateStage[] = ["checking", "installing", "syncing", "refreshing_app"];

export function stageLabel(stage: UpdateStage, t: TranslateFn): string {
  switch (stage) {
    case "checking":
      return t("updateStageChecking");
    case "installing":
      return t("updateStageInstalling");
    case "syncing":
      return t("updateStageSyncing");
    case "refreshing_app":
      return t("updateStageRefreshingApp");
    case "completed":
      return t("updateStageCompleted");
    case "failed":
      return t("updateStageFailed");
  }
}

export function formatElapsed(startedAt: string | undefined, nowMs: number): string {
  if (!startedAt) return "00:00";
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return "00:00";
  const totalSec = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function resolveSteps(job: UiUpdateJob | null): UpdateStage[] {
  const hasRefreshingApp = Boolean(
    job?.stages?.some((entry) => entry.stage === "refreshing_app") ||
      job?.stage === "refreshing_app",
  );
  return hasRefreshingApp
    ? [...ALL_WORK_STAGES, "completed"]
    : [...BASE_WORK_STAGES, "completed"];
}

function resolveStepState(
  step: UpdateStage,
  job: UiUpdateJob | null,
  stageMap: Map<UpdateStage, UpdateStageEntry>,
): StepVisualState {
  if (step === "completed") {
    return job?.status === "completed" ? "done" : "pending";
  }
  const entry = stageMap.get(step);
  if (entry) {
    if (entry.status === "completed") return "done";
    return entry.status;
  }
  if (!job) return "pending";
  // Fallback when talking to a payload without `stages`.
  if (!job.stages || job.stages.length === 0) {
    if (job.status === "completed") return "done";
    const order = ALL_WORK_STAGES;
    const stepIdx = order.indexOf(step);
    const activeIdx = order.indexOf(job.stage);
    if (stepIdx !== -1 && activeIdx !== -1) {
      if (stepIdx < activeIdx) return "done";
      if (stepIdx === activeIdx) return job.status === "failed" ? "failed" : "running";
    }
  }
  return "pending";
}

function stepMetaText(
  state: StepVisualState,
  entry: UpdateStageEntry | undefined,
  t: TranslateFn,
  nowMs?: number,
): string | null {
  if (state === "running" && nowMs !== undefined && entry?.startedAt) {
    return formatElapsed(entry.startedAt, nowMs);
  }
  if (state === "skipped") return t("updateStageSkipped");
  if (state === "pending") return t("updateStepPending");
  if (state === "failed") return t("updateStageFailed");
  if (state === "done" && entry?.startedAt && entry.finishedAt) {
    const startMs = Date.parse(entry.startedAt);
    const endMs = Date.parse(entry.finishedAt);
    if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs) {
      const secs = Math.floor((endMs - startMs) / 1000);
      return secs > 0 ? `${secs}s` : "<1s";
    }
  }
  return null;
}

export function UpdateStepper({
  job,
  t,
  nowMs,
}: {
  job: UiUpdateJob | null;
  t: TranslateFn;
  nowMs?: number;
}) {
  const steps = resolveSteps(job);
  const stageMap = new Map<UpdateStage, UpdateStageEntry>();
  if (job?.stages) {
    for (const entry of job.stages) {
      stageMap.set(entry.stage, entry);
    }
  }

  return (
    <ol class="update-stepper" aria-label={t("updateStepperLabel")}>
      {steps.map((step) => {
        const entry = stageMap.get(step);
        const state = resolveStepState(step, job, stageMap);
        const meta = stepMetaText(state, entry, t, nowMs);
        return (
          <li
            key={step}
            class={`update-step is-${state}`}
            aria-current={state === "running" ? "step" : undefined}
          >
            <div class="update-step-indicator" aria-hidden="true">
              {state === "running" ? (
                <span class="update-step-spinner" />
              ) : state === "done" ? (
                "✓"
              ) : state === "failed" ? (
                "✕"
              ) : state === "skipped" ? (
                "−"
              ) : null}
            </div>
            <div class="update-step-content">
              <span class="update-step-label">{stageLabel(step, t)}</span>
              {meta && <span class="update-step-meta mono">{meta}</span>}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function UpdateProgressBox({
  job,
  t,
}: {
  job: UiUpdateJob | null;
  t: TranslateFn;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [job?.id, job?.startedAt]);

  const activeStage = job?.stage || "checking";
  const stageStartedAt =
    job?.stageStartedAt ||
    job?.stages?.find((entry) => entry.stage === activeStage && entry.status === "running")?.startedAt ||
    job?.startedAt;
  const elapsedText = formatElapsed(job?.startedAt, nowMs);
  const stageElapsedText = formatElapsed(stageStartedAt, nowMs);
  const showStageElapsed = Boolean(stageStartedAt && job?.startedAt && stageStartedAt !== job.startedAt);
  const latestLog =
    job && job.logs.length > 0
      ? job.logs[job.logs.length - 1]
      : job?.message || t("updateUpdatingBtn");

  return (
    <div class="update-progress-box" role="status" aria-live="polite">
      <div class="update-progress-header">
        <div class="update-progress-title">
          <span class="badge custom">{stageLabel(activeStage, t)}</span>
          <span class="update-progress-msg">{job?.message || t("updateUpdatingBtn")}</span>
        </div>
        <div class="update-progress-timers mono">
          <span>{t("updateElapsed", { time: elapsedText })}</span>
          {showStageElapsed && (
            <span class="update-progress-stage-timer">
              {t("updateStageElapsed", { time: stageElapsedText })}
            </span>
          )}
        </div>
      </div>

      <UpdateStepper job={job} t={t} nowMs={nowMs} />

      <div class="update-progress-bar" aria-hidden="true">
        <div class="update-progress-bar-fill" />
      </div>

      {latestLog && (
        <div class="update-progress-latest">
          <span class="update-progress-latest-label">{t("updateLatestLog")}</span>
          <code class="update-progress-latest-text mono" title={latestLog}>
            {latestLog}
          </code>
        </div>
      )}

      <div class="update-progress-hint">{t("updateBackgroundHint")}</div>
    </div>
  );
}
