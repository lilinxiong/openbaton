/** @jsxImportSource preact */
import type { RefObject } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { FileTriageEntry, MrFileDiff, ReviewRisk, TranslateFn } from "../../types";
import {
  buildCompressedFileTree,
  classifyMoveFile,
  collectAllDirPaths,
  getRiskBadgeClass,
  isTrivialMoveFile,
  parseUnifiedDiffHunks,
  riskLabel,
  type FileTreeNode,
} from "./diffUtils";

import {
  clampSidebarWidth,
  DEFAULT_SIDEBAR_WIDTH,
  MAX_SIDEBAR_WIDTH,
  MIN_SIDEBAR_WIDTH,
  readMrViewPrefs,
  writeMrViewPrefs,
} from "./viewPrefs";

export type FileTreeViewMode = "tree" | "flat";
export type FunnelStageFilter = "all" | "prefilter" | "l0" | "l1" | "deep";
export type RiskCategoryFilter = "all" | "risky" | "clean";
export type RiskLevelFilter = "high" | "medium" | "low";

const EMPTY_RISK_LEVELS: ReadonlySet<RiskLevelFilter> = new Set();

function isRiskyLevel(risk: ReviewRisk | undefined): risk is RiskLevelFilter {
  return risk === "high" || risk === "medium" || risk === "low";
}

function matchesRiskFilter(
  risk: ReviewRisk | undefined,
  riskCategory: RiskCategoryFilter,
  selectedRiskLevels?: ReadonlySet<RiskLevelFilter>,
): boolean {
  if (riskCategory === "all") return true;
  if (riskCategory === "clean") return risk === "none";
  if (!isRiskyLevel(risk)) return false;
  if (!selectedRiskLevels || selectedRiskLevels.size === 0) return true;
  return selectedRiskLevels.has(risk);
}

function getFileRowRiskBadge(
  risk: ReviewRisk,
  t: TranslateFn,
): { label: string; title: string } {
  switch (risk) {
    case "high":
      return { label: t("mrRiskBadgeP0"), title: t("mrRiskTitleP0") };
    case "medium":
      return { label: t("mrRiskBadgeP1"), title: t("mrRiskTitleP1") };
    case "low":
      return { label: t("mrRiskBadgeP2"), title: t("mrRiskTitleP2") };
    default: {
      const label = riskLabel(risk, t);
      return { label, title: label };
    }
  }
}

export function classifyFileFunnelStage(
  file: MrFileDiff,
  triageByPath?: ReadonlyMap<string, FileTriageEntry>,
): "l0" | "l1" | "l2" {
  const triage = triageByPath?.get(file.path);
  if (triage?.skipDeepCr) {
    return triage.layer === "l0" ? "l0" : "l1";
  }
  if (isTrivialMoveFile(file) || parseUnifiedDiffHunks(file.patch).length === 0) {
    return "l0";
  }
  return "l2";
}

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

function churnComparator(a: MrFileDiff, b: MrFileDiff): number {
  const diff = b.plus + b.minus - (a.plus + a.minus);
  return diff !== 0 ? diff : a.path.localeCompare(b.path);
}

function selectScopeFiles(params: {
  files: readonly MrFileDiff[];
  hidePureMove?: boolean;
  hideFunnelFiltered?: boolean;
  funnelStageFilter?: FunnelStageFilter;
  triageByPath?: ReadonlyMap<string, FileTriageEntry>;
}): MrFileDiff[] {
  const stageFilter = params.funnelStageFilter ?? "all";
  return params.files.filter((file) => {
    if (params.hidePureMove && isTrivialMoveFile(file)) return false;
    const fileStage = classifyFileFunnelStage(file, params.triageByPath);
    if (params.hideFunnelFiltered && fileStage !== "l2") return false;
    if (stageFilter !== "all") {
      if (stageFilter === "prefilter" && fileStage === "l2") return false;
      if (stageFilter === "l0" && fileStage !== "l0") return false;
      if (stageFilter === "l1" && fileStage !== "l1") return false;
      if (stageFilter === "deep" && fileStage !== "l2") return false;
    }
    return true;
  });
}

