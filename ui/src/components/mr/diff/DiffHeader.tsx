/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import type { MrFileDiff, MrShortcutsConfig, TranslateFn } from "../../../types";
import { copyTextFallback } from "../workspace/helpers";
import { formatShortcutLabel } from "../shortcuts";
import { DEFAULT_DIFF_FONT_SIZE, MAX_DIFF_FONT_SIZE, MIN_DIFF_FONT_SIZE } from "../viewPrefs";
import type { DiffViewMode, FileReviewRuntimeState } from "./viewer-types";

export interface DiffHeaderBarProps {
  file: MrFileDiff;
  isRead: boolean;
  diffMode: DiffViewMode;
  wrapLines: boolean;
  diffFontSize: number;
  activeShortcuts: MrShortcutsConfig;
  pureMove: boolean;
  hasHunks: boolean;
  reviewState: FileReviewRuntimeState | null;
  aiEnabled: boolean;
  synthesizerEnabled: boolean;
  hasAnyFindings: boolean;
  hasSucceededEngine: boolean;
  t: TranslateFn;
  onDiffModeChange: (mode: DiffViewMode) => void;
  onWrapLinesChange: (wrap: boolean) => void;
  onDiffFontSizeChange: (size: number) => void;
  onOpenFileComposer: () => void;
  onToggleRead: (filePath: string) => void;
  onReviewFile: (filePath: string, opts?: { force?: boolean; forceSynthesis?: boolean }) => void;
}

function CopyableFilePath({ path, previous, t }: {
  path: string;
  previous?: boolean;
  t: TranslateFn;
}) {
  const [feedback, setFeedback] = useState<"success" | "error" | null>(null);
  const timerRef = useRef<number | undefined>(undefined);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      window.clearTimeout(timerRef.current);
    };
  }, []);

  const copy = async () => {
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(path);
        copied = true;
      }
    } catch {
      // A browser policy can reject the clipboard operation.
    }
    if (!copied) copied = copyTextFallback(path, false);
    if (!mountedRef.current) return;
    window.clearTimeout(timerRef.current);
    setFeedback(copied ? "success" : "error");
    timerRef.current = window.setTimeout(() => setFeedback(null), 1800);
  };

  const filenameStart = path.lastIndexOf("/") + 1;
  const copyLabel = t(previous ? "mrCopyOldFilePath" : "mrCopyFilePath");
  const statusLabel = feedback ? t(feedback === "success" ? "mrFilePathCopied" : "mrFilePathCopyFailed") : "";
  return (
    <div class={`mr-copyable-file-path${previous ? " mr-diff-rename-info" : ""}`}>
      {previous && <span class="mr-diff-rename-prefix">{t("mrRenamedFromLabel")}</span>}
      <span
        class="mr-diff-file-path mono"
        title={previous ? t("mrRenamedFrom", { oldPath: path }) : path}
      >
        <span class="mr-diff-file-dir">{path.slice(0, filenameStart)}</span>
        <span class="mr-diff-file-basename">{path.slice(filenameStart)}</span>
      </span>
      <button
        type="button"
        class={`mr-copy-file-path-btn${feedback ? ` is-${feedback}` : ""}`}
        title={statusLabel || copyLabel}
        aria-label={copyLabel}
        onClick={() => void copy()}
      >
        {feedback === "success" ? "✓" : feedback === "error" ? "!" : (
          <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <rect x="8" y="8" width="12" height="12" rx="2" />
            <path d="M16 4H6a2 2 0 0 0-2 2v10" />
          </svg>
        )}
      </button>
      <span class="mr-file-path-copy-status" role="status">{statusLabel}</span>
    </div>
  );
}

