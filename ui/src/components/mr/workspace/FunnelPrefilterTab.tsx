/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import type { FunnelStageFilter } from "../FileTreeSidebar";
import type { computeFunnelInspection } from "./helpers";
import type { MrResolvedL1Diagnostics } from "./types";

type FunnelInspectionResult = ReturnType<typeof computeFunnelInspection>;

export interface FunnelPrefilterTabProps {
  t: TranslateFn;
  l0Filtered: number;
  l1Filtered: number;
  funnelInspection: FunnelInspectionResult;
  resolvedL1Diagnostics: MrResolvedL1Diagnostics;
  prefilterSubtab: "l1" | "l0" | "all";
  displayedPrefilterFiles: FunnelInspectionResult["prefilterFiles"];
  onSelectSubtab: (subtab: "l1" | "l0" | "all") => void;
  onGoToSettings: () => void;
  onSelectFile: (filePath: string) => void;
  onApplySidebarStageFilter: (stage: FunnelStageFilter) => void;
}

export function FunnelPrefilterTab({
  t,
  l0Filtered,
  l1Filtered,
  funnelInspection,
  resolvedL1Diagnostics,
  prefilterSubtab,
  displayedPrefilterFiles,
  onSelectSubtab,
  onGoToSettings,
  onSelectFile,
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

      <div class="mr-funnel-prefilter-section">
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
                  {t("mrFunnelL1RunningDetail", {
                    done: resolvedL1Diagnostics.done ?? 0,
                    total: resolvedL1Diagnostics.total,
                    batch: resolvedL1Diagnostics.batchIndex ?? 0,
                    batches: resolvedL1Diagnostics.totalBatches ?? 0,
                  })}
                </span>
                <span>{progressPct}%</span>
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
      </div>

      {funnelInspection.prefilterFiles.length > 0 && (
        <div class="mr-funnel-subtabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={prefilterSubtab === "l1"}
            class={`mr-chip ${prefilterSubtab === "l1" ? "active" : ""}`}
            onClick={() => onSelectSubtab("l1")}
          >
            {t("mrFunnelSubtabL1", { count: funnelInspection.l1Files.length })}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={prefilterSubtab === "l0"}
            class={`mr-chip ${prefilterSubtab === "l0" ? "active" : ""}`}
            onClick={() => onSelectSubtab("l0")}
          >
            {t("mrFunnelSubtabL0", { count: funnelInspection.l0Files.length })}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={prefilterSubtab === "all"}
            class={`mr-chip ${prefilterSubtab === "all" ? "active" : ""}`}
            onClick={() => onSelectSubtab("all")}
          >
            {t("mrFunnelSubtabAll", { count: funnelInspection.prefilterFiles.length })}
          </button>
        </div>
      )}

      {displayedPrefilterFiles.length === 0 ? (
        <div class="mr-funnel-inspector-empty">{t("mrFunnelPrefilterEmpty")}</div>
      ) : (
        <div class="mr-funnel-file-list">
          {displayedPrefilterFiles.map((item) => (
            <button
              key={item.file.path}
              type="button"
              class="mr-funnel-file-row"
              onClick={() => onSelectFile(item.file.path)}
            >
              <div class="mr-funnel-file-row-top">
                <span class="mr-funnel-file-path mono">{item.file.path}</span>
                <span class="mr-funnel-file-badges">
                  <span
                    class={`badge mr-funnel-source-badge ${
                      item.source === "ai" ? "is-ai" : "is-rule"
                    }`}
                  >
                    {item.source === "ai" ? t("mrFunnelSourceAi") : t("mrFunnelSourceRule")}
                  </span>
                  {item.categoryLabel && (
                    <span class={`badge${item.category === "custom_exclusion" ? " custom" : ""}`}>
                      {item.categoryLabel}
                    </span>
                  )}
                </span>
              </div>
              {item.reason && <span class="mr-funnel-file-reason">{item.reason}</span>}
            </button>
          ))}
        </div>
      )}

      <div class="mr-funnel-inspector-footer">
        {funnelInspection.l1Files.length > 0 && (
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
          onClick={() => onApplySidebarStageFilter("prefilter")}
        >
          {t("mrFunnelFilterSidebarPrefilter")}
        </button>
      </div>
    </div>
  );
}