export function filterAndSortMrFiles(params: {
  files: readonly MrFileDiff[];
  readPaths: ReadonlySet<string>;
  searchQuery: string;
  unreadOnly: boolean;
  hidePureMove?: boolean;
  hideFunnelFiltered?: boolean;
  funnelStageFilter?: FunnelStageFilter;
  triageByPath?: ReadonlyMap<string, FileTriageEntry>;
  riskByPath?: ReadonlyMap<string, ReviewRisk>;
  riskCategory?: RiskCategoryFilter;
  selectedRiskLevels?: ReadonlySet<RiskLevelFilter>;
  sortByChurn: boolean;
  viewMode: FileTreeViewMode;
}): {
  scopeFiles: MrFileDiff[];
  riskFilteredFiles: MrFileDiff[];
  filtered: MrFileDiff[];
  orderedPaths: string[];
  changedFiles: MrFileDiff[];
  movedFiles: MrFileDiff[];
} {
  const q = params.searchQuery.trim().toLowerCase();
  // Stage 1: scope exclusions determine the active reviewable denominator and risk counts.
  const scopeFiles = selectScopeFiles(params);
  const riskCategory = params.riskCategory ?? "all";
  const riskFilteredFiles =
    riskCategory === "all"
      ? scopeFiles
      : scopeFiles.filter((file) =>
          matchesRiskFilter(
            params.riskByPath?.get(file.path),
            riskCategory,
            params.selectedRiskLevels,
          ),
        );

  // Stage 2: view-level narrowing (unread-only + search query) within the active risk scope.
  const filtered = riskFilteredFiles.filter((file) => {
    if (params.unreadOnly && params.readPaths.has(file.path)) return false;
    if (
      q &&
      !file.path.toLowerCase().includes(q) &&
      !(file.oldPath && file.oldPath.toLowerCase().includes(q))
    ) {
      return false;
    }
    return true;
  });

  const changedFiles = filtered.filter((f) => !isTrivialMoveFile(f));
  const movedFiles = filtered.filter((f) => isTrivialMoveFile(f));
  if (params.sortByChurn) {
    changedFiles.sort(churnComparator);
    movedFiles.sort(churnComparator);
  }

  let orderedPaths: string[];
  if (params.viewMode === "flat") {
    orderedPaths = [...changedFiles, ...movedFiles].map((f) => f.path);
  } else {
    const tree = buildCompressedFileTree(
      filtered,
      params.sortByChurn ? churnComparator : undefined,
    );
    orderedPaths = flattenTreePaths(tree);
  }

  return { scopeFiles, riskFilteredFiles, filtered, orderedPaths, changedFiles, movedFiles };
}

