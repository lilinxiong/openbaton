/** @jsxImportSource preact */
import type { RefObject } from "preact";
import type { MrReviewComment, MrShortcutsConfig, TranslateFn } from "../../../types";
import type { AdoptFindingInput, InlineAiFindingEntry } from "../HunkReviewCard";
import { isSameLineTarget, renderHighlightedSegments } from "./diff-helpers";
import { InlineCommentThread } from "./InlineCommentThread";
import { InlineFindingCard } from "./InlineFindingCard";
import type { IntralineSegment, ParsedDiffHunk, ParsedDiffLine, SplitDiffRow } from "./types";
import type { CommentComposerState, OpenLineComposerArgs, SplitBand } from "./viewer-types";

export interface SplitDiffTableProps {
  filePath: string;
  page: number;
  hunk: ParsedDiffHunk;
  splitRows: SplitDiffRow[];
  wrapLines: boolean;
  splitRowComments: MrReviewComment[][];
  splitRowFindings: InlineAiFindingEntry[][];
  fileComments: readonly MrReviewComment[];
  focusedCommentId?: string | null;
  composer: CommentComposerState | null;
  savingComment: boolean;
  deletingCommentId: string | null;
  commentError: string | null;
  activeShortcuts: MrShortcutsConfig;
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onSplitHalfScroll: (e: Event) => void;
  onOpenLineComposer: (args: OpenLineComposerArgs) => void;
  onEditComment: (comment: MrReviewComment) => void;
  onDeleteComment: (commentId: string) => void;
  onChangeComposerBody: (body: string) => void;
  onCancelComposer: () => void;
  onSubmitComposer: () => void;
  onAdoptFinding: (input: AdoptFindingInput) => Promise<void>;
}

function getSplitSideState(
  row: SplitDiffRow,
  side: "old" | "new",
  hunkIndex: number,
  composer: CommentComposerState | null,
) {
  const line: ParsedDiffLine | null = side === "old" ? row.left : row.right;
  const segments: readonly IntralineSegment[] | undefined =
    side === "old" ? row.leftSegments : row.rightSegments;
  const lineNum = side === "old" ? line?.oldLine ?? null : line?.newLine ?? null;
  const canComment =
    line !== null &&
    !line.expandedContext &&
    lineNum !== null &&
    (side === "old"
      ? line.type === "del" || line.type === "context"
      : line.type === "add" || line.type === "context");
  const hasComposer = Boolean(
    composer &&
      !composer.editingId &&
      canComment &&
      lineNum != null &&
      isSameLineTarget(composer.target, hunkIndex, side, lineNum),
  );
  return { line, segments, lineNum, canComment, hasComposer };
}

function SplitHalfCells({
  line,
  segments,
  lineNum,
  canComment,
  side,
  hunkIndex,
  wrapped,
  t,
  onOpenLineComposer,
}: {
  line: ParsedDiffLine | null;
  segments: readonly IntralineSegment[] | undefined;
  lineNum: number | null;
  canComment: boolean;
  side: "old" | "new";
  hunkIndex: number;
  wrapped: boolean;
  t: TranslateFn;
  onOpenLineComposer: (args: OpenLineComposerArgs) => void;
}) {
  const lineClass = line ? `mr-line-${line.type}` : "mr-line-empty";
  const lnClass = side === "old" ? "mr-ln-old" : "mr-ln-new";
  const sign =
    !line
      ? ""
      : side === "old"
        ? line.type === "del"
          ? "-"
          : line.type === "context"
            ? " "
            : ""
        : line.type === "add"
          ? "+"
          : line.type === "context"
            ? " "
            : "";

  const contentNode = line ? (
    wrapped ? (
      <div class="mr-split-code-cell">
        <span class="mr-inline-sign">{sign}</span>
        {renderHighlightedSegments(segments, line.content, line.type)}
      </div>
    ) : (
      <span class="mr-split-line-content">
        <span class="mr-inline-sign">{sign}</span>
        {renderHighlightedSegments(segments, line.content, line.type)}
      </span>
    )
  ) : wrapped ? (
    ""
  ) : (
    " "
  );

  return (
    <>
      <td class={`mr-ln mr-diff-ln ${lnClass} ${lineClass}`}>
        {canComment && line && lineNum != null && (
          <button
            type="button"
            class="mr-line-add-comment-btn"
            title={t("mrAddLineCommentTitle")}
            aria-label={t("mrAddLineCommentTitle")}
            onClick={() =>
              onOpenLineComposer({
                hunkIndex,
                side,
                oldLine: side === "old" ? lineNum : undefined,
                newLine: side === "new" ? lineNum : undefined,
                codeSnippet: line.content,
              })
            }
          >
            +
          </button>
        )}
        <span>{lineNum ?? ""}</span>
      </td>
      <td
        class={`mr-code mr-diff-code ${lineClass}`}
        data-context-anchor={line && !line.expandedContext && lineNum !== null ? `${side}-${lineNum}` : undefined}
        data-change-old={side === "old" && line?.type === "del" ? lineNum ?? undefined : undefined}
        data-change-new={side === "new" && line?.type === "add" ? lineNum ?? undefined : undefined}
      >
        {contentNode}
      </td>
    </>
  );
}

