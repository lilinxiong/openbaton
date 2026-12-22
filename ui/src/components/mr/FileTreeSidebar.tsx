/** @jsxImportSource preact */
import type { RefObject } from "preact";
import { memo } from "preact/compat";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { FileTriageEntry, MrFileDiff, ReviewRisk, TranslateFn } from "../../types";
import {
  classifyMoveFile,
  collectAllDirPaths,
  getRiskBadgeClass,
  type FileTreeNode,
} from "./diffUtils";
import { getFileSearchMetadata, prepareFileSearch, searchFiles } from "./fileSearch";
import { FileSearchResults, type SearchRow } from "./FileSearchResults";
import { useChangedLineSearch, type ChangeTarget } from "./useChangedLineSearch";
import { FileTreeFilterBar } from "./FileTreeFilterBar";
import {
  classifyFileFunnelStage,
  computeRiskStats,
  EMPTY_RISK_LEVELS,
  filterAndSortMrFiles,
  formatStagePillLabel,
  getFileRowRiskBadge,
  selectScopeFiles,
  type FileTreeViewMode,
  type FunnelStageFilter,
  type RiskCategoryFilter,
  type RiskLevelFilter,
} from "./fileTreeModel";
import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  readMrViewPrefs,
  writeMrViewPrefs,
} from "./viewPrefs";

export {
  classifyFileFunnelStage,
  filterAndSortMrFiles,
  type FileTreeViewMode,
  type FunnelStageFilter,
  type RiskCategoryFilter,
  type RiskLevelFilter,
} from "./fileTreeModel";

export interface FileTreeSidebarProps {
  files: readonly MrFileDiff[];
  selectedPath: string | null;
  readPaths: ReadonlySet<string>;
  riskByPath: ReadonlyMap<string, ReviewRisk>;
  triageByPath?: ReadonlyMap<string, FileTriageEntry>;
  commentCountsByPath?: ReadonlyMap<string, number>;
  reviewingPaths: ReadonlySet<string>;
  searchQuery: string;
  unreadOnly: boolean;
  hidePureMove?: boolean;
  hideFunnelFiltered?: boolean;
  funnelStageFilter?: FunnelStageFilter;
  sortByChurn: boolean;
  viewMode: FileTreeViewMode;
  sidebarWidth?: number;
  searchInputRef: RefObject<HTMLInputElement | null>;
  t: TranslateFn;
  onSelectFile: (filePath: string) => void;
  onSelectChange?: (target: ChangeTarget) => void;
  baseModel?: ReturnType<typeof filterAndSortMrFiles>;
  onOrderedPathsChange?: (paths: string[]) => void;
  onToggleRead: (filePath: string) => void;
  onSearchChange: (query: string) => void;
  onUnreadOnlyChange: (val: boolean) => void;
  onHidePureMoveChange?: (val: boolean) => void;
  onHideFunnelFilteredChange?: (val: boolean) => void;
  onFunnelStageFilterChange?: (stage: FunnelStageFilter) => void;
  onSortByChurnChange: (val: boolean) => void;
  onViewModeChange: (mode: FileTreeViewMode) => void;
  onSidebarWidthChange?: (width: number) => void;
}



interface FileTreeRowProps {
  file: MrFileDiff;
  label: string;
  depth: number;
  showDirHint: boolean;
  viewMode: FileTreeViewMode;
  isSelected: boolean;
  isRead: boolean;
  risk: ReviewRisk | undefined;
  commentCount: number;
  isReviewing: boolean;
  triage: FileTriageEntry | undefined;
  t: TranslateFn;
  onSelectFile: (filePath: string) => void;
  onToggleRead: (filePath: string) => void;
}

