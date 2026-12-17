/** @jsxImportSource preact */
import { useEffect, useMemo, useState } from "preact/hooks";
import type {
  EngineReviewResult,
  MrFileDiff,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";
import {
  buildSplitDiffRows,
  computeUnifiedIntralineMap,
  DEFAULT_DIFF_PAGE_LINES,
  isPureMoveFile,
  paginateDiffHunks,
  parseUnifiedDiffHunks,
  type IntralineSegment,
  type ParsedDiffLine,
} from "./diffUtils";
import { HunkReviewCard, type HunkEngineFindingState } from "./HunkReviewCard";

export type DiffViewMode = "split" | "unified";

export interface FileReviewRuntimeState {
  reviewing: boolean;
  engineStates: Array<{
    engineId: string;
    engineName: string;
    model?: string;
    status: "pending" | "running" | "cached" | "done" | "error";
    batchDone?: number;
    batchTotal?: number;
    result?: EngineReviewResult;
    error?: string;
  }>;
  synthesis: SynthesizedReviewResult | null;
  synthesizing: { engineId: string; engineName: string } | null;
  synthesisError: string | null;
  streamError: string | null;
}

export interface DiffViewerProps {
  file: MrFileDiff | null;
  pointerFile: MrFileDiff | null;
  isRead: boolean;
  lfsState: {
    expanding: boolean;
    error: string | null;
  };
  reviewState: FileReviewRuntimeState | null;
  aiEnabled: boolean;
  synthesizerEnabled: boolean;
  diffMode: DiffViewMode;
  wrapLines: boolean;
  t: TranslateFn;
  onDiffModeChange: (mode: DiffViewMode) => void;
  onWrapLinesChange: (wrap: boolean) => void;
  onToggleRead: (filePath: string) => void;
  onReviewFile: (filePath: string, opts?: { force?: boolean; forceSynthesis?: boolean }) => void;
  onRetryLfsExpand: (filePath: string) => void;
}

function renderHighlightedSegments(
  segments: readonly IntralineSegment[] | undefined,
  fallbackText: string,
  lineType: "add" | "del" | "context" | "no_newline",
) {
  if (!segments || segments.length === 0) {
    return fallbackText || " ";
  }
  const markClass =
    lineType === "add"
      ? "mr-intraline-mark mr-intraline-add"
      : lineType === "del"
        ? "mr-intraline-mark mr-intraline-del"
        : "mr-intraline-mark";
  return segments.map((seg, idx) =>
    seg.changed ? (
      <mark key={idx} class={markClass}>
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

export function DiffViewer({
  file,
  pointerFile,
  isRead,
  lfsState,
  reviewState,
  aiEnabled,
  synthesizerEnabled,
  diffMode,
  wrapLines,
  t,
  onDiffModeChange,
  onWrapLinesChange,
  onToggleRead,
  onReviewFile,
  onRetryLfsExpand,
}: DiffViewerProps) {
  const [page, setPage] = useState(1);
  const [showLfsPointerView, setShowLfsPointerView] = useState(false);

  useEffect(() => {
    setPage(1);
    setShowLfsPointerView(false);
  }, [file?.path, file?.lfs, file?.patch]);

  const effectiveFile = useMemo(() => {
    if (!file) return null;
    if (showLfsPointerView && pointerFile) return pointerFile;
    return file;
  }, [file, pointerFile, showLfsPointerView]);

  const hunks = useMemo(
    () => (effectiveFile ? parseUnifiedDiffHunks(effectiveFile.patch) : []),
    [effectiveFile],
  );

  const paginated = useMemo(
    () => paginateDiffHunks(hunks, page, DEFAULT_DIFF_PAGE_LINES),
    [hunks, page],
  );

  if (!file || !effectiveFile) {
    return (
      <div class="mr-diff-empty">
        <p>{t("mrSelectFilePrompt")}</p>
      </div>
    );
  }

  const pureMove = isPureMoveFile(effectiveFile);
  const isLfsFile = Boolean(file.isLfsPointer || file.lfs === "expanded");
  const isLfsExpanded = file.lfs === "expanded";
  const hasAnyFindings = Boolean(
    reviewState &&
      (reviewState.synthesis ||
        reviewState.engineStates.some((e) => e.result && e.result.items.length > 0)),
  );
  const hasSucceededEngine = Boolean(
    reviewState?.engineStates.some((e) => e.result && !e.result.error && e.result.items.length > 0),
  );

  const buildHunkEngineStates = (hunkIndex: number): HunkEngineFindingState[] => {
    if (!reviewState) return [];
    return reviewState.engineStates.map((eng) => ({
      engineId: eng.engineId,
      engineName: eng.engineName,
      model: eng.model ?? eng.result?.model,
      status: eng.status,
      batchDone: eng.batchDone,
      batchTotal: eng.batchTotal,
      item: eng.result?.items.find((it) => it.hunk === hunkIndex),
      error: eng.error ?? eng.result?.error,
    }));
  };

  return (
    <div class={`mr-diff-viewer ${wrapLines ? "is-wrapped" : "is-nowrap"}`}>
      <div class="mr-diff-header">
        <div class="mr-diff-file-title-wrap">
          <span class={`mr-status-badge mr-status-${file.status.toLowerCase()}`}>
            {file.status}
          </span>
          <span class="mr-diff-file-path mono">{file.path}</span>
          {file.oldPath && file.oldPath !== file.path && (
            <span class="mr-diff-rename-info mono">
              {t("mrRenamedFrom", { oldPath: file.oldPath })}
            </span>
          )}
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

          <button
            type="button"
            class={`btn btn-sm ${wrapLines ? "btn-primary" : ""}`}
            onClick={() => onWrapLinesChange(!wrapLines)}
          >
            {t("mrDiffWrap")}
          </button>

          <button
            type="button"
            class={`btn btn-sm ${isRead ? "mr-btn-read-active" : ""}`}
            onClick={() => onToggleRead(file.path)}
          >
            {isRead ? `✓ ${t("mrMarkUnread")}` : t("mrMarkRead")}
          </button>

          {!pureMove && hunks.length > 0 && (
            <>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                disabled={Boolean(reviewState?.reviewing) || !aiEnabled}
                onClick={() =>
                  onReviewFile(file.path, { force: hasAnyFindings })
                }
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

      {isLfsFile && (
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
            {isLfsExpanded && pointerFile && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => setShowLfsPointerView((v) => !v)}
              >
                {showLfsPointerView ? t("mrLfsViewDiff") : t("mrLfsViewPointer")}
              </button>
            )}
            {(!isLfsExpanded || lfsState.error) && !lfsState.expanding && (
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => onRetryLfsExpand(file.path)}
              >
                {t("mrLfsRetryExpand")}
              </button>
            )}
          </div>
        </div>
      )}

      {reviewState?.streamError && (
        <div class="notice error mr-diff-stream-error">{reviewState.streamError}</div>
      )}

      {paginated.totalPages > 1 && (
        <div class="mr-pagination-bar">
          <span class="mr-pagination-info">
            {t("mrPageInfo", {
              page: paginated.page,
              totalPages: paginated.totalPages,
              from: paginated.startLine,
              to: paginated.endLine,
              totalLines: paginated.totalLines,
            })}
          </span>
          <div class="mr-pagination-actions">
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t("mrPrevPage")}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page >= paginated.totalPages}
              onClick={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
            >
              {t("mrNextPage")}
            </button>
          </div>
        </div>
      )}

      <div class="mr-diff-body">
        {pureMove ? (
          <div class="mr-diff-notice">{t("mrPureMoveNotice")}</div>
        ) : hunks.length === 0 ? (
          <div class="mr-diff-notice">{t("mrEmptyPatchNotice")}</div>
        ) : (
          paginated.slices.map((slice) => {
            const hunk = slice.hunk;
            const unifiedHl =
              diffMode === "unified" ? computeUnifiedIntralineMap(slice.lines) : null;
            const splitRows =
              diffMode === "split" ? buildSplitDiffRows(slice.lines) : null;
            const hunkEngineStates = buildHunkEngineStates(hunk.index);

            return (
              <section key={`${hunk.index}-${paginated.page}`} class="mr-hunk-block">
                <div class="mr-hunk-header mono">
                  <span class="mr-hunk-index">{t("mrHunkLabel", { index: hunk.index })}</span>
                  <span class="mr-hunk-range">{hunk.header}</span>
                </div>

                {diffMode === "unified" ? (
                  <div class="mr-diff-table-scroll">
                    <table class="mr-diff-table mr-diff-unified mono">
                      <tbody>
                        {slice.lines.map((line: ParsedDiffLine, idx: number) => {
                          const prefix =
                            line.type === "add"
                              ? "+"
                              : line.type === "del"
                                ? "-"
                                : line.type === "context"
                                  ? " "
                                  : "";
                          const segs = unifiedHl?.get(line);
                          return (
                            <tr key={idx} class={`mr-line-row mr-line-${line.type}`}>
                              <td class="mr-ln">{line.oldLine ?? ""}</td>
                              <td class="mr-ln">{line.newLine ?? ""}</td>
                              <td class="mr-sign">{prefix}</td>
                              <td class="mr-code">
                                {renderHighlightedSegments(segs, line.content, line.type)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                ) : (
                  <div class="mr-diff-table-scroll">
                    <table class="mr-diff-table mr-diff-split mono">
                      <colgroup>
                        <col class="mr-col-ln" />
                        <col class="mr-col-code" />
                        <col class="mr-col-ln" />
                        <col class="mr-col-code" />
                      </colgroup>
                      <tbody>
                        {splitRows!.map((row, idx) => (
                          <tr key={idx} class="mr-split-row">
                            <td
                              class={`mr-ln ${row.left ? `mr-line-${row.left.type}` : "mr-line-empty"}`}
                            >
                              {row.left?.oldLine ?? ""}
                            </td>
                            <td
                              class={`mr-code ${row.left ? `mr-line-${row.left.type}` : "mr-line-empty"}`}
                            >
                              {row.left ? (
                                <>
                                  <span class="mr-inline-sign">
                                    {row.left.type === "del"
                                      ? "-"
                                      : row.left.type === "context"
                                        ? " "
                                        : ""}
                                  </span>
                                  {renderHighlightedSegments(
                                    row.leftSegments,
                                    row.left.content,
                                    row.left.type,
                                  )}
                                </>
                              ) : (
                                ""
                              )}
                            </td>
                            <td
                              class={`mr-ln ${row.right ? `mr-line-${row.right.type}` : "mr-line-empty"}`}
                            >
                              {row.right?.newLine ?? ""}
                            </td>
                            <td
                              class={`mr-code ${row.right ? `mr-line-${row.right.type}` : "mr-line-empty"}`}
                            >
                              {row.right ? (
                                <>
                                  <span class="mr-inline-sign">
                                    {row.right.type === "add"
                                      ? "+"
                                      : row.right.type === "context"
                                        ? " "
                                        : ""}
                                  </span>
                                  {renderHighlightedSegments(
                                    row.rightSegments,
                                    row.right.content,
                                    row.right.type,
                                  )}
                                </>
                              ) : (
                                ""
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {slice.isHunkEnd && (
                  <HunkReviewCard
                    hunkIndex={hunk.index}
                    synthesis={reviewState?.synthesis ?? null}
                    synthesizing={reviewState?.synthesizing ?? null}
                    synthesisError={reviewState?.synthesisError ?? null}
                    engineStates={hunkEngineStates}
                    t={t}
                  />
                )}
              </section>
            );
          })
        )}
      </div>

      {paginated.totalPages > 1 && (
        <div class="mr-pagination-bar mr-pagination-bottom">
          <span class="mr-pagination-info">
            {t("mrPageInfo", {
              page: paginated.page,
              totalPages: paginated.totalPages,
              from: paginated.startLine,
              to: paginated.endLine,
              totalLines: paginated.totalLines,
            })}
          </span>
          <div class="mr-pagination-actions">
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              {t("mrPrevPage")}
            </button>
            <button
              type="button"
              class="btn btn-sm"
              disabled={paginated.page >= paginated.totalPages}
              onClick={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
            >
              {t("mrNextPage")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
