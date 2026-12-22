/** @jsxImportSource preact */
import type { RefObject } from "preact";
import type { MrReviewComment, MrShortcutsConfig, TranslateFn } from "../../../types";
import type { AdoptFindingInput, InlineAiFindingEntry } from "../HunkReviewCard";
import { isSameLineTarget, renderHighlightedSegments } from "./diff-helpers";
import { InlineCommentThread } from "./InlineCommentThread";
import { InlineFindingCard } from "./InlineFindingCard";
import type { IntralineSegment, ParsedDiffHunk, ParsedDiffLine } from "./types";
import type { CommentComposerState, OpenLineComposerArgs } from "./viewer-types";

export interface UnifiedDiffTableProps {
  filePath: string;
  page: number;
  hunk: ParsedDiffHunk;
  lines: readonly ParsedDiffLine[];
  wrapLines: boolean;
  unifiedHl: Map<ParsedDiffLine, IntralineSegment[]> | null;
  unifiedLineComments: MrReviewComment[][];
  unifiedLineFindings: InlineAiFindingEntry[][];
  fileComments: readonly MrReviewComment[];
  focusedCommentId?: string | null;
  composer: CommentComposerState | null;
  savingComment: boolean;
  deletingCommentId: string | null;
  commentError: string | null;
  activeShortcuts: MrShortcutsConfig;
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onOpenLineComposer: (args: OpenLineComposerArgs) => void;
  onEditComment: (comment: MrReviewComment) => void;
  onDeleteComment: (commentId: string) => void;
  onChangeComposerBody: (body: string) => void;
  onCancelComposer: () => void;
  onSubmitComposer: () => void;
  onAdoptFinding: (input: AdoptFindingInput) => Promise<void>;
}

export function UnifiedDiffTable({
  filePath,
  page,
  hunk,
  lines,
  wrapLines,
  unifiedHl,
  unifiedLineComments,
  unifiedLineFindings,
  fileComments,
  focusedCommentId,
  composer,
  savingComment,
  deletingCommentId,
  commentError,
  activeShortcuts,
  commentTextareaRef,
  t,
  onOpenLineComposer,
  onEditComment,
  onDeleteComment,
  onChangeComposerBody,
  onCancelComposer,
  onSubmitComposer,
  onAdoptFinding,
}: UnifiedDiffTableProps) {
  return (
    <div
      key={`u-${filePath}::${hunk.index}-${page}`}
      class="mr-diff-table-scroll mr-diff-scroll"
    >
      <table
        class={`mr-diff-table mr-diff-unified mono ${
          wrapLines ? "mr-diff-wrap" : "mr-diff-nowrap"
        }`}
      >
        <tbody>
          {lines.map((line, idx) => {
            const prefix =
              line.type === "add"
                ? "+"
                : line.type === "del"
                  ? "-"
                  : line.type === "context"
                    ? " "
                    : "";
            const segs = unifiedHl?.get(line);
            const lineComments = unifiedLineComments[idx] ?? [];
            const lineFindings = unifiedLineFindings[idx] ?? [];
            const targetSide: "old" | "new" | null =
              !line.expandedContext && line.type === "del" && line.oldLine !== null
                ? "old"
                : !line.expandedContext && (line.type === "add" || line.type === "context") && line.newLine !== null
                  ? "new"
                  : null;
            const targetLineNum =
              targetSide === "old"
                ? line.oldLine
                : targetSide === "new"
                  ? line.newLine
                  : null;
            const hasActiveComposer = Boolean(
              composer &&
                !composer.editingId &&
                targetSide !== null &&
                targetLineNum !== null &&
                isSameLineTarget(composer.target, hunk.index, targetSide, targetLineNum),
            );

            return (
              <>
                <tr key={`line-${idx}`} class={`mr-line-row mr-line-${line.type}`}>
                  <td class="mr-ln mr-diff-ln mr-ln-old">
                    {targetSide && targetLineNum !== null && (
                      <button
                        type="button"
                        class="mr-line-add-comment-btn"
                        title={t("mrAddLineCommentTitle")}
                        aria-label={t("mrAddLineCommentTitle")}
                        onClick={() =>
                          onOpenLineComposer({
                            hunkIndex: hunk.index,
                            side: targetSide,
                            oldLine: line.oldLine ?? undefined,
                            newLine: line.newLine ?? undefined,
                            codeSnippet: line.content,
                          })
                        }
                      >
                        +
                      </button>
                    )}
                    <span>{line.oldLine ?? ""}</span>
                  </td>
                  <td class="mr-ln mr-diff-ln mr-ln-new">{line.newLine ?? ""}</td>
                  <td class="mr-sign">{prefix}</td>
                  <td
                    class="mr-code mr-diff-code"
                    data-context-anchor={!line.expandedContext ? line.newLine !== null ? `new-${line.newLine}` : line.oldLine !== null ? `old-${line.oldLine}` : undefined : undefined}
                    data-change-old={line.type === "del" ? line.oldLine ?? undefined : undefined}
                    data-change-new={line.type === "add" ? line.newLine ?? undefined : undefined}
                  >
                    {renderHighlightedSegments(segs, line.content, line.type)}
                  </td>
                </tr>
                {(lineComments.length > 0 || lineFindings.length > 0 || hasActiveComposer) && (
                  <tr key={`comment-${idx}`} class="mr-comment-row">
                    <td colSpan={4}>
                      <InlineCommentThread
                        comments={lineComments}
                        showComposer={hasActiveComposer}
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
                        entries={lineFindings}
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
