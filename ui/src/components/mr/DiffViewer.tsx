/** @jsxImportSource preact */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import { DEFAULT_MR_SHORTCUTS, formatShortcutLabel } from "./shortcuts";
import {
  buildSplitDiffRows,
  classifyMoveFile,
  computeUnifiedIntralineMap,
  DEFAULT_DIFF_PAGE_LINES,
  isPureMoveFile,
  paginateDiffHunks,
  parseUnifiedDiffHunks,
} from "./diffUtils";
import { HunkReviewCard } from "./HunkReviewCard";
import { DiffHeaderBar, DiffPaginationBar, LfsStatusBar } from "./diff/DiffHeader";
import { collectFileLevelAiFindings, partitionHunkAnnotations } from "./diff/diff-helpers";
import { useSplitDiffScroll } from "./diff/diff-scroll";
import { InlineCommentThread } from "./diff/InlineCommentThread";
import { FileAnnotationsSection } from "./diff/InlineFindingCard";
import { SplitDiffTable } from "./diff/SplitDiffTable";
import { UnifiedDiffTable } from "./diff/UnifiedDiffTable";
import { useDiffComments } from "./diff/use-diff-comments";
import { CONTEXT_STEP, getContextWindow } from "./diff/file-context";
import { useFileContext, type FileContextRequest } from "./diff/use-file-context";
import { changeTargetSelector, findChangeTargetPage } from "./diff/change-target";
import type { ChangeTarget } from "./useChangedLineSearch";
import type { FileTriageEntry } from "../../types";
import type {
  DiffViewMode,
  DiffViewerProps as BaseDiffViewerProps,
  FileReviewRuntimeState,
} from "./diff/viewer-types";

export interface DiffViewerProps extends BaseDiffViewerProps {
  fileTriage?: FileTriageEntry | null;
  searchTarget?: ChangeTarget | null;
  fileContextRequest?: FileContextRequest | null;
  onSearchTargetConsumed?: (target: ChangeTarget) => void;
}

export type { DiffViewMode, FileReviewRuntimeState };

