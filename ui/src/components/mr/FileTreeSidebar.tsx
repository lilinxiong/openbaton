/** @jsxImportSource preact */
import type { RefObject } from "preact";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MrFileDiff, ReviewRisk, TranslateFn } from "../../types";
import {
  buildCompressedFileTree,
  collectAllDirPaths,
  getRiskBadgeClass,
  isPureMoveFile,
  riskLabel,
  type FileTreeNode,
} from "./diffUtils";

const SIDEBAR_WIDTH_STORAGE_KEY = "openbaton.mr.sidebarWidth";
const DEFAULT_SIDEBAR_WIDTH = 284;
const MIN_SIDEBAR_WIDTH = 200;
const MAX_SIDEBAR_WIDTH = 520;

export type FileTreeViewMode = "tree" | "flat";

export interface FileTreeSidebarProps {
  files: readonly MrFileDiff[];
  selectedPath: string | null;
  readPaths: ReadonlySet<string>;
  riskByPath: ReadonlyMap<string, ReviewRisk>;
  commentCountsByPath?: ReadonlyMap<string, number>;
  reviewingPaths: ReadonlySet<string>;
  searchQuery: string;
  unreadOnly: boolean;
  hidePureMove: boolean;
  sortByChurn: boolean;
  viewMode: FileTreeViewMode;
  searchInputRef: RefObject<HTMLInputElement | null>;
  t: TranslateFn;
  onSelectFile: (filePath: string) => void;
  onToggleRead: (filePath: string) => void;
  onSearchChange: (query: string) => void;
  onUnreadOnlyChange: (val: boolean) => void;
  onHidePureMoveChange: (val: boolean) => void;
  onSortByChurnChange: (val: boolean) => void;
  onViewModeChange: (mode: FileTreeViewMode) => void;
}

function clampWidth(width: number): number {
  if (!Number.isFinite(width)) return DEFAULT_SIDEBAR_WIDTH;
  return Math.min(MAX_SIDEBAR_WIDTH, Math.max(MIN_SIDEBAR_WIDTH, Math.round(width)));
}

function readStoredSidebarWidth(): number {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY);
    if (!raw) return DEFAULT_SIDEBAR_WIDTH;
    return clampWidth(Number(raw));
  } catch {
    return DEFAULT_SIDEBAR_WIDTH;
  }
}

function writeStoredSidebarWidth(width: number): void {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(clampWidth(width)));
  } catch {
    // ignore storage errors
  }
}

function churnComparator(a: MrFileDiff, b: MrFileDiff): number {
  const diff = b.plus + b.minus - (a.plus + a.minus);
  return diff !== 0 ? diff : a.path.localeCompare(b.path);
}