export function SplitDiffTable({
  filePath,
  page,
  hunk,
  splitRows,
  wrapLines,
  splitRowComments,
  splitRowFindings,
  fileComments,
  focusedCommentId,
  composer,
  savingComment,
  deletingCommentId,
  commentError,
  activeShortcuts,
  commentTextareaRef,
  t,
  onSplitHalfScroll,
  onOpenLineComposer,
  onEditComment,
  onDeleteComment,
  onChangeComposerBody,
  onCancelComposer,
  onSubmitComposer,
  onAdoptFinding,
}: SplitDiffTableProps) {
  if (!wrapLines) {
    const bands: SplitBand[] = [];
    let currentRows: Array<{ row: SplitDiffRow; rowIndex: number }> = [];

    splitRows.forEach((row, idx) => {
      const rowComments = splitRowComments[idx] ?? [];
      const rowFindings = splitRowFindings[idx] ?? [];
      const leftState = getSplitSideState(row, "old", hunk.index, composer);
      const rightState = getSplitSideState(row, "new", hunk.index, composer);

      currentRows.push({ row, rowIndex: idx });
      const hasWidget =
        rowComments.length > 0 ||
        rowFindings.length > 0 ||
        leftState.hasComposer ||
        rightState.hasComposer;
      if (hasWidget) {
        bands.push({
          rows: currentRows,
          widget: {
            comments: rowComments,
            findings: rowFindings,
            showComposer: leftState.hasComposer || rightState.hasComposer,
          },
        });
        currentRows = [];
      }
    });

    if (currentRows.length > 0) {
      bands.push({ rows: currentRows, widget: null });
    }

    return (
      <div class="mr-split-bands-wrap">
        {bands.map((band, bandIdx) => (
          <div key={`band-${hunk.index}-${bandIdx}`}>
            <div class="mr-split-band">
              <div class="mr-split-half is-left" onScroll={onSplitHalfScroll}>
                <table class="mr-diff-table mr-diff-split-half mono">
                  <tbody>
                    {band.rows.map(({ row, rowIndex }) => {
                      const leftState = getSplitSideState(row, "old", hunk.index, composer);
                      return (
                        <tr key={`sl-${rowIndex}`} class="mr-split-row">
                          <SplitHalfCells
                            line={leftState.line}
                            segments={leftState.segments}
                            lineNum={leftState.lineNum}
                            canComment={leftState.canComment}
                            side="old"
                            hunkIndex={hunk.index}
                            wrapped={false}
                            t={t}
                            onOpenLineComposer={onOpenLineComposer}
                          />
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <div class="mr-split-half is-right" onScroll={onSplitHalfScroll}>
                <table class="mr-diff-table mr-diff-split-half mono">
                  <tbody>
                    {band.rows.map(({ row, rowIndex }) => {
                      const rightState = getSplitSideState(row, "new", hunk.index, composer);
                      return (
                        <tr key={`sr-${rowIndex}`} class="mr-split-row">
                          <SplitHalfCells
                            line={rightState.line}
                            segments={rightState.segments}
                            lineNum={rightState.lineNum}
                            canComment={rightState.canComment}
                            side="new"
                            hunkIndex={hunk.index}
                            wrapped={false}
                            t={t}
                            onOpenLineComposer={onOpenLineComposer}
                          />
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
            {band.widget && (
              <div class="mr-split-inline-widget">
                <InlineCommentThread
                  comments={band.widget.comments}
                  showComposer={band.widget.showComposer}
                  focusedCommentId={focusedCommentId}
                  composer={composer}
                  savingComment={savingComment}
                  deletingCommentId={deletingCommentId}
                  commentError={commentError}
                  activeShortcuts={activeShortcuts}
                  commentTextareaRef={commentTextareaRef}
                  t={t}
                  onEdit={onEditComment}
                  onDelete={onDeleteComment}
                  onChangeBody={onChangeComposerBody}
                  onCancelComposer={onCancelComposer}
                  onSubmitComposer={onSubmitComposer}
                />
                <InlineFindingCard
                  entries={band.widget.findings}
                  comments={fileComments}
                  t={t}
                  onAdoptFinding={onAdoptFinding}
                />
              </div>
            )}
          </div>
        ))}
      </div>
    );
  }

  return (
    <div
      key={`s-${filePath}::${hunk.index}-${page}`}
      class="mr-diff-table-scroll mr-diff-scroll"
    >
      <table class="mr-diff-table mr-diff-split mr-diff-wrap mono">
        <colgroup>
          <col class="mr-col-ln" />
          <col class="mr-col-code" />
          <col class="mr-col-ln" />
          <col class="mr-col-code" />
        </colgroup>
        <tbody>
          {splitRows.map((row, idx) => {
            const rowComments = splitRowComments[idx] ?? [];
            const rowFindings = splitRowFindings[idx] ?? [];
            const leftState = getSplitSideState(row, "old", hunk.index, composer);
            const rightState = getSplitSideState(row, "new", hunk.index, composer);
            const showRowComposer = leftState.hasComposer || rightState.hasComposer;

            return (
              <>
                <tr key={`sline-${idx}`} class="mr-split-row">
                  <SplitHalfCells
                    line={leftState.line}
                    segments={leftState.segments}
                    lineNum={leftState.lineNum}
                    canComment={leftState.canComment}
                    side="old"
                    hunkIndex={hunk.index}
                    wrapped={true}
                    t={t}
                    onOpenLineComposer={onOpenLineComposer}
                  />
                  <SplitHalfCells
                    line={rightState.line}
                    segments={rightState.segments}
                    lineNum={rightState.lineNum}
                    canComment={rightState.canComment}
                    side="new"
                    hunkIndex={hunk.index}
                    wrapped={true}
                    t={t}
                    onOpenLineComposer={onOpenLineComposer}
                  />
                </tr>
                {(rowComments.length > 0 || rowFindings.length > 0 || showRowComposer) && (
                  <tr key={`scomment-${idx}`} class="mr-comment-row">
                    <td colSpan={4}>
                      <InlineCommentThread
                        comments={rowComments}
                        showComposer={showRowComposer}
                        focusedCommentId={focusedCommentId}
                        composer={composer}
                        savingComment={savingComment}
                        deletingCommentId={deletingCommentId}
                        commentError={commentError}
                        activeShortcuts={activeShortcuts}
                        commentTextareaRef={commentTextareaRef}
                        t={t}
                        onEdit={onEditComment}
                        onDelete={onDeleteComment}
                        onChangeBody={onChangeComposerBody}
                        onCancelComposer={onCancelComposer}
                        onSubmitComposer={onSubmitComposer}
                      />
                      <InlineFindingCard
                        entries={rowFindings}
                        comments={fileComments}
                        t={t}
                        onAdoptFinding={onAdoptFinding}
                      />
                    </td>
                  </tr>
                )}
              </>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