export function DiffHeaderBar({
  file,
  isRead,
  diffMode,
  wrapLines,
  diffFontSize,
  activeShortcuts,
  pureMove,
  hasHunks,
  reviewState,
  aiEnabled,
  synthesizerEnabled,
  hasAnyFindings,
  hasSucceededEngine,
  t,
  onDiffModeChange,
  onWrapLinesChange,
  onDiffFontSizeChange,
  onOpenFileComposer,
  onToggleRead,
  onReviewFile,
}: DiffHeaderBarProps) {
  const withShortcut = (label: string, binding: string): string => {
    const formatted = formatShortcutLabel(binding);
    return formatted ? `${label} (${formatted})` : label;
  };

  return (
    <div class="mr-diff-header">
      <div class="mr-diff-file-title-wrap">
        <span class={`mr-status-badge mr-status-${file.status.toLowerCase()}`}>
          {file.status}
        </span>
        <div class="mr-diff-file-paths">
          <CopyableFilePath key={file.path} path={file.path} t={t} />
          {file.oldPath && file.oldPath !== file.path && (
            <CopyableFilePath key={`old:${file.oldPath}`} path={file.oldPath} previous t={t} />
          )}
        </div>
        <span class="mr-churn mono">
          <span class="mr-churn-plus">+{file.plus}</span>{" "}
          <span class="mr-churn-minus">-{file.minus}</span>
        </span>
      </div>

      <div class="mr-diff-toolbar">
        <div class="theme-segmented mr-diff-mode-seg" role="group">
          <button
            type="button"
            class={`theme-seg-btn ${diffMode === "split" ? "active" : ""}`}
            onClick={() => onDiffModeChange("split")}
          >
            {t("mrDiffSplit")}
          </button>
          <button
            type="button"
            class={`theme-seg-btn ${diffMode === "unified" ? "active" : ""}`}
            onClick={() => onDiffModeChange("unified")}
          >
            {t("mrDiffUnified")}
          </button>
        </div>

        <div
          class="theme-segmented mr-diff-font-seg"
          role="group"
          aria-label={t("mrDiffFontSizeLabel")}
        >
          <button
            type="button"
            class="theme-seg-btn"
            disabled={diffFontSize <= MIN_DIFF_FONT_SIZE}
            title={withShortcut(t("mrDiffFontSmallerTitle"), activeShortcuts.font_decrease)}
            onClick={() =>
              onDiffFontSizeChange(Math.max(MIN_DIFF_FONT_SIZE, diffFontSize - 1))
            }
          >
            A-
          </button>
          <button
            type="button"
            class="theme-seg-btn mono mr-diff-font-readout"
            title={withShortcut(t("mrDiffFontResetTitle"), activeShortcuts.font_reset)}
            onClick={() => onDiffFontSizeChange(DEFAULT_DIFF_FONT_SIZE)}
          >
            {diffFontSize}px
          </button>
          <button
            type="button"
            class="theme-seg-btn"
            disabled={diffFontSize >= MAX_DIFF_FONT_SIZE}
            title={withShortcut(t("mrDiffFontLargerTitle"), activeShortcuts.font_increase)}
            onClick={() =>
              onDiffFontSizeChange(Math.min(MAX_DIFF_FONT_SIZE, diffFontSize + 1))
            }
          >
            A+
          </button>
        </div>

        <button
          type="button"
          class={`btn btn-sm ${wrapLines ? "btn-primary" : ""}`}
          onClick={() => onWrapLinesChange(!wrapLines)}
        >
          {withShortcut(t("mrDiffWrap"), activeShortcuts.toggle_wrap)}
        </button>

        <button type="button" class="btn btn-sm" onClick={onOpenFileComposer}>
          {withShortcut(t("mrAddFileComment"), activeShortcuts.file_comment)}
        </button>

        <button
          type="button"
          class={`btn btn-sm ${isRead ? "mr-btn-read-active" : ""}`}
          onClick={() => onToggleRead(file.path)}
        >
          {withShortcut(
            isRead ? `✓ ${t("mrMarkUnread")}` : t("mrMarkRead"),
            activeShortcuts.toggle_read,
          )}
        </button>

        {!pureMove && hasHunks && (
          <>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              disabled={Boolean(reviewState?.reviewing) || !aiEnabled}
              onClick={() => onReviewFile(file.path, { force: hasAnyFindings })}
            >
              {reviewState?.reviewing
                ? t("mrReviewingBtn")
                : hasAnyFindings
                  ? t("mrRereviewFileBtn")
                  : t("mrReviewFileBtn")}
            </button>
            {synthesizerEnabled && hasSucceededEngine && !reviewState?.reviewing && (
              <button
                type="button"
                class="btn btn-sm"
                disabled={!aiEnabled}
                onClick={() => onReviewFile(file.path, { forceSynthesis: true })}
              >
                {t("mrResynthesizeBtn")}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export interface LfsStatusBarProps {
  filePath: string;
  lfsState: { expanding: boolean; error: string | null };
  isLfsExpanded: boolean;
  hasPointerFile: boolean;
  showLfsPointerView: boolean;
  t: TranslateFn;
  onTogglePointerView: () => void;
  onRetryLfsExpand: (filePath: string) => void;
}

export function LfsStatusBar({
  filePath,
  lfsState,
  isLfsExpanded,
  hasPointerFile,
  showLfsPointerView,
  t,
  onTogglePointerView,
  onRetryLfsExpand,
}: LfsStatusBarProps) {
  return (
    <div class={`mr-lfs-bar ${lfsState.error ? "is-error" : ""}`}>
      <div class="mr-lfs-bar-left">
        <span class="mr-mini-badge lfs">LFS</span>
        {lfsState.expanding ? (
          <span>
            <span class="mr-mini-spinner" aria-hidden="true" /> {t("mrLfsExpanding")}
          </span>
        ) : lfsState.error ? (
          <span class="mr-lfs-error">{t("mrLfsExpandError", { err: lfsState.error })}</span>
        ) : isLfsExpanded ? (
          <span>{t("mrLfsExpandedLabel")}</span>
        ) : (
          <span>{t("mrLfsPointerLabel")}</span>
        )}
      </div>
      <div class="mr-lfs-bar-actions">
        {isLfsExpanded && hasPointerFile && (
          <button type="button" class="btn btn-sm" onClick={onTogglePointerView}>
            {showLfsPointerView ? t("mrLfsViewDiff") : t("mrLfsViewPointer")}
          </button>
        )}
        {(!isLfsExpanded || lfsState.error) && !lfsState.expanding && (
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => onRetryLfsExpand(filePath)}
          >
            {t("mrLfsRetryExpand")}
          </button>
        )}
      </div>
    </div>
  );
}

export interface DiffPaginationBarProps {
  page: number;
  totalPages: number;
  startLine: number;
  endLine: number;
  totalLines: number;
  bottom?: boolean;
  t: TranslateFn;
  onPrev: () => void;
  onNext: () => void;
}

export function DiffPaginationBar({
  page,
  totalPages,
  startLine,
  endLine,
  totalLines,
  bottom,
  t,
  onPrev,
  onNext,
}: DiffPaginationBarProps) {
  if (totalPages <= 1) return null;
  return (
    <div class={`mr-pagination-bar${bottom ? " mr-pagination-bottom" : ""}`}>
      <span class="mr-pagination-info">
        {t("mrPageInfo", {
          page,
          totalPages,
          from: startLine,
          to: endLine,
          totalLines,
        })}
      </span>
      <div class="mr-pagination-actions">
        <button
          type="button"
          class="btn btn-sm"
          disabled={page <= 1}
          onClick={onPrev}
        >
          {t("mrPrevPage")}
        </button>
        <button
          type="button"
          class="btn btn-sm"
          disabled={page >= totalPages}
          onClick={onNext}
        >
          {t("mrNextPage")}
        </button>
      </div>
    </div>
  );
}
