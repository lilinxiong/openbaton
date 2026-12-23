/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import type { FunnelStageFilter } from "../FileTreeSidebar";
import type { computeFunnelInspection } from "./helpers";
import type { MrResolvedL1Diagnostics } from "./types";

type FunnelInspectionResult = ReturnType<typeof computeFunnelInspection>;

export interface FunnelPrefilterTabProps {
  t: TranslateFn;
  rulesOnly?: boolean;
  l0Filtered: number;
  l1Filtered: number;
  funnelInspection: FunnelInspectionResult;
  resolvedL1Diagnostics: MrResolvedL1Diagnostics;
  onGoToSettings: () => void;
  onApplySidebarStageFilter: (stage: FunnelStageFilter) => void;
}

export function FunnelPrefilterTab({
  t,
  rulesOnly,
  l0Filtered,
  l1Filtered,
  funnelInspection,
  resolvedL1Diagnostics,
  onGoToSettings,
  onApplySidebarStageFilter,
}: FunnelPrefilterTabProps) {
  const progressPct =
    resolvedL1Diagnostics.total && resolvedL1Diagnostics.total > 0
      ? Math.min(
          100,
          Math.round(((resolvedL1Diagnostics.done ?? 0) / resolvedL1Diagnostics.total) * 100),
        )
      : 0;

  return (
    <div class="mr-funnel-inspector" id="mr-funnel-inspector-prefilter">
      <div class="mr-funnel-prefilter-section">
        <div class="mr-funnel-prefilter-head">
          <span class="mr-funnel-prefilter-title">{t("mrFunnelPrefilterRuleTitle")}</span>
          <span class="badge mono">-{l0Filtered}</span>
        </div>
        <div class="mr-funnel-inspector-desc">{t("mrFunnelPrefilterRuleDesc")}</div>
        {funnelInspection.l0Breakdown.length > 0 && (
          <div class="mr-funnel-inspector-chips">
            {funnelInspection.l0Breakdown.map((b) => (
              <span key={b.key} class="badge mono">
                {t(`mrFunnelL0Bucket_${b.key}`)} · {b.count}
              </span>
            ))}
          </div>
        )}
      </div>

      {!rulesOnly && <div class="mr-funnel-prefilter-section">
        <div class="mr-funnel-prefilter-head">
          <span class="mr-funnel-prefilter-title">{t("mrFunnelPrefilterAiTitle")}</span>
          <span class="badge mono">-{l1Filtered}</span>
          <span
            class={`badge ${
              resolvedL1Diagnostics.status === "completed"
                ? "enabled"
                : resolvedL1Diagnostics.status === "running"
                  ? "custom"
                  : resolvedL1Diagnostics.status === "error"
                    ? "danger"
                    : resolvedL1Diagnostics.status === "skipped"
                      ? "warn"
                      : ""
            }`}
          >
            {t(`mrFunnelL1Status_${resolvedL1Diagnostics.status}`)}
          </span>
        </div>
        {(resolvedL1Diagnostics.providerName ||
          resolvedL1Diagnostics.model ||
          resolvedL1Diagnostics.inputCount !== undefined) && (
          <div class="mr-funnel-l1-meta-row">
            {(resolvedL1Diagnostics.providerName || resolvedL1Diagnostics.model) && (
              <span class="badge mono">
                {[resolvedL1Diagnostics.providerName, resolvedL1Diagnostics.model]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            )}
            {resolvedL1Diagnostics.inputCount !== undefined && (
              <span class="badge mono">
                {t("mrFunnelL1Counts", {
                  input: resolvedL1Diagnostics.inputCount,
                  cached: resolvedL1Diagnostics.cachedCount ?? 0,
                  analyzed: resolvedL1Diagnostics.analyzedCount ?? 0,
                })}
              </span>
            )}
          </div>
        )}
        {resolvedL1Diagnostics.status === "running" &&
          resolvedL1Diagnostics.total !== undefined &&
          resolvedL1Diagnostics.total > 0 && (
            <div class="mr-l1-progress-block">
              <div class="mr-progress-meta field-hint mono">
                <span>
                  {t(resolvedL1Diagnostics.requestsDone !== undefined ? "mrFunnelL1Analyzed" : "mrFunnelL1RunningDetail", {
                    done: resolvedL1Diagnostics.done ?? 0,
                    total: resolvedL1Diagnostics.total,
                    batch: resolvedL1Diagnostics.batchIndex ?? 0,
                    batches: resolvedL1Diagnostics.totalBatches ?? 0,
                  })}
                </span>
                <span>{progressPct}%</span>
              </div>
              <div class="mr-funnel-l1-meta-row">
                {resolvedL1Diagnostics.requestsDone !== undefined &&
                  resolvedL1Diagnostics.requestsTotal !== undefined && (
                    <span class="badge mono">
                      {t("mrFunnelL1Requests", {
                        done: resolvedL1Diagnostics.requestsDone,
                        total: resolvedL1Diagnostics.requestsTotal,
                      })}
                    </span>
                  )}
                {resolvedL1Diagnostics.inFlight !== undefined &&
                  resolvedL1Diagnostics.concurrency !== undefined && (
                    <span class="badge mono">
                      {t("mrFunnelL1Concurrency", {
                        active: resolvedL1Diagnostics.inFlight,
                        concurrency: resolvedL1Diagnostics.concurrency,
                      })}
                    </span>
                  )}
                {resolvedL1Diagnostics.etaSeconds !== undefined && (
                  <span class="badge mono">
                    {t(resolvedL1Diagnostics.etaSeconds >= 60 ? "mrFunnelL1EtaMinutes" : "mrFunnelL1Eta", {
                      minutes: Math.ceil(resolvedL1Diagnostics.etaSeconds / 60),
                      seconds: Math.ceil(resolvedL1Diagnostics.etaSeconds),
                    })}
                  </span>
                )}
              </div>
              <div class="mr-progress-track">
                <div class="mr-progress-fill" style={{ width: `${progressPct}%` }} />
              </div>
            </div>
          )}
        {funnelInspection.l1Breakdown.length > 0 && (
          <div class="mr-funnel-inspector-chips">
            {funnelInspection.l1Breakdown.map((b) => (
              <span key={b.key} class="badge custom mono">
                {t(`mrFunnelCat_${b.key}`)} · {b.count}
              </span>
            ))}
          </div>
        )}

        {(resolvedL1Diagnostics.status === "disabled" ||
          resolvedL1Diagnostics.status === "skipped" ||
          resolvedL1Diagnostics.status === "error") && (
          <div
            class={`notice ${
              resolvedL1Diagnostics.status === "error" ? "error" : "warning"
            } mr-funnel-l1-reason-box`}
          >
            <span class="mr-funnel-l1-reason-text" title={resolvedL1Diagnostics.reason}>
              {resolvedL1Diagnostics.reason}
            </span>
            <button type="button" class="btn btn-sm" onClick={onGoToSettings}>
              {t("mrFunnelGoToSettingsBtn")}
            </button>
          </div>
        )}
      </div>}

      <div class="mr-funnel-inspector-chips">
        <span class="badge mono">{t("mrFunnelFilteredTotal", { count: l0Filtered + l1Filtered })}</span>
      </div>

      <div class="mr-funnel-inspector-footer">
        {!rulesOnly && funnelInspection.l1Files.length > 0 && (
          <button
            type="button"
            id="btn-funnel-filter-only-l1"
            class="btn btn-sm btn-primary"
            onClick={() => onApplySidebarStageFilter("l1")}
          >
            {t("mrFunnelFilterOnlyL1", { count: funnelInspection.l1Files.length })}
          </button>
        )}
        <button
          type="button"
          class="btn btn-sm"
          onClick={() => onApplySidebarStageFilter(rulesOnly ? "l0" : "prefilter")}
        >
          {t("mrFunnelFilterSidebarPrefilter")}
        </button>
      </div>
    </div>
  );
}
