/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import type { MrReviewSessionState } from "./types";
import type { SynthStats, SynthStatus } from "./useFunnelPopoverStats";

export interface FunnelSynthesisTabProps {
  t: TranslateFn;
  synthStatus: SynthStatus;
  synthEngineName: string;
  synthModel: string;
  synthStats: SynthStats;
  synthRunningTotal: number;
  synthRunningDone: number;
  synthPct: number;
  mrReviewSession: MrReviewSessionState | null;
  onStartSynthesisOnly?: () => void;
}

export function FunnelSynthesisTab({
  t,
  synthStatus,
  synthEngineName,
  synthModel,
  synthStats,
  synthRunningTotal,
  synthRunningDone,
  synthPct,
  mrReviewSession,
  onStartSynthesisOnly,
}: FunnelSynthesisTabProps) {
  const pendingConfirm = mrReviewSession?.synthesisPendingConfirmation ?? null;

  return (
    <div class="mr-funnel-inspector" id="mr-funnel-inspector-synthesis">
      <div class="mr-funnel-prefilter-head">
        <span class="mr-funnel-prefilter-title">{t("mrFunnelSynthesisTitle")}</span>
        <span
          class={`badge ${
            synthStatus === "done"
              ? "enabled"
              : synthStatus === "running"
                ? "custom"
                : synthStatus === "awaiting_confirmation"
                  ? "warn"
                  : synthStatus === "error"
                    ? "danger"
                    : ""
          }`}
        >
          {synthStatus === "running" && <span class="mr-mini-spinner" aria-hidden="true" />}{" "}
          {t(`mrFunnelSynthStatus_${synthStatus}`)}
        </span>
      </div>

      <div class="mr-funnel-l1-meta-row">
        <span class="badge mono">
          {[synthEngineName, synthModel].filter(Boolean).join(" · ") ||
            t("mrFunnelSynthNoEngine")}
        </span>
        <span class="badge mono">
          {mrReviewSession?.synthesizing
            ? t("mrFunnelSynthInputRunning", {
                risky: synthStats.deepRiskyCount,
                queued: synthRunningTotal,
                verified: synthStats.synthesizedCount,
              })
            : t("mrFunnelSynthInputSummary", {
                risky: synthStats.deepRiskyCount,
                verified: synthStats.synthesizedCount,
              })}
        </span>
        {mrReviewSession?.synthesizing &&
          (mrReviewSession.synthesizing.cachedFiles !== undefined ||
            mrReviewSession.synthesizing.cleanFiles !== undefined) && (
            <span class="badge mono">
              {t("mrFunnelSynthCacheCleanCounts", {
                cached: mrReviewSession.synthesizing.cachedFiles ?? 0,
                clean: mrReviewSession.synthesizing.cleanFiles ?? 0,
              })}
            </span>
          )}
      </div>

      <div class="mr-funnel-inspector-desc">
        {synthStatus === "running"
          ? t("mrFunnelSynthDescRunning", {
              engine: synthEngineName || t("mrFunnelSynthesisTitle"),
            })
          : synthStatus === "awaiting_confirmation" && pendingConfirm
            ? t("mrFunnelSynthDescAwaitingConfirm", {
                engine: synthEngineName || t("mrFunnelSynthesisTitle"),
                candidates: pendingConfirm.candidateFiles,
                failed: pendingConfirm.failedEngines.length,
                succeeded: pendingConfirm.succeededEngines.length,
              })
            : synthStatus === "done"
              ? t("mrFunnelSynthDescDone", {
                  verified: synthStats.synthesizedCount,
                  risky: synthStats.deepRiskyCount,
                })
              : synthStatus === "error"
                ? t("mrFunnelSynthDescError")
                : t("mrFunnelSynthDescWaiting", {
                    engine: synthEngineName || t("mrFunnelSynthesisTitle"),
                  })}
      </div>

      {pendingConfirm && (
        <div class="mr-funnel-synth-confirm-box" id="mr-funnel-synth-confirm-box">
          <div class="mr-funnel-synth-confirm-summary">
            {t("mrFunnelSynthPendingConfirmDetail", {
              failed: pendingConfirm.failedEngines.map((e) => e.engineName).join(", "),
              candidates: pendingConfirm.candidateFiles,
            })}
          </div>
          {onStartSynthesisOnly && (
            <div class="mr-funnel-inspector-footer">
              <button
                type="button"
                id="btn-mr-funnel-continue-synthesis"
                class="btn btn-sm btn-primary"
                disabled={Boolean(mrReviewSession?.running)}
                onClick={onStartSynthesisOnly}
              >
                {t("mrSynthContinueBtn")}
              </button>
            </div>
          )}
        </div>
      )}

      {mrReviewSession?.synthesizing && (
        <div class="mr-l1-progress-block">
          <div class="mr-progress-meta field-hint mono">
            <span
              class="mr-synth-current-path"
              title={mrReviewSession.synthesizing.currentPath || ""}
            >
              {synthRunningTotal > 0
                ? t("mrSynthesisProgress", {
                    done: synthRunningDone,
                    total: synthRunningTotal,
                  })
                : t("mrFunnelSynthStatus_running")}
              {mrReviewSession.synthesizing.currentPath
                ? ` · ${mrReviewSession.synthesizing.currentPath}`
                : ""}
            </span>
            {synthRunningTotal > 0 && <span>{synthPct}%</span>}
          </div>
          {synthRunningTotal > 0 && (
            <div class="mr-progress-track">
              <div class="mr-progress-fill" style={{ width: `${synthPct}%` }} />
            </div>
          )}
        </div>
      )}

      <div class="mr-funnel-synth-breakdown-row">
        <span class="mr-funnel-synth-breakdown-label">
          {t("mrFunnelSynthBreakdownLabel")}
        </span>
        <div class="mr-funnel-inspector-chips mr-deep-risk-summary">
          <span class="mr-risk-pill mr-risk-pill-p0 mono" title={t("mrRiskTitleP0")}>
            {t("mrRiskBadgeP0")} {synthStats.p0}
          </span>
          <span class="mr-risk-pill mr-risk-pill-p1 mono" title={t("mrRiskTitleP1")}>
            {t("mrRiskBadgeP1")} {synthStats.p1}
          </span>
          <span class="mr-risk-pill mr-risk-pill-p2 mono" title={t("mrRiskTitleP2")}>
            {t("mrRiskBadgeP2")} {synthStats.p2}
          </span>
          <span class="mr-risk-pill mr-risk-pill-clean mono">
            {t("mrRiskNone")} {synthStats.clean}
          </span>
        </div>
      </div>

      {mrReviewSession?.synthesisError && (
        <div class="notice error mr-funnel-l1-reason-box">
          <span class="mr-funnel-l1-reason-text" title={mrReviewSession.synthesisError}>
            {mrReviewSession.synthesisError}
          </span>
        </div>
      )}
    </div>
  );
}