const FileTreeRow = memo(function FileTreeRow({
  file,
  label,
  depth,
  showDirHint,
  viewMode,
  isSelected,
  isRead,
  risk,
  commentCount,
  isReviewing,
  triage,
  t,
  onSelectFile,
  onToggleRead,
}: FileTreeRowProps) {
  const isLfs = Boolean(file.isLfsPointer || file.lfs === "expanded");
  const moveKind = classifyMoveFile(file);
  const isL1Triage = triage?.layer === "l1";
  const showTriageBadge =
    Boolean(triage?.skipDeepCr) &&
    (isL1Triage ||
      !(
        triage?.category === "rename_or_move" &&
        (moveKind === "pure_move" || moveKind === "mechanical_move")
      ));
  const baseTriageLabel =
    triage?.category === "doc_only"
      ? t("mrBadgeTriageDoc")
      : triage?.category === "rename_or_move"
        ? t("mrBadgeTriageMove")
        : triage?.category === "custom_exclusion"
          ? t("mrBadgeTriageCustom")
          : t("mrBadgeTriageNoise");
  const triageBadgeLabel = isL1Triage ? `AI·${baseTriageLabel}` : baseTriageLabel;
  const triageBadgeClass =
    triage?.category === "doc_only" || triage?.category === "custom_exclusion"
      ? "triage-doc"
      : triage?.category === "rename_or_move"
        ? "move-mech"
        : "triage-noise";
  const lastSlash = file.path.lastIndexOf("/");
  const dirHint = showDirHint && lastSlash > 0 ? file.path.slice(0, lastSlash) : "";

  return (
    <div
      class={`mr-tree-file-row ${isSelected ? "selected" : ""} ${isRead ? "is-read" : ""}`}
      style={viewMode === "tree" ? { paddingLeft: `${8 + depth * 12}px` } : undefined}
      onClick={() => onSelectFile(file.path)}
      title={file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path}
    >
      <button
        type="button"
        class={`mr-read-check ${isRead ? "checked" : ""}`}
        title={isRead ? t("mrMarkUnread") : t("mrMarkRead")}
        aria-label={isRead ? t("mrMarkUnread") : t("mrMarkRead")}
        onClick={(e) => {
          e.stopPropagation();
          onToggleRead(file.path);
        }}
      >
        {isRead ? "✓" : ""}
      </button>

      <span class={`mr-status-badge mr-status-${file.status.toLowerCase()}`}>
        {file.status}
      </span>

      <div class="mr-tree-file-main">
        <div class="mr-tree-file-name-row">
          <span class="mr-tree-file-name mono">{label}</span>
          {isLfs && <span class="mr-mini-badge lfs">LFS</span>}
          {moveKind === "pure_move" && (
            <span class="mr-mini-badge move">{t("mrBadgePureMove")}</span>
          )}
          {moveKind === "mechanical_move" && (
            <span class="mr-mini-badge move-mech">{t("mrBadgeMechMove")}</span>
          )}
          {showTriageBadge && triage && (
            <span
              class={`mr-mini-badge ${triageBadgeClass}${isL1Triage ? " triage-l1" : ""}`}
              title={t("mrTriageTooltip", {
                layer: triage.layer.toUpperCase(),
                category: t(`mrFunnelCat_${triage.category}`),
                reason: triage.reason || triage.summary || "",
              })}
            >
              {triageBadgeLabel}
            </span>
          )}
          {isReviewing && <span class="mr-mini-spinner" aria-hidden="true" />}
        </div>
        {dirHint && <div class="mr-tree-file-dir mono">{dirHint}</div>}
      </div>

      <div class="mr-tree-file-meta">
        {commentCount > 0 && (
          <span
            class="mr-tree-comment-badge"
            title={t("mrFileCommentsCountTitle", { count: commentCount })}
          >
            💬 {commentCount}
          </span>
        )}
        {risk && (() => {
          const badge = getFileRowRiskBadge(risk, t);
          return (
            <span class={getRiskBadgeClass(risk)} title={badge.title}>
              {badge.label}
            </span>
          );
        })()}
        <span class="mr-churn mono">
          {file.plus > 0 && <span class="mr-churn-plus">+{file.plus}</span>}
          {file.minus > 0 && <span class="mr-churn-minus">-{file.minus}</span>}
        </span>
      </div>
    </div>
  );
});

