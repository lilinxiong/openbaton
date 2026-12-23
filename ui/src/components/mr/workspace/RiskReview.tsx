/** @jsxImportSource preact */
import { useEffect, useState } from "preact/hooks";
import type { MrConfigResponse, MrReviewProgress, TranslateFn } from "../../../types.js";
import type { RiskProgress, TokenSpeedEvent } from "../../../types/mr-stream.js";
import type { StartReviewStreamOptions } from "./prepareMrReviewStreamStart.js";
import type { MrReviewSessionState } from "./types.js";

export function supportsRiskReview(cfg: MrConfigResponse | null) {
  if (!cfg) return false;
  const enabled = cfg.engines.filter(engine => engine.enabled);
  return enabled.length > 0 && enabled.every(engine => engine.kind === "api-key") &&
    (cfg.config.mode === "load_balance" || !cfg.config.synthesizer_enabled ||
      cfg.engines.some(engine => engine.id === cfg.config.synthesizer_engine_id && engine.kind === "api-key"));
}

export function riskRequest(
  opts: StartReviewStreamOptions,
  cfg: MrConfigResponse,
  enabled: boolean,
  progress: MrReviewProgress | null,
  session: MrReviewSessionState | null,
): { riskReview?: true } {
  if (opts.scope !== "mr" || opts.retryPlanner || !supportsRiskReview(cfg)) return {};
  // A checkpoint without the marker was created by the classic workflow.
  const risk = opts.retryEngineId ? session?.riskReview
    : opts.resume ? progress?.riskReview ?? session?.riskReview
    : enabled;
  return risk ? { riskReview: true } : {};
}

const phases = {
  initial: "mrRiskInitial",
  verify: "mrRiskVerify",
  synthesis: "mrRiskSynthesis",
} as const;

function duration(ms: number) {
  const sec = Math.max(0, Math.ceil(ms / 1000));
  return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
}

export function riskStage(event: RiskProgress, t: TranslateFn) {
  return t(phases[event.phase]) + " " + event.completed + "/" + event.total;
}

export function RiskClock({ event, t }: { event: RiskProgress; t: TranslateFn }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span class="mono" title={t("mrRiskBudget", { time: duration(event.deadlineAt - event.startedAt) })}>
    {duration(event.deadlineAt - now)}
  </span>;
}

export function riskCheckpointLabel(progress: MrReviewProgress | null, t: TranslateFn) {
  if (!progress?.riskReview || progress.status === "completed") return null;
  if (progress.reason === "deadline") return t("mrRiskDeadline");
  if (progress.reason === "needs_verification") {
    const count = progress.pendingPaths?.length;
    return count ? t("mrRiskNeedsVerificationCount", { count }) : t("mrRiskNeedsVerification");
  }
  return null;
}

export function RiskReviewPanel({ session, progress, t, onSelect }: {
  onSelect?: (path: string) => void;
  session: MrReviewSessionState | null;
  progress: MrReviewProgress | null;
  t: TranslateFn;
}) {
  const event = session?.riskProgress;
  const checkpoint = !session?.running && riskCheckpointLabel(progress, t);
  const paths = !session?.running && progress?.riskReview ? progress.pendingPaths : undefined;
  if (!event && !checkpoint && !paths?.length) return null;
  const pending = session?.running ? event?.pending : undefined;
  const uncovered = riskUncovered(session, progress);
  return <div class="mr-popover-meta-card" role="status">
    <div class="mr-popover-meta-badges">
      <strong class="mr-popover-meta-title">{checkpoint || t("mrRiskMode")}</strong>
      {event && <span class="badge">{t("mrRiskBudget", { time: duration(event.deadlineAt - event.startedAt) })}</span>}
      {uncovered !== undefined && <span class="badge">{t("mrRiskUncovered", { count: uncovered })}</span>}
    </div>
    {paths && paths.length > 0 && <details class="mr-trace-history">
      <summary>{t("mrRiskPendingFiles", { count: paths.length })}</summary>
      <div class="mr-funnel-file-list">
        {paths.map(path => <button key={path} type="button" class="mr-funnel-file-row"
          disabled={!onSelect} onClick={() => onSelect?.(path)}>
          <span class="mr-funnel-file-path mono">{path}</span>
        </button>)}
      </div>
    </details>}
    {event && !checkpoint && <div class="mr-popover-meta-badges">
      {event.engineId && <span>{session?.engines[event.engineId]?.engineName ?? event.engineId}</span>}
      <span>{riskStage(event, t)}</span>
      {pending !== undefined && <span class="field-hint">{t("mrRiskPending", { count: pending })}</span>}
      {event.total > 0 && <progress aria-label={t(phases[event.phase])} max={event.total} value={event.completed} />}
    </div>}
  </div>;
}

// The ready state follows the next run's preference. A checkpoint describes
// the workflow that actually ran, including classic checkpoints without a flag.
export function showRiskWorkflow(
  cfg: MrConfigResponse | null, enabled: boolean,
  session: MrReviewSessionState | null, progress: MrReviewProgress | null,
) {
  if (session?.scope === "mr") return Boolean(session.riskReview);
  if (progress) return Boolean(progress.riskReview);
  return enabled && supportsRiskReview(cfg);
}

export function riskUncovered(session: MrReviewSessionState | null, progress: MrReviewProgress | null) {
  const event = session?.riskProgress;
  // Initial totals are files for one engine. Verification has its own queue,
  // and synthesis counts findings, so neither is an MR file count.
  if (session?.running && event?.phase === "initial") {
    return Math.max(0, event.total - event.completed, progress?.remainingCount ?? 0);
  }
  if (session?.running && event?.phase === "verify") {
    return Math.max(0, event.pending ?? event.total - event.completed, progress?.remainingCount ?? 0);
  }
  if (!session?.running && progress?.riskReview) {
    if (progress.reason === "needs_verification" && !progress.pendingPaths) return undefined;
    return Math.max(0, progress.remainingCount - (progress.pendingPaths?.length ?? 0));
  }
  return progress?.remainingCount;
}

const riskLabels: Record<string, string> = {
  mrTaskPrefilter: "mrRiskInitial",
  mrTaskReview: "mrRiskVerify",
  mrFunnelStatPrefilter: "mrFunnelStatL0",
  mrFunnelStatDeep: "mrRiskStages",
  mrFunnelL2InspectorDesc: "mrRiskStagesHint",
  mrFunnelFilterSidebarDeep: "mrRiskFilterSidebar",
  mrFunnelFilterPill_deep: "mrRiskFilterPill",
  mrL2RoundPlan: "mrRiskRound",
  mrFunnelSynthDescDone: "mrRiskSynthDone",
  mrFunnelSynthDescWaiting: "mrRiskSynthWaiting",
  mrFunnelSynthDescError: "mrRiskSynthError",
  mrFunnelSynthInputRunning: "mrRiskSynthInputRunning",
  mrFunnelSynthInputSummary: "mrRiskSynthInputSummary",
};

export function riskTranslator(t: TranslateFn): TranslateFn {
  return (key, vars) => t(riskLabels[key] ?? key, vars);
}

export function engineSpeedSamples(
  speeds: TokenSpeedEvent[], engineId: string, risk: boolean,
) {
  return speeds.filter(sample => sample.engineId === engineId &&
    (sample.stage === "review" || (risk && sample.stage === "prefilter")));
}
