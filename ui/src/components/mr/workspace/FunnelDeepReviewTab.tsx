/** @jsxImportSource preact */
import type { ResolvedEngineSummary, TranslateFn } from "../../../types";
import type { FunnelStageFilter } from "../FileTreeSidebar";
import type { FileRiskCounts } from "./useFunnelPopoverStats";

export interface FunnelDeepReviewTabProps {
  t: TranslateFn;
  reviewedCount: number;
  deepCrFiles: number;
  enabledEngines: readonly ResolvedEngineSummary[];
  fileRiskCounts: FileRiskCounts;
  onApplySidebarStageFilter: (stage: FunnelStageFilter) => void;
}

export function FunnelDeepReviewTab({
  t,
  reviewedCount,
  deepCrFiles,
  enabledEngines,
  fileRiskCounts,
  onApplySidebarStageFilter,
}: FunnelDeepReviewTabProps) {
  return (
    <div class="mr-funnel-inspector" id="mr-funnel-inspector-deep">
      <div class="mr-funnel-inspector-desc">
        {t("mrFunnelL2InspectorDesc", {
          done: reviewedCount,
          total: deepCrFiles,
          engines:
            enabledEngines.length > 0
              ? enabledEngines.map((e) => e.name).join(" / ")
              : t("mrPopoverNoActiveEngines"),
        })}
      </div>
      <div class="mr-funnel-inspector-chips mr-deep-risk-summary">
        <span class="mr-risk-pill mr-risk-pill-p0 mono" title={t("mrRiskTitleP0")}>
          {t("mrRiskBadgeP0")} {fileRiskCounts.high}
        </span>
        <span class="mr-risk-pill mr-risk-pill-p1 mono" title={t("mrRiskTitleP1")}>
          {t("mrRiskBadgeP1")} {fileRiskCounts.medium}
        </span>
        <span class="mr-risk-pill mr-risk-pill-p2 mono" title={t("mrRiskTitleP2")}>
          {t("mrRiskBadgeP2")} {fileRiskCounts.low}
        </span>
        <span class="mr-risk-pill mr-risk-pill-clean mono">
          {t("mrRiskNone")} {fileRiskCounts.none}
        </span>
      </div>
      <div class="mr-funnel-inspector-footer">
        <button
          type="button"
          class="btn btn-sm"
          onClick={() => onApplySidebarStageFilter("deep")}
        >
          {t("mrFunnelFilterSidebarDeep")}
        </button>
      </div>
    </div>
  );
}