export function DiffViewer({
  file,
  pointerFile,
  fileTriage,
  searchTarget,
  fileContextRequest,
  onSearchTargetConsumed,
  isRead,
  lfsState,
  reviewState,
  enginePresetsById,
  fileComments,
  focusedCommentId,
  aiEnabled,
  synthesizerEnabled,
  diffMode,
  wrapLines,
  diffFontSize,
  showNoneFindings,
  shortcuts,
  fileCommentSignal,
  t,
  onDiffModeChange,
  onWrapLinesChange,
  onDiffFontSizeChange,
  onShowNoneFindingsChange,
  onToggleRead,
  onReviewFile,
  onRetryLfsExpand,
  onSaveComment,
  onDeleteComment,
}: DiffViewerProps) {
  const [page, setPage] = useState(1);
  const [showLfsPointerView, setShowLfsPointerView] = useState(false);
  const activeShortcuts = shortcuts ?? DEFAULT_MR_SHORTCUTS;

  const {
    composer,
    savingComment,
    deletingCommentId,
    commentError,
    commentTextareaRef,
    openFileComposer,
    openHunkComposer,
    openLineComposer,
    openEditComposer,
    handleCancelComposer,
    handleChangeComposerBody,
    handleSubmitComposer,
    handleDeleteCommentClick,
    handleAdoptFinding,
  } = useDiffComments({
    file,
    fileComments,
    fileCommentSignal,
    onSaveComment,
    onDeleteComment,
  });

  const {
    viewerRef,
    diffBodyRef,
    splitDockedScrollRef,
    splitScrollMetrics,
    measureViewportAndSplit,
    handleSplitHalfScroll,
    handleDockedScrollbarScroll,
    handleSplitWheel,
  } = useSplitDiffScroll({
    diffMode,
    wrapLines,
    filePath: file?.path,
    filePatch: file?.patch,
    fileLfs: file?.lfs,
    diffFontSize,
    page,
    showLfsPointerView,
    reviewState,
    commentsCount: fileComments.length,
    composer,
  });

  useLayoutEffect(() => {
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

  const contextAnchor = useRef<{ path: string | undefined; key: string; top: number } | null>(null);
  const captureContextAnchor = useCallback(() => {
    const body = diffBodyRef.current;
    if (!body || body.scrollTop === 0) return;
    const viewport = body.getBoundingClientRect();
    const nodes = body.querySelectorAll<HTMLElement>("[data-context-anchor]");
    for (const node of nodes) {
      const rect = node.getBoundingClientRect();
      if (rect.bottom >= viewport.top) {
        contextAnchor.current = { path: file?.path, key: node.dataset.contextAnchor!, top: rect.top };
        return;
      }
    }
  }, [diffBodyRef, file?.path]);
  const fileContext = useFileContext(
    fileContextRequest,
    file && hunks.length > 0 && !showLfsPointerView && !file.isLfsPointer && !file.lfs && !isPureMoveFile(file)
      ? file.path : undefined,
    hunks,
    captureContextAnchor,
  );

  useLayoutEffect(() => {
    const anchor = contextAnchor.current;
    contextAnchor.current = null;
    measureViewportAndSplit();
    if (!anchor || anchor.path !== file?.path) return;
    const body = diffBodyRef.current;
    const node = body?.querySelector<HTMLElement>(`[data-context-anchor="${anchor.key}"]`);
    if (body && node) body.scrollTop += node.getBoundingClientRect().top - anchor.top;
  }, [fileContext.blobs, fileContext.records, fileContext.expansions, diffBodyRef, file?.path, measureViewportAndSplit]);

  const expandContext = (hunkIndex: number, side: "before" | "after", count: number) => {
    captureContextAnchor();
    fileContext.expand(hunkIndex, side, Math.min(CONTEXT_STEP, count));
  };

  // If user jumps to a focused comment, ensure the page containing its hunk is active and scroll to it
  useEffect(() => {
    if (!focusedCommentId || !effectiveFile) return;
    const target = fileComments.find((c) => c.id === focusedCommentId);
    if (!target) return;
    if (target.hunkIndex !== undefined && hunks.length > 0) {
      for (let p = 1; p <= hunks.length; p += 1) {
        const sliced = paginateDiffHunks(hunks, p, DEFAULT_DIFF_PAGE_LINES);
        if (sliced.slices.some((s) => s.hunk.index === target.hunkIndex)) {
          setPage(p);
          break;
        }
        if (p >= sliced.totalPages) break;
      }
    }
    const timer = window.setTimeout(() => {
      const container = diffBodyRef.current;
      if (!container) return;
      const nodes = container.querySelectorAll<HTMLElement>("[data-comment-id]");
      for (const el of nodes) {
        if (el.dataset.commentId === focusedCommentId) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          break;
        }
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [focusedCommentId, effectiveFile, fileComments, hunks, diffBodyRef]);

  const paginated = useMemo(
    () => paginateDiffHunks(hunks, page, DEFAULT_DIFF_PAGE_LINES),
    [hunks, page],
  );

  useEffect(() => {
    if (!searchTarget || file?.path !== searchTarget.path) return;
    if (showLfsPointerView) {
      setShowLfsPointerView(false);
      return;
    }
    const targetPage = findChangeTargetPage(hunks, searchTarget);
    if (targetPage === null || (effectiveFile && isPureMoveFile(effectiveFile))) {
      onSearchTargetConsumed?.(searchTarget);
      return;
    }
    if (page !== targetPage) {
      setPage(targetPage);
      return;
    }
    // Wait until the diff tables are rendered and the file/page scroll resets have run.
    const raf = window.requestAnimationFrame(() => {
      const cell = diffBodyRef.current?.querySelector<HTMLElement>(changeTargetSelector(searchTarget));
      if (cell) {
        cell.scrollIntoView({ block: "center", inline: "nearest" });
        cell.getAnimations?.().forEach((animation) => animation.cancel());
        cell.animate?.(
          [{ backgroundColor: "rgba(250, 180, 45, 0.55)" }, { backgroundColor: "transparent" }],
          { duration: 1600, easing: "ease-out" },
        );
      }
      onSearchTargetConsumed?.(searchTarget);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [searchTarget, file?.path, showLfsPointerView, hunks, effectiveFile, page, diffMode, wrapLines,
    diffBodyRef, onSearchTargetConsumed]);

  if (!file || !effectiveFile) {
    return (
      <div class="mr-diff-empty">
        <p>{t("mrSelectFilePrompt")}</p>
      </div>
    );
  }

  const pureMove = isPureMoveFile(effectiveFile);
  const moveKind = classifyMoveFile(effectiveFile);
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

  const fileLevelAiFindings = collectFileLevelAiFindings(
    reviewState,
    enginePresetsById,
    showNoneFindings,
  );
  const fileLevelComments = fileComments.filter(
    (c) =>
      c.side === "file" ||
      (c.hunkIndex === undefined && c.oldLine === undefined && c.newLine === undefined),
  );

  const sharedCommentProps = {
    focusedCommentId,
    composer,
    savingComment,
    deletingCommentId,
    commentError,
    activeShortcuts,
    commentTextareaRef,
    t,
    onEditComment: openEditComposer,
    onDeleteComment: (id: string) => void handleDeleteCommentClick(id),
    onChangeComposerBody: handleChangeComposerBody,
    onCancelComposer: handleCancelComposer,
    onSubmitComposer: () => void handleSubmitComposer(),
  };

  const renderHunksContent = () => {
    if (pureMove) {
      return <div class="mr-diff-notice">{t("mrPureMoveNotice")}</div>;
    }
    if (hunks.length === 0) {
      return <div class="mr-diff-notice">{t("mrEmptyPatchNotice")}</div>;
    }

    return paginated.slices.map((slice) => {
      const hunk = slice.hunk;
      const context = fileContext.blobs && fileContext.records
        ? getContextWindow(
            fileContext.records, fileContext.blobs, hunk.index, fileContext.expansions,
            slice.isHunkStart, slice.isHunkEnd,
          )
        : null;
      const displayLines = context ? [...context.before, ...slice.lines, ...context.after] : slice.lines;
      const unifiedHl =
        diffMode === "unified" ? computeUnifiedIntralineMap(displayLines) : null;
      const splitRows = diffMode === "split" ? buildSplitDiffRows(displayLines) : null;

      const annotations = partitionHunkAnnotations({
        hunk,
        sliceLines: displayLines,
        isHunkEnd: slice.isHunkEnd,
        diffMode,
        splitRows,
        fileComments,
        reviewState,
        enginePresetsById,
        showNoneFindings,
      });

      const showHunkComposer = Boolean(
        composer?.target.kind === "hunk" &&
          composer.target.hunkIndex === hunk.index &&
          !composer.editingId,
      );

      return (
        <section key={`${file.path}::${hunk.index}-${paginated.page}`} class="mr-hunk-block">
          <div class="mr-hunk-header mono">
            <div class="mr-hunk-header-left">
              <span class="mr-hunk-index">{t("mrHunkLabel", { index: hunk.index })}</span>
              <span class="mr-hunk-range" title={hunk.header}>
                {hunk.header}
              </span>
            </div>
            <button
              type="button"
              class="btn btn-sm mr-hunk-comment-btn"
              onClick={() => openHunkComposer(hunk)}
            >
              {t("mrAddHunkComment")}
            </button>
          </div>

          {context && context.beforeRemaining > 0 && (
            <button
              type="button"
              class="mr-context-expand"
              data-context-direction="before"
              onClick={() => expandContext(hunk.index, "before", context.beforeRemaining)}
            >
              <span>↑ {t("mrExpandContext", { count: Math.min(CONTEXT_STEP, context.beforeRemaining) })}</span>
              {activeShortcuts.expand_context_before && (
                <kbd>{formatShortcutLabel(activeShortcuts.expand_context_before)}</kbd>
              )}
            </button>
          )}
          {diffMode === "unified" ? (
            <UnifiedDiffTable
              filePath={file.path}
              page={paginated.page}
              hunk={hunk}
              lines={displayLines}
              wrapLines={wrapLines}
              unifiedHl={unifiedHl}
              unifiedLineComments={annotations.unifiedLineComments!}
              unifiedLineFindings={annotations.unifiedLineFindings!}
              fileComments={fileComments}
              onOpenLineComposer={openLineComposer}
              onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
              {...sharedCommentProps}
            />
          ) : (
            <SplitDiffTable
              filePath={file.path}
              page={paginated.page}
              hunk={hunk}
              splitRows={splitRows!}
              wrapLines={wrapLines}
              splitRowComments={annotations.splitRowComments!}
              splitRowFindings={annotations.splitRowFindings!}
              fileComments={fileComments}
              onSplitHalfScroll={handleSplitHalfScroll}
              onOpenLineComposer={openLineComposer}
              onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
              {...sharedCommentProps}
            />
          )}

          {context && context.afterRemaining > 0 && (
            <button
              type="button"
              class="mr-context-expand"
              data-context-direction="after"
              onClick={() => expandContext(hunk.index, "after", context.afterRemaining)}
            >
              <span>↓ {t("mrExpandContext", { count: Math.min(CONTEXT_STEP, context.afterRemaining) })}</span>
              {activeShortcuts.expand_context_after && (
                <kbd>{formatShortcutLabel(activeShortcuts.expand_context_after)}</kbd>
              )}
            </button>
          )}

          <InlineCommentThread
            comments={annotations.hunkOnlyComments}
            showComposer={showHunkComposer}
            wrapClass="mr-hunk-comments-wrap"
            focusedCommentId={focusedCommentId}
            composer={composer}
            savingComment={savingComment}
            deletingCommentId={deletingCommentId}
            commentError={commentError}
            activeShortcuts={activeShortcuts}
            commentTextareaRef={commentTextareaRef}
            t={t}
            onEdit={openEditComposer}
            onDelete={(id) => void handleDeleteCommentClick(id)}
            onChangeBody={handleChangeComposerBody}
            onCancelComposer={handleCancelComposer}
            onSubmitComposer={() => void handleSubmitComposer()}
          />

          {slice.isHunkEnd && (
            <HunkReviewCard
              hunkIndex={hunk.index}
              synthesis={reviewState?.synthesis ?? null}
              synthesisItems={annotations.fallbackSynthesisItems}
              synthesizing={reviewState?.synthesizing ?? null}
              synthesisError={reviewState?.synthesisError ?? null}
              engineStates={annotations.hunkEngineStates}
              hunkComments={annotations.hunkAllComments}
              showNoneFindings={showNoneFindings}
              onShowNoneFindingsChange={onShowNoneFindingsChange}
              t={t}
              onAdoptFinding={(input) => handleAdoptFinding(hunk, input)}
            />
          )}
        </section>
      );
    });
  };

  const innerSections = (
    <>
      <FileAnnotationsSection
        fileLevelComments={fileLevelComments}
        fileLevelAiFindings={fileLevelAiFindings}
        fileComments={fileComments}
        onAdoptFinding={(input) => handleAdoptFinding(null, input)}
        {...sharedCommentProps}
      />

      {moveKind === "mechanical_move" && (
        <div class="notice info mr-mech-move-banner">{t("mrMechMoveNotice")}</div>
      )}

      {renderHunksContent()}
    </>
  );

  const viewerStyle = {
    "--mr-diff-font-size": `${diffFontSize}px`,
  } as Record<string, string>;

  return (
    <div
      ref={viewerRef}
      class={`mr-diff-viewer ${diffMode === "split" ? "is-split" : "is-unified"} ${
        wrapLines ? "is-wrapped" : "is-nowrap"
      }`}
      style={viewerStyle}
    >
      <DiffHeaderBar
        file={file}
        isRead={isRead}
        diffMode={diffMode}
        wrapLines={wrapLines}
        diffFontSize={diffFontSize}
        activeShortcuts={activeShortcuts}
        pureMove={pureMove}
        hasHunks={hunks.length > 0}
        reviewState={reviewState}
        aiEnabled={aiEnabled}
        synthesizerEnabled={synthesizerEnabled}
        hasAnyFindings={hasAnyFindings}
        hasSucceededEngine={hasSucceededEngine}
        t={t}
        onDiffModeChange={onDiffModeChange}
        onWrapLinesChange={onWrapLinesChange}
        onDiffFontSizeChange={onDiffFontSizeChange}
        onOpenFileComposer={openFileComposer}
        onToggleRead={onToggleRead}
        onReviewFile={onReviewFile}
      />

      {isLfsFile && (
        <LfsStatusBar
          filePath={file.path}
          lfsState={lfsState}
          isLfsExpanded={isLfsExpanded}
          hasPointerFile={Boolean(pointerFile)}
          showLfsPointerView={showLfsPointerView}
          t={t}
          onTogglePointerView={() => setShowLfsPointerView((v) => !v)}
          onRetryLfsExpand={onRetryLfsExpand}
        />
      )}

      {reviewState?.streamError && (
        <div class="notice error mr-diff-stream-error">{reviewState.streamError}</div>
      )}

      {fileTriage?.skipDeepCr && (
        <div
          class={`mr-triage-banner ${fileTriage.layer === "l1" ? "is-l1" : "is-l0"}`}
          role="status"
        >
          <div class="mr-triage-banner-main">
            <div class="mr-triage-banner-head">
              <span class="mr-triage-banner-title">
                {fileTriage.layer === "l1"
                  ? t("mrTriageBannerTitleL1")
                  : t("mrTriageBannerTitleL0")}
              </span>
              {fileTriage.category && fileTriage.category !== "real_code" && (
                <span
                  class={`badge${fileTriage.category === "custom_exclusion" ? " custom" : ""}`}
                >
                  {t(`mrFunnelCat_${fileTriage.category}`)}
                </span>
              )}
              {fileTriage.model && <span class="badge mono">{fileTriage.model}</span>}
            </div>
            {(fileTriage.reason || fileTriage.summary) && (
              <div class="mr-triage-banner-reason">
                {fileTriage.reason || fileTriage.summary}
              </div>
            )}
          </div>
          <div class="mr-triage-banner-actions">
            <button
              type="button"
              class="btn btn-sm"
              disabled={
                Boolean(reviewState?.reviewing) || !aiEnabled || pureMove || hunks.length === 0
              }
              onClick={() => onReviewFile(file.path, { force: true })}
            >
              {reviewState?.reviewing ? t("mrReviewingBtn") : t("mrTriageRunDeepCr")}
            </button>
          </div>
        </div>
      )}

      <DiffPaginationBar
        page={paginated.page}
        totalPages={paginated.totalPages}
        startLine={paginated.startLine}
        endLine={paginated.endLine}
        totalLines={paginated.totalLines}
        t={t}
        onPrev={() => setPage((p) => Math.max(1, p - 1))}
        onNext={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
      />

      <div class="mr-diff-body" ref={diffBodyRef} onWheel={handleSplitWheel}>
        {diffMode === "unified" && !wrapLines ? (
          <div class="mr-unified-canvas">{innerSections}</div>
        ) : (
          innerSections
        )}
      </div>

      {diffMode === "split" && !wrapLines && splitScrollMetrics.overflowing && (
        <div
          class="mr-split-docked-scrollbar"
          ref={splitDockedScrollRef}
          onScroll={handleDockedScrollbarScroll}
          aria-label="Horizontal diff scrollbar"
        >
          <div
            class="mr-split-docked-spacer"
            style={{ width: `${splitScrollMetrics.trackWidth}px` }}
          />
        </div>
      )}

      <DiffPaginationBar
        page={paginated.page}
        totalPages={paginated.totalPages}
        startLine={paginated.startLine}
        endLine={paginated.endLine}
        totalLines={paginated.totalLines}
        bottom
        t={t}
        onPrev={() => setPage((p) => Math.max(1, p - 1))}
        onNext={() => setPage((p) => Math.min(paginated.totalPages, p + 1))}
      />
    </div>
  );
}
