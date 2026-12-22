/** @jsxImportSource preact */
import type { RefObject } from "preact";
import type { TranslateFn } from "../../types";
import type {
  FileTreeViewMode,
  FunnelStageFilter,
  RiskCategoryFilter,
  RiskLevelFilter,
  RiskStatsSummary,
} from "./fileTreeModel";

export interface FileTreeFilterBarProps {
  searchQuery: string;
  searchMode: "files" | "changes";
  onSearchModeChange: (mode: "files" | "changes") => void;
  onSearchKeyDown: (event: KeyboardEvent) => void;
  unreadOnly: boolean;
  hideFunnelFiltered: boolean;
  funnelStageFilter: FunnelStageFilter;
  funnelFilteredCount: number;
  activeScopeUnreadCount: number;
  sortByChurn: boolean;
  viewMode: FileTreeViewMode;
  showRiskFilterBar: boolean;
  effectiveRiskCategory: RiskCategoryFilter;
  selectedRiskLevels: ReadonlySet<RiskLevelFilter>;
  riskStats: RiskStatsSummary;
  summaryText: string;
  stagePillLabel: string;
  hasDirs: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  t: TranslateFn;
  onSearchChange: (query: string) => void;
  onUnreadOnlyChange: (val: boolean) => void;
  onHideFunnelFilteredChange?: (val: boolean) => void;
  onFunnelStageFilterChange?: (stage: FunnelStageFilter) => void;
  onSortByChurnChange: (val: boolean) => void;
  onViewModeChange: (mode: FileTreeViewMode) => void;
  onSelectRiskCategory: (next: RiskCategoryFilter) => void;
  onToggleRiskLevel: (level: RiskLevelFilter) => void;
  onExpandAll: () => void;
  onCollapseAll: () => void;
}