export function filterAndSortMrFiles(params: {
  files: readonly MrFileDiff[];
  readPaths: ReadonlySet<string>;
  searchQuery: string;
  unreadOnly: boolean;
  hidePureMove: boolean;
  sortByChurn: boolean;
  viewMode: FileTreeViewMode;
}): {
  filtered: MrFileDiff[];
  orderedPaths: string[];
  changedFiles: MrFileDiff[];
  movedFiles: MrFileDiff[];
} {
  const q = params.searchQuery.trim().toLowerCase();
  const filtered = params.files.filter((file) => {
    if (params.unreadOnly && params.readPaths.has(file.path)) return false;
    if (params.hidePureMove && isPureMoveFile(file)) return false;
    if (
      q &&
      !file.path.toLowerCase().includes(q) &&
      !(file.oldPath && file.oldPath.toLowerCase().includes(q))
    ) {
      return false;
    }
    return true;
  });

  const changedFiles = filtered.filter((f) => !isPureMoveFile(f));
  const movedFiles = filtered.filter((f) => isPureMoveFile(f));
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

  return { filtered, orderedPaths, changedFiles, movedFiles };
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
  commentCountsByPath,
  reviewingPaths,
  searchQuery,
  unreadOnly,
  hidePureMove,
  sortByChurn,
  viewMode,
  searchInputRef,
  t,
  onSelectFile,
  onToggleRead,
  onSearchChange,
  onUnreadOnlyChange,
  onHidePureMoveChange,
  onSortByChurnChange,
  onViewModeChange,
}: FileTreeSidebarProps) {
  const [width, setWidth] = useState<number>(() => readStoredSidebarWidth());
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => new Set());
  const [archiveExpanded, setArchiveExpanded] = useState<boolean>(false);
  const dragStateRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const unreadSource = useMemo(
    () => files.filter((f) => !readPaths.has(f.path)),
    [files, readPaths],
  );
  const archivedSource = useMemo(
    () => files.filter((f) => readPaths.has(f.path)),
    [files, readPaths],
  );

  const { filtered, changedFiles, movedFiles } = useMemo(
    () =>
      filterAndSortMrFiles({
        files: unreadSource,
        readPaths,
        searchQuery,
        unreadOnly: false,
        hidePureMove,
        sortByChurn,
        viewMode,
      }),
    [unreadSource, readPaths, searchQuery, hidePureMove, sortByChurn, viewMode],
  );

  const archivedFiles = useMemo(() => {
    if (unreadOnly || archivedSource.length === 0) return [];
    const { changedFiles: archChanged, movedFiles: archMoved } = filterAndSortMrFiles({
      files: archivedSource,
      readPaths,
      searchQuery,
      unreadOnly: false,
      hidePureMove,
      sortByChurn,
      viewMode: "flat",
    });
    return [...archChanged, ...archMoved];
  }, [unreadOnly, archivedSource, readPaths, searchQuery, hidePureMove, sortByChurn]);

  const treeNodes = useMemo(
    () => buildCompressedFileTree(filtered, sortByChurn ? churnComparator : undefined),
    [filtered, sortByChurn],
  );
  const allDirPaths = useMemo(() => collectAllDirPaths(treeNodes), [treeNodes]);

  useEffect(() => {
    const onPointerMove = (e: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      const next = clampWidth(drag.startWidth + (e.clientX - drag.startX));
      setWidth(next);
    };
    const onPointerUp = () => {
      if (!dragStateRef.current) return;
      dragStateRef.current = null;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      setWidth((current) => {
        writeStoredSidebarWidth(current);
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
        const next = clampWidth(prev - 16);
        writeStoredSidebarWidth(next);
        return next;
      });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      setWidth((prev) => {
        const next = clampWidth(prev + 16);
        writeStoredSidebarWidth(next);
        return next;
      });
    }
  };

  const handleDividerDblClick = () => {
    setWidth(DEFAULT_SIDEBAR_WIDTH);
    writeStoredSidebarWidth(DEFAULT_SIDEBAR_WIDTH);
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

  const renderFileRow = (file: MrFileDiff, label: string, depth: number, showDirHint = false) => {
    const isSelected = selectedPath === file.path;
    const isRead = readPaths.has(file.path);
    const risk = riskByPath.get(file.path);
    const commentCount = commentCountsByPath?.get(file.path) ?? 0;
    const isReviewing = reviewingPaths.has(file.path);
    const isLfs = Boolean(file.isLfsPointer || file.lfs === "expanded");
    const pureMove = isPureMoveFile(file);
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
            {pureMove && <span class="mr-mini-badge move">MV</span>}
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
          {risk && (
            <span class={getRiskBadgeClass(risk)} title={riskLabel(risk, t)}>
              {riskLabel(risk, t)}
            </span>
          )}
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
              {t("mrFilterUnreadOnly")}
            </button>
            <button
              type="button"
              class={`mr-chip ${hidePureMove ? "active" : ""}`}
              onClick={() => onHidePureMoveChange(!hidePureMove)}
            >
              {t("mrFilterHidePureMove")}
            </button>
            <button
              type="button"
              class={`mr-chip ${sortByChurn ? "active" : ""}`}
              onClick={() => onSortByChurnChange(!sortByChurn)}
            >
              {t("mrFilterSortByChurn")}
            </button>
          </div>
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
                {archivedSource.length > 0 && unreadSource.length === 0 && !searchQuery.trim()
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

          {!unreadOnly && archivedFiles.length > 0 && (
            <div class="mr-archive-section">
              <button
                type="button"
                class="mr-archive-toggle"
                aria-expanded={archiveExpanded}
                onClick={() => setArchiveExpanded((prev) => !prev)}
              >
                <span class="mr-tree-caret">{archiveExpanded ? "▾" : "▸"}</span>
                <span>{t("mrArchivedReadGroup", { count: archivedFiles.length })}</span>
              </button>
              {archiveExpanded && (
                <div class="mr-archive-list">
                  {archivedFiles.map((f) => {
                    const name = f.path.split("/").pop() || f.path;
                    return renderFileRow(f, name, 0, true);
                  })}
                </div>
              )}
            </div>
          )}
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
