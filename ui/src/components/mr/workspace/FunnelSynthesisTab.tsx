/** @jsxImportSource preact */
import { useState } from "preact/hooks";
import type { SynthesisVerdict, TranslateFn } from "../../../types";
import {
  formatFindingAnchorTag,
  getReviewFindingKey,
  getRiskBadgeClass,
  riskLabel,
  shouldShowOriginalRisk,
} from "../diffUtils";
import {
  SynthesisOriginalRiskPill,
  SynthesisSourcesChip,
  SynthesisVerdictBadge,
} from "../SynthesisMetaBadges";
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
  onSelectFile?: (filePath: string) => void;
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
  onSelectFile,
}: FunnelSynthesisTabProps) {
  const pendingConfirm = mrReviewSession?.synthesisPendingConfirmation ?? null;
  const [verdictFilter, setVerdictFilter] = useState<"all" | SynthesisVerdict>("all");
  const filteredVerdictItems =
    verdictFilter === "all"
      ? synthStats.verdictItems
      : synthStats.verdictItems.filter((entry) => entry.verdict === verdictFilter);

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

      {(mrReviewSession?.synthesisReuseCount !== undefined ||
        mrReviewSession?.synthesisNewCount !== undefined) && (
        <div class="field-hint mono">
          {t("mrRoundSynthesisProgress", {
            reviewed: mrReviewSession.synthesisNewCount ?? 0,
            reused: mrReviewSession.synthesisReuseCount ?? 0,
          })}
        </div>
      )}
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

      {(synthStats.synthesizedCount > 0 || synthStats.totalVerdicts > 0) && (
        <div class="mr-synth-verdicts-section">
          <div class="mr-funnel-synth-breakdown-row">
            <span class="mr-funnel-synth-breakdown-label">
              {t("mrFunnelSynthVerdictsLabel")}
            </span>
          </div>
          <div class="mr-funnel-subtabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={verdictFilter === "all"}
              class={`mr-chip ${verdictFilter === "all" ? "active" : ""}`}
              onClick={() => setVerdictFilter("all")}
            >
              {t("mrVerdictFilterAll", { count: synthStats.totalVerdicts })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={verdictFilter === "adopted"}
              class={`mr-chip ${verdictFilter === "adopted" ? "active" : ""}`}
              onClick={() => setVerdictFilter("adopted")}
            >
              {t("mrVerdictFilterAdopted", { count: synthStats.adoptedCount })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={verdictFilter === "rejected"}
              class={`mr-chip ${verdictFilter === "rejected" ? "active" : ""}`}
              onClick={() => setVerdictFilter("rejected")}
            >
              {t("mrVerdictFilterRejected", { count: synthStats.rejectedCount })}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={verdictFilter === "needs_verification"}
              class={`mr-chip ${verdictFilter === "needs_verification" ? "active" : ""}`}
              onClick={() => setVerdictFilter("needs_verification")}
            >
              {t("mrVerdictFilterNeedsVerification", {
                count: synthStats.needsVerificationCount,
              })}
            </button>
          </div>

          {filteredVerdictItems.length === 0 ? (
            <div class="mr-funnel-inspector-empty">{t("mrFunnelSynthVerdictsEmpty")}</div>
          ) : (
            <div class="mr-funnel-file-list mr-synth-verdict-list">
              {filteredVerdictItems.map((entry, idx) => {
                const anchorTag = formatFindingAnchorTag(entry.item, t);
                const showOrig = shouldShowOriginalRisk(entry.item);
                return (
                  <button
                    key={`${entry.path}:${getReviewFindingKey(entry.item)}:${idx}`}
                    type="button"
                    class={`mr-funnel-file-row mr-synth-verdict-row${
                      entry.verdict === "rejected" ? " is-verdict-rejected" : ""
                    }`}
                    onClick={() => onSelectFile?.(entry.path)}
                  >
                    <div class="mr-funnel-file-row-top">
                      <span class="mr-synth-verdict-loc">
                        <span class="mr-funnel-file-path mono">{entry.path}</span>
                        {anchorTag && (
                          <span class="mr-comment-loc-badge mono">{anchorTag}</span>
                        )}
                      </span>
                      <span class="mr-funnel-file-badges">
                        <SynthesisVerdictBadge verdict={entry.verdict} t={t} />
                        <SynthesisOriginalRiskPill item={entry.item} t={t} />
                        {(entry.item.risk !== "none" || !showOrig) && (
                          <span class={getRiskBadgeClass(entry.item.risk)}>
                            {riskLabel(entry.item.risk, t)}
                          </span>
                        )}
                      </span>
                    </div>
                    {entry.item.sourceEngines && entry.item.sourceEngines.length > 0 && (
                      <div class="mr-synth-verdict-sources-row">
                        <SynthesisSourcesChip sourceEngines={entry.item.sourceEngines} t={t} />
                      </div>
                    )}
                    {(entry.item.title || entry.item.reason) && (
                      <span
                        class="mr-funnel-file-reason mr-synth-verdict-reason"
                        title={entry.item.reason}
                      >
                        {entry.item.title && (
                          <strong class="mr-synth-verdict-title">{entry.item.title}</strong>
                        )}
                        {entry.item.title && entry.item.reason ? " — " : ""}
                        {entry.item.reason}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}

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