export function FileTreeFilterBar({
  searchQuery,
  searchMode,
  onSearchModeChange,
  onSearchKeyDown,
  unreadOnly,
  hideFunnelFiltered,
  funnelStageFilter,
  funnelFilteredCount,
  activeScopeUnreadCount,
  sortByChurn,
  viewMode,
  showRiskFilterBar,
  effectiveRiskCategory,
  selectedRiskLevels,
  riskStats,
  summaryText,
  stagePillLabel,
  hasDirs,
  searchInputRef,
  t,
  onSearchChange,
  onUnreadOnlyChange,
  onHideFunnelFilteredChange,
  onFunnelStageFilterChange,
  onSortByChurnChange,
  onViewModeChange,
  onSelectRiskCategory,
  onToggleRiskLevel,
  onExpandAll,
  onCollapseAll,
}: FileTreeFilterBarProps) {
  return (
    <div class="mr-file-controls">
      <input
        ref={searchInputRef}
        type="search"
        class="input mr-file-search"
        value={searchQuery}
        placeholder={t(searchMode === "files" ? "mrSearchFilesPlaceholder" : "mrSearchChangesPlaceholder")}
        onKeyDown={onSearchKeyDown}
        onInput={(e) => onSearchChange((e.currentTarget as HTMLInputElement).value)}
      />
      <div class="theme-segmented mr-view-seg" role="group" aria-label={t("mrSearchResults")}>
        <button type="button" class={`theme-seg-btn ${searchMode === "files" ? "active" : ""}`}
          onClick={() => onSearchModeChange("files")}>{t("mrSearchFiles")}</button>
        <button type="button" class={`theme-seg-btn ${searchMode === "changes" ? "active" : ""}`}
          onClick={() => onSearchModeChange("changes")}>{t("mrSearchChanges")}</button>
      </div>
      <div class="mr-filter-chips">
        <button
          type="button"
          class={`mr-chip ${unreadOnly ? "active" : ""}`}
          onClick={() => onUnreadOnlyChange(!unreadOnly)}
        >
          {t("mrFilterUnreadOnlyCount", { count: activeScopeUnreadCount })}
        </button>
        {onHideFunnelFilteredChange && (
          <button
            type="button"
            class={`mr-chip ${hideFunnelFiltered ? "active" : ""}`}
            id="btn-mr-filter-hide-funnel"
            onClick={() => onHideFunnelFilteredChange(!hideFunnelFiltered)}
          >
            {t("mrFilterHideFunnelCount", { count: funnelFilteredCount })}
          </button>
        )}
        <button
          type="button"
          class={`mr-chip ${sortByChurn ? "active" : ""}`}
          onClick={() => onSortByChurnChange(!sortByChurn)}
        >
          {t("mrFilterSortByChurn")}
        </button>
        {funnelStageFilter !== "all" && onFunnelStageFilterChange && (
          <button
            type="button"
            id="btn-mr-filter-funnel-stage-pill"
            class="mr-chip active mr-sidebar-stage-pill"
            title={t("mrFunnelFilterClearTitle")}
            onClick={() => onFunnelStageFilterChange("all")}
          >
            <span>{stagePillLabel}</span>
            <span class="mr-chip-close" aria-hidden="true">×</span>
          </button>
        )}
      </div>
      {showRiskFilterBar && (
        <div class="mr-risk-filter-bar">
          <div class="mr-risk-filter-row" role="group">
            <button
              type="button"
              class={`mr-chip ${effectiveRiskCategory === "all" ? "active" : ""}`}
              aria-pressed={effectiveRiskCategory === "all"}
              onClick={() => onSelectRiskCategory("all")}
            >
              {t("mrRiskFilterAll", { count: riskStats.total })}
            </button>
            <button
              type="button"
              class={`mr-chip ${effectiveRiskCategory === "risky" ? "active" : ""}`}
              aria-pressed={effectiveRiskCategory === "risky"}
              onClick={() => onSelectRiskCategory("risky")}
            >
              {t("mrRiskFilterRisky", { count: riskStats.riskyCount })}
            </button>
            <button
              type="button"
              class={`mr-chip ${effectiveRiskCategory === "clean" ? "active" : ""}`}
              aria-pressed={effectiveRiskCategory === "clean"}
              onClick={() => onSelectRiskCategory("clean")}
            >
              {t("mrRiskFilterClean", { count: riskStats.cleanCount })}
            </button>
          </div>
          {effectiveRiskCategory === "risky" && (
            <div class="mr-risk-subfilter-row" role="group">
              <button
                type="button"
                class={`mr-chip mr-risk-pill mr-risk-pill-p0 ${selectedRiskLevels.has("high") ? "active" : ""}`}
                aria-pressed={selectedRiskLevels.has("high")}
                title={t("mrRiskTitleP0")}
                onClick={() => onToggleRiskLevel("high")}
              >
                {`${t("mrRiskBadgeP0")} (${riskStats.p0Count})`}
              </button>
              <button
                type="button"
                class={`mr-chip mr-risk-pill mr-risk-pill-p1 ${selectedRiskLevels.has("medium") ? "active" : ""}`}
                aria-pressed={selectedRiskLevels.has("medium")}
                title={t("mrRiskTitleP1")}
                onClick={() => onToggleRiskLevel("medium")}
              >
                {`${t("mrRiskBadgeP1")} (${riskStats.p1Count})`}
              </button>
              <button
                type="button"
                class={`mr-chip mr-risk-pill mr-risk-pill-p2 ${selectedRiskLevels.has("low") ? "active" : ""}`}
                aria-pressed={selectedRiskLevels.has("low")}
                title={t("mrRiskTitleP2")}
                onClick={() => onToggleRiskLevel("low")}
              >
                {`${t("mrRiskBadgeP2")} (${riskStats.p2Count})`}
              </button>
            </div>
          )}
        </div>
      )}
      <div class="mr-filter-summary mono">{summaryText}</div>
      <div class="mr-view-row">
        <div class="theme-segmented mr-view-seg" role="group">
          <button
            type="button"
            class={`theme-seg-btn ${viewMode === "tree" ? "active" : ""}`}
            onClick={() => onViewModeChange("tree")}
          >
            {t("mrViewTree")}
          </button>
          <button
            type="button"
            class={`theme-seg-btn ${viewMode === "flat" ? "active" : ""}`}
            onClick={() => onViewModeChange("flat")}
          >
            {t("mrViewFlat")}
          </button>
        </div>
        {viewMode === "tree" && hasDirs && (
          <div class="mr-tree-actions">
            <button type="button" class="btn btn-sm" onClick={onExpandAll} title={t("mrExpandAll")}>
              {t("mrExpandAll")}
            </button>
            <button type="button" class="btn btn-sm" onClick={onCollapseAll} title={t("mrCollapseAll")}>
              {t("mrCollapseAll")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