export function FileTreeSidebar({
  files,
  selectedPath,
  readPaths,
  riskByPath,
  triageByPath,
  commentCountsByPath,
  reviewingPaths,
  searchQuery,
  unreadOnly,
  hidePureMove = false,
  hideFunnelFiltered = false,
  funnelStageFilter = "all",
  sortByChurn,
  viewMode,
  sidebarWidth,
  searchInputRef,
  t,
  onSelectFile,
  onSelectChange,
  baseModel,
  onOrderedPathsChange,
  onToggleRead,
  onSearchChange,
  onUnreadOnlyChange,
  onHideFunnelFilteredChange,
  onFunnelStageFilterChange,
  onSortByChurnChange,
  onViewModeChange,
  onSidebarWidthChange,
}: FileTreeSidebarProps) {
  const [width, setWidth] = useState<number>(() =>
    sidebarWidth !== undefined ? clampSidebarWidth(sidebarWidth) : readMrViewPrefs().sidebarWidth,
  );
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [riskCategory, setRiskCategory] = useState<RiskCategoryFilter>("all");
  const [selectedRiskLevels, setSelectedRiskLevels] = useState<Set<RiskLevelFilter>>(
    () => new Set(),
  );
  const [query, setQuery] = useState(searchQuery);
  const [searchMode, setSearchMode] = useState<"files" | "changes">("files");
  const [activeIndex, setActiveIndex] = useState(0);
  const isSearching = query.trim() !== "";
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const onSidebarWidthChangeRef = useRef(onSidebarWidthChange);
  onSidebarWidthChangeRef.current = onSidebarWidthChange;
  const onSelectFileRef = useRef(onSelectFile);
  onSelectFileRef.current = onSelectFile;
  const onToggleReadRef = useRef(onToggleRead);
  onToggleReadRef.current = onToggleRead;

  const handleSelectFile = useCallback((filePath: string) => {
    onSelectFileRef.current(filePath);
  }, []);
  const handleToggleRead = useCallback((filePath: string) => {
    onToggleReadRef.current(filePath);
  }, []);

  useEffect(() => setQuery(searchQuery), [searchQuery]);

  useEffect(() => {
    if (sidebarWidth === undefined || dragStateRef.current) return;
    setWidth(clampSidebarWidth(sidebarWidth));
  }, [sidebarWidth]);

  const scopeFiles = useMemo(
    () =>
      baseModel?.scopeFiles ?? selectScopeFiles({
        files,
        hidePureMove,
        hideFunnelFiltered,
        funnelStageFilter,
        triageByPath,
      }),
    [baseModel, files, hidePureMove, hideFunnelFiltered, funnelStageFilter, triageByPath],
  );

  const riskStats = useMemo(
    () => computeRiskStats(scopeFiles, riskByPath),
    [scopeFiles, riskByPath],
  );

  const showRiskFilterBar = riskStats.riskyCount > 0 || riskStats.cleanCount > 0;
  const effectiveRiskCategory: RiskCategoryFilter = showRiskFilterBar ? riskCategory : "all";
  const effectiveRiskLevels =
    effectiveRiskCategory === "risky" ? selectedRiskLevels : EMPTY_RISK_LEVELS;

  useEffect(() => {
    if (!showRiskFilterBar && (riskCategory !== "all" || selectedRiskLevels.size > 0)) {
      setRiskCategory("all");
      setSelectedRiskLevels(new Set());
    }
  }, [showRiskFilterBar, riskCategory, selectedRiskLevels.size]);

  const { riskFilteredFiles, filtered, treeNodes, changedFiles, movedFiles, orderedPaths } = useMemo(
    () =>
      (effectiveRiskCategory === "all" ? baseModel : undefined) ?? filterAndSortMrFiles({
        files,
        scopeFiles,
        readPaths,
        searchQuery: "",
        unreadOnly,
        hidePureMove,
        hideFunnelFiltered,
        funnelStageFilter,
        triageByPath,
        riskByPath,
        riskCategory: effectiveRiskCategory,
        selectedRiskLevels: effectiveRiskLevels,
        sortByChurn,
        viewMode,
      }),
    [
      files,
      scopeFiles,
      readPaths,
      baseModel,
      unreadOnly,
      hidePureMove,
      hideFunnelFiltered,
      funnelStageFilter,
      triageByPath,
      riskByPath,
      effectiveRiskCategory,
      effectiveRiskLevels,
      sortByChurn,
      viewMode,
    ],
  );

  useEffect(() => onOrderedPathsChange?.(orderedPaths), [orderedPaths, onOrderedPathsChange]);

  const index = useMemo(() => prepareFileSearch(filtered), [filtered]);
  const fileHits = useMemo(() => searchMode === "files" ? searchFiles(index, query) : [], [index, query, searchMode]);
  const changed = useChangedLineSearch(filtered, searchMode === "changes" ? query.trim() : "");
  const rows = useMemo<SearchRow[]>(() => {
    if (searchMode === "changes") return changed.hits.map(hit => {
      const start = hit.text.toLowerCase().indexOf(query.trim().toLowerCase());
      return {
        path: hit.path,
        title: `${hit.path.split("/").pop() || hit.path}:${hit.lineNumber} ${hit.side === "new" ? "+" : "-"}`,
        detail: hit.text,
        detailMatches: start < 0 ? [] : Array.from({ length: query.trim().length }, (_, i) => start + i),
        onSelect: () => onSelectChange?.(hit),
      };
    });
    return fileHits.map(hit => {
      const path = hit.obj.file.path;
      const name = path.split("/").pop() || path;
      const oldPath = hit.obj.file.oldPath;
      const oldMatch = hit[2]?.score > Math.max(hit[0]?.score ?? 0, hit[1]?.score ?? 0);
      return {
        path, title: name,
        metadata: getFileSearchMetadata(hit.obj.file),
        detail: oldMatch && oldPath ? oldPath : path,
        titleMatches: hit[1]?.indexes,
        detailMatches: oldMatch ? hit[2]?.indexes : hit[0]?.indexes,
        onSelect: () => handleSelectFile(path),
      };
    });
  }, [searchMode, changed.hits, query, fileHits, handleSelectFile, onSelectChange]);
  const treeScrollRef = useRef<HTMLDivElement>(null);
  const savedTreeScroll = useRef(0);
  useEffect(() => { if (!isSearching && treeScrollRef.current) treeScrollRef.current.scrollTop = savedTreeScroll.current; }, [isSearching]);
  const updateQuery = (next: string) => {
    if (!isSearching && next.trim()) savedTreeScroll.current = treeScrollRef.current?.scrollTop ?? 0;
    setQuery(next);
    setActiveIndex(0);
  };
  const handleSearchKey = (event: KeyboardEvent) => {
    if (event.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      updateQuery("");
      onSearchChange("");
      searchInputRef.current?.blur();
    } else if (isSearching && ["ArrowUp", "ArrowDown", "Enter"].includes(event.key)) {
      event.preventDefault();
      if (event.key === "Enter") rows[Math.min(activeIndex, rows.length - 1)]?.onSelect();
      else setActiveIndex(current => Math.max(0, Math.min(rows.length - 1,
        current + (event.key === "ArrowUp" ? -1 : 1))));
    }
  };
  const allDirPaths = useMemo(() => collectAllDirPaths(treeNodes), [treeNodes]);
  const activeScopeUnreadCount = useMemo(
    () => riskFilteredFiles.filter((f) => !readPaths.has(f.path)).length,
    [riskFilteredFiles, readPaths],
  );
  const funnelFilteredCount = useMemo(
    () => files.filter((f) => classifyFileFunnelStage(f, triageByPath) !== "l2").length,
    [files, triageByPath],
  );

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      setWidth(clampSidebarWidth(drag.startWidth + (e.clientX - drag.startX)));
    };
    const onPointerUp = () => {
      if (!dragStateRef.current) return;
      dragStateRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setWidth((current) => {
        writeMrViewPrefs({ sidebarWidth: current });
        onSidebarWidthChangeRef.current?.(current);
        return current;
      });
    };
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);
    return () => {
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  const handleDividerPointerDown = (e: PointerEvent) => {
    e.preventDefault();
    dragStateRef.current = { startX: e.clientX, startWidth: width };
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  };

  const handleDividerKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const delta = e.key === "ArrowLeft" ? -16 : 16;
    setWidth((prev) => {
      const next = clampSidebarWidth(prev + delta);
      writeMrViewPrefs({ sidebarWidth: next });
      onSidebarWidthChangeRef.current?.(next);
      return next;
    });
  };

  const handleDividerDblClick = () => {
    setWidth(DEFAULT_SIDEBAR_WIDTH);
    writeMrViewPrefs({ sidebarWidth: DEFAULT_SIDEBAR_WIDTH });
    onSidebarWidthChangeRef.current?.(DEFAULT_SIDEBAR_WIDTH);
  };

  const toggleDir = useCallback((dirPath: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(dirPath)) next.delete(dirPath);
      else next.add(dirPath);
      return next;
    });
  }, []);

  const expandAll = () => setCollapsedDirs(new Set());
  const collapseAll = () => setCollapsedDirs(new Set(allDirPaths));

  const handleSelectRiskCategory = useCallback((next: RiskCategoryFilter) => {
    setRiskCategory(next);
    if (next !== "risky") {
      setSelectedRiskLevels(new Set());
    }
  }, []);

  const handleToggleRiskLevel = useCallback((level: RiskLevelFilter) => {
    setSelectedRiskLevels((prev) => {
      const next = new Set(prev);
      if (next.has(level)) next.delete(level);
      else next.add(level);
      return next;
    });
  }, []);

  const fileListContent = useMemo(() => {
    const renderFileRow = (file: MrFileDiff, label: string, depth: number, showDirHint = false) => (
      <FileTreeRow
        key={file.path}
        file={file}
        label={label}
        depth={depth}
        showDirHint={showDirHint}
        viewMode={viewMode}
        isSelected={selectedPath === file.path}
        isRead={readPaths.has(file.path)}
        risk={riskByPath.get(file.path)}
        commentCount={commentCountsByPath?.get(file.path) ?? 0}
        isReviewing={reviewingPaths.has(file.path)}
        triage={triageByPath?.get(file.path)}
        t={t}
        onSelectFile={handleSelectFile}
        onToggleRead={handleToggleRead}
      />
    );

    const renderTreeNodes = (nodes: readonly FileTreeNode[], depth: number) =>
      nodes.map((node) => {
        if (node.type === "file") {
          return renderFileRow(node.file, node.name, depth, false);
        }
        const isCollapsed = collapsedDirs.has(node.path);
        return (
          <div key={`dir:${node.path}`} class="mr-tree-dir-group">
            <button
              type="button"
              class="mr-tree-dir-row"
              style={{ paddingLeft: `${8 + depth * 12}px` }}
              onClick={() => toggleDir(node.path)}
            >
              <span class="mr-tree-caret">{isCollapsed ? "▸" : "▾"}</span>
              <span class="mr-tree-dir-name mono">{node.name}</span>
            </button>
            {!isCollapsed && renderTreeNodes(node.children, depth + 1)}
          </div>
        );
      });

    if (filtered.length === 0) {
      return (
        <div class="mr-file-empty">
          {unreadOnly &&
          riskFilteredFiles.length > 0 &&
          activeScopeUnreadCount === 0
            ? t("mrAllFilesRead")
            : t("mrFilesEmpty")}
        </div>
      );
    }

    if (viewMode === "tree") {
      return renderTreeNodes(treeNodes, 0);
    }

    return (
      <>
        {changedFiles.length > 0 && (
          <div class="mr-flat-group">
            <div class="mr-flat-group-title">
              {t("mrFlatGroupChanged", { count: changedFiles.length })}
            </div>
            {changedFiles.map((f) => {
              const name = f.path.split("/").pop() || f.path;
              return renderFileRow(f, name, 0, true);
            })}
          </div>
        )}
        {movedFiles.length > 0 && (
          <div class="mr-flat-group">
            <div class="mr-flat-group-title">
              {t("mrFlatGroupMoved", { count: movedFiles.length })}
            </div>
            {movedFiles.map((f) => {
              const name = f.path.split("/").pop() || f.path;
              return renderFileRow(f, name, 0, true);
            })}
          </div>
        )}
      </>
    );
  }, [
    filtered,
    treeNodes,
    changedFiles,
    movedFiles,
    viewMode,
    collapsedDirs,
    selectedPath,
    readPaths,
    riskByPath,
    commentCountsByPath,
    reviewingPaths,
    triageByPath,
    unreadOnly,
    riskFilteredFiles.length,
    activeScopeUnreadCount,
    t,
    handleSelectFile,
    handleToggleRead,
    toggleDir,
  ]);

  const hiddenCount = files.length - riskFilteredFiles.length;
  const baseSummary =
    hiddenCount > 0
      ? t("mrFilterSummaryScoped", {
          unread: activeScopeUnreadCount,
          scope: riskFilteredFiles.length,
          hidden: hiddenCount,
          total: files.length,
        })
      : t("mrFilterSummaryAll", {
          unread: activeScopeUnreadCount,
          total: files.length,
        });
  const summaryText =
    filtered.length !== riskFilteredFiles.length
      ? `${baseSummary} · ${t("mrFilterSummaryShowing", { shown: filtered.length })}`
      : baseSummary;
  const searchSummary = searchMode === "changes" && changed.total > rows.length
    ? t("mrSearchPartial", { shown: rows.length, count: changed.total })
    : t("mrSearchResultCount", { count: rows.length });
  const stagePillLabel = formatStagePillLabel(funnelStageFilter, t);

  return (
    <div class="mr-file-sidebar-wrap" style={{ width: `${width}px` }}>
      <div class="mr-file-sidebar">
        <FileTreeFilterBar
          searchQuery={query}
          searchMode={searchMode}
          onSearchModeChange={(mode) => { setSearchMode(mode); setActiveIndex(0); }}
          onSearchKeyDown={handleSearchKey}
          unreadOnly={unreadOnly}
          hideFunnelFiltered={hideFunnelFiltered}
          funnelStageFilter={funnelStageFilter}
          funnelFilteredCount={funnelFilteredCount}
          activeScopeUnreadCount={activeScopeUnreadCount}
          sortByChurn={sortByChurn}
          viewMode={viewMode}
          showRiskFilterBar={showRiskFilterBar}
          effectiveRiskCategory={effectiveRiskCategory}
          selectedRiskLevels={selectedRiskLevels}
          riskStats={riskStats}
          summaryText={isSearching ? `${baseSummary} · ${searchSummary}` : summaryText}
          stagePillLabel={stagePillLabel}
          hasDirs={allDirPaths.length > 0}
          searchInputRef={searchInputRef}
          t={t}
          onSearchChange={updateQuery}
          onUnreadOnlyChange={onUnreadOnlyChange}
          onHideFunnelFilteredChange={onHideFunnelFilteredChange}
          onFunnelStageFilterChange={onFunnelStageFilterChange}
          onSortByChurnChange={onSortByChurnChange}
          onViewModeChange={onViewModeChange}
          onSelectRiskCategory={handleSelectRiskCategory}
          onToggleRiskLevel={handleToggleRiskLevel}
          onExpandAll={expandAll}
          onCollapseAll={collapseAll}
        />

        <div ref={treeScrollRef} class="mr-file-list" role="listbox" aria-label="Files" style={isSearching ? { display: "none" } : undefined}>
          <div class="mr-file-active-area">{fileListContent}</div>
        </div>
        {isSearching && <FileSearchResults rows={rows} searching={searchMode === "changes" && changed.searching}
          activeIndex={Math.min(activeIndex, Math.max(0, rows.length - 1))} onActivate={setActiveIndex} t={t} />}
      </div>

      <div
        class="mr-sidebar-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-valuenow={width}
        aria-valuemin={MIN_SIDEBAR_WIDTH}
        aria-valuemax={MAX_SIDEBAR_WIDTH}
        tabIndex={0}
        onPointerDown={handleDividerPointerDown}
        onKeyDown={handleDividerKeyDown}
        onDblClick={handleDividerDblClick}
      />
    </div>
  );
}