function flattenTreePaths(nodes: readonly FileTreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: readonly FileTreeNode[]) => {
    for (const node of list) {
      if (node.type === "file") {
        paths.push(node.path);
      } else {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return paths;
}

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
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);
  const onSidebarWidthChangeRef = useRef(onSidebarWidthChange);
  onSidebarWidthChangeRef.current = onSidebarWidthChange;

  useEffect(() => {
    if (sidebarWidth === undefined || dragStateRef.current) return;
    const clamped = clampSidebarWidth(sidebarWidth);
    setWidth(clamped);
  }, [sidebarWidth]);

  const scopeFiles = useMemo(
    () =>
      selectScopeFiles({
        files,
        hidePureMove,
        hideFunnelFiltered,
        funnelStageFilter,
        triageByPath,
      }),
    [files, hidePureMove, hideFunnelFiltered, funnelStageFilter, triageByPath],
  );

  const riskStats = useMemo(() => {
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    let clean = 0;
    for (const file of scopeFiles) {
      const risk = riskByPath.get(file.path);
      if (risk === "high") p0 += 1;
      else if (risk === "medium") p1 += 1;
      else if (risk === "low") p2 += 1;
      else if (risk === "none") clean += 1;
    }
    return {
      total: scopeFiles.length,
      riskyCount: p0 + p1 + p2,
      cleanCount: clean,
      p0Count: p0,
      p1Count: p1,
      p2Count: p2,
    };
  }, [scopeFiles, riskByPath]);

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

  const { riskFilteredFiles, filtered, changedFiles, movedFiles } = useMemo(
    () =>
      filterAndSortMrFiles({
        files,
        readPaths,
        searchQuery,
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
      readPaths,
      searchQuery,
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

  const treeNodes = useMemo(
    () => buildCompressedFileTree(filtered, sortByChurn ? churnComparator : undefined),
    [filtered, sortByChurn],
  );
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
      const next = clampSidebarWidth(drag.startWidth + (e.clientX - drag.startX));
      setWidth(next);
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
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      setWidth((prev) => {
        const next = clampSidebarWidth(prev - 16);
        writeMrViewPrefs({ sidebarWidth: next });
        onSidebarWidthChangeRef.current?.(next);
        return next;
      });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setWidth((prev) => {
        const next = clampSidebarWidth(prev + 16);
        writeMrViewPrefs({ sidebarWidth: next });
        onSidebarWidthChangeRef.current?.(next);
        return next;
      });
    }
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

  const renderFileRow = (file: MrFileDiff, label: string, depth: number, showDirHint = false) => {
    const isSelected = selectedPath === file.path;
    const isRead = readPaths.has(file.path);
    const risk = riskByPath.get(file.path);
    const commentCount = commentCountsByPath?.get(file.path) ?? 0;
    const isReviewing = reviewingPaths.has(file.path);
    const isLfs = Boolean(file.isLfsPointer || file.lfs === "expanded");
    const moveKind = classifyMoveFile(file);
    const triage = triageByPath?.get(file.path);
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
        key={file.path}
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
  };

  const renderTreeNodes = (nodes: readonly FileTreeNode[], depth: number) => {
    return nodes.map((node) => {
      if (node.type === "file") {
        return renderFileRow(node.file, node.name, depth, false);
      }
      const isCollapsed = collapsedDirs.has(node.path) && !searchQuery.trim();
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
  };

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

  const stagePillLabel = (() => {
    if (funnelStageFilter === "all") return "";
    const key = `mrFunnelFilterPill_${funnelStageFilter}`;
    const translated = t(key);
    if (translated !== key) return translated;
    if (funnelStageFilter === "l1") return t("mrFunnelPrefilterAiTitle");
    if (funnelStageFilter === "l0") return t("mrFunnelPrefilterRuleTitle");
    return translated;
  })();

  return (
    <div class="mr-file-sidebar-wrap" style={{ width: `${width}px` }}>
      <div class="mr-file-sidebar">
        <div class="mr-file-controls">
          <input
            ref={searchInputRef}
            type="search"
            class="input mr-file-search"
            value={searchQuery}
            placeholder={t("mrSearchFilesPlaceholder")}
            onInput={(e) => onSearchChange((e.currentTarget as HTMLInputElement).value)}
          />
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
                  onClick={() => handleSelectRiskCategory("all")}
                >
                  {t("mrRiskFilterAll", { count: riskStats.total })}
                </button>
                <button
                  type="button"
                  class={`mr-chip ${effectiveRiskCategory === "risky" ? "active" : ""}`}
                  aria-pressed={effectiveRiskCategory === "risky"}
                  onClick={() => handleSelectRiskCategory("risky")}
                >
                  {t("mrRiskFilterRisky", { count: riskStats.riskyCount })}
                </button>
                <button
                  type="button"
                  class={`mr-chip ${effectiveRiskCategory === "clean" ? "active" : ""}`}
                  aria-pressed={effectiveRiskCategory === "clean"}
                  onClick={() => handleSelectRiskCategory("clean")}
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
                    onClick={() => handleToggleRiskLevel("high")}
                  >
                    {`${t("mrRiskBadgeP0")} (${riskStats.p0Count})`}
                  </button>
                  <button
                    type="button"
                    class={`mr-chip mr-risk-pill mr-risk-pill-p1 ${selectedRiskLevels.has("medium") ? "active" : ""}`}
                    aria-pressed={selectedRiskLevels.has("medium")}
                    title={t("mrRiskTitleP1")}
                    onClick={() => handleToggleRiskLevel("medium")}
                  >
                    {`${t("mrRiskBadgeP1")} (${riskStats.p1Count})`}
                  </button>
                  <button
                    type="button"
                    class={`mr-chip mr-risk-pill mr-risk-pill-p2 ${selectedRiskLevels.has("low") ? "active" : ""}`}
                    aria-pressed={selectedRiskLevels.has("low")}
                    title={t("mrRiskTitleP2")}
                    onClick={() => handleToggleRiskLevel("low")}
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
            {viewMode === "tree" && allDirPaths.length > 0 && (
              <div class="mr-tree-actions">
                <button type="button" class="btn btn-sm" onClick={expandAll} title={t("mrExpandAll")}>
                  {t("mrExpandAll")}
                </button>
                <button type="button" class="btn btn-sm" onClick={collapseAll} title={t("mrCollapseAll")}>
                  {t("mrCollapseAll")}
                </button>
              </div>
            )}
          </div>
        </div>

        <div class="mr-file-list" role="listbox" aria-label="Files">
          <div class="mr-file-active-area">
            {filtered.length === 0 ? (
              <div class="mr-file-empty">
                {unreadOnly &&
                riskFilteredFiles.length > 0 &&
                activeScopeUnreadCount === 0 &&
                !searchQuery.trim()
                  ? t("mrAllFilesRead")
                  : t("mrFilesEmpty")}
              </div>
            ) : viewMode === "tree" ? (
              renderTreeNodes(treeNodes, 0)
            ) : (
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
            )}
          </div>
        </div>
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
