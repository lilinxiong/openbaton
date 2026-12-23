/** @jsxImportSource preact */
import { useCallback, useEffect } from "preact/hooks";
import { batch } from "@preact/signals";
import type { MrSnapshot, TranslateFn } from "../../../types";
import { FileTreeSidebar } from "../FileTreeSidebar";
import type { MrViewPrefsLocal } from "../viewPrefs";
import { riskTranslator, showRiskWorkflow } from "./RiskReview.js";
import { useMrStore } from "./mrSignals";

export interface MrFileSidebarProps {
  snapshot: MrSnapshot;
  searchInputRef: { current: HTMLInputElement | null };
  t: TranslateFn;
  onToggleRead: (filePath: string) => void;
  onUpdateViewPref: (patch: Partial<MrViewPrefsLocal>) => void;
}

export function MrFileSidebar({
  snapshot,
  searchInputRef,
  t,
  onToggleRead,
  onUpdateViewPref,
}: MrFileSidebarProps) {
  const store = useMrStore();
  const updatePaths = useCallback((paths: string[]) => { store.sidebarOrderedPaths.value = paths; }, [store]);
  useEffect(() => () => { store.sidebarOrderedPaths.value = null; }, [store]);

  return (
    <FileTreeSidebar
      key={snapshot.canonicalUrl}
      files={snapshot.files}
      baseModel={store.baseFileModel.value}
      onOrderedPathsChange={updatePaths}
      onSelectChange={(target) => batch(() => {
        store.selectedPath.value = target.path;
        store.focusedCommentId.value = null;
        store.searchTarget.value = target;
      })}
      selectedPath={store.selectedPath.value}
      readPaths={store.readPaths.value}
      riskByPath={store.riskByPath.value}
      triageByPath={store.triageByPath.value}
      commentCountsByPath={store.commentCountsByPath.value}
      reviewingPaths={store.reviewingPaths.value}
      searchQuery={store.searchQuery.value}
      unreadOnly={store.unreadOnly.value}
      hidePureMove={store.hidePureMove.value}
      hideFunnelFiltered={store.hideFunnelFiltered.value}
      funnelStageFilter={store.funnelStageFilter.value}
      sortByChurn={store.sortByChurn.value}
      viewMode={store.viewMode.value}
      sidebarWidth={store.sidebarWidth.value}
      searchInputRef={searchInputRef}
      t={store.funnelStageFilter.value === "deep" && showRiskWorkflow(
        store.configData.value, store.riskReviewEnabled.value, store.mrReviewSession.value, store.reviewProgress.value,
      ) ? riskTranslator(t) : t}
      onSelectFile={(p) => {
        batch(() => {
          store.selectedPath.value = p;
          store.focusedCommentId.value = null;
        });
      }}
      onToggleRead={onToggleRead}
      onSearchChange={(val) => {
        store.searchQuery.value = val;
      }}
      onUnreadOnlyChange={(val) => onUpdateViewPref({ unreadOnly: val })}
      onHidePureMoveChange={(val) => onUpdateViewPref({ hidePureMove: val })}
      onHideFunnelFilteredChange={(val) => onUpdateViewPref({ hideFunnelFiltered: val })}
      onFunnelStageFilterChange={(stage) => {
        store.funnelStageFilter.value = stage;
      }}
      onSortByChurnChange={(val) => onUpdateViewPref({ sortByChurn: val })}
      onViewModeChange={(mode) => onUpdateViewPref({ viewMode: mode })}
      onSidebarWidthChange={(width) => onUpdateViewPref({ sidebarWidth: width })}
    />
  );
}
