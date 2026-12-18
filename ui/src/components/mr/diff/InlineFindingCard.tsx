/** @jsxImportSource preact */
import type { RefObject } from "preact";
import type { MrReviewComment, MrShortcutsConfig, TranslateFn } from "../../../types";
import {
  InlineAiFindingList,
  type AdoptFindingInput,
  type InlineAiFindingEntry,
} from "../HunkReviewCard";
import { CommentCard, CommentComposerBox } from "./InlineCommentThread";
import type { CommentComposerState } from "./viewer-types";

export interface InlineFindingCardProps {
  title?: string;
  entries: readonly InlineAiFindingEntry[];
  comments: readonly MrReviewComment[];
  t: TranslateFn;
  onAdoptFinding: (input: AdoptFindingInput) => Promise<void>;
}

export function InlineFindingCard({
  title,
  entries,
  comments,
  t,
  onAdoptFinding,
}: InlineFindingCardProps) {
  if (entries.length === 0) return null;
  return (
    <div class="mr-inline-finding-wrap">
      <InlineAiFindingList
        title={title}
        entries={entries}
        comments={comments}
        t={t}
        onAdoptFinding={onAdoptFinding}
      />
    </div>
  );
}

export interface FileAnnotationsSectionProps {
  fileLevelComments: readonly MrReviewComment[];
  fileLevelAiFindings: readonly InlineAiFindingEntry[];
  fileComments: readonly MrReviewComment[];
  focusedCommentId?: string | null;
  composer: CommentComposerState | null;
  savingComment: boolean;
  deletingCommentId: string | null;
  commentError: string | null;
  activeShortcuts: MrShortcutsConfig;
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onEditComment: (comment: MrReviewComment) => void;
  onDeleteComment: (commentId: string) => void;
  onChangeComposerBody: (body: string) => void;
  onCancelComposer: () => void;
  onSubmitComposer: () => void;
  onAdoptFinding: (input: AdoptFindingInput) => Promise<void>;
}

export function FileAnnotationsSection({
  fileLevelComments,
  fileLevelAiFindings,
  fileComments,
  focusedCommentId,
  composer,
  savingComment,
  deletingCommentId,
  commentError,
  activeShortcuts,
  commentTextareaRef,
  t,
  onEditComment,
  onDeleteComment,
  onChangeComposerBody,
  onCancelComposer,
  onSubmitComposer,
  onAdoptFinding,
}: FileAnnotationsSectionProps) {
  const showFileComposer = Boolean(composer?.target.kind === "file" && !composer.editingId);
  if (fileLevelComments.length === 0 && fileLevelAiFindings.length === 0 && !showFileComposer) {
    return null;
  }

  return (
    <div class="mr-file-comments-section">
      {fileLevelComments.map((comment) => (
        <CommentCard
          key={comment.id}
          comment={comment}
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
      ))}
      {showFileComposer && composer && (
        <CommentComposerBox
          composer={composer}
          savingComment={savingComment}
          commentError={commentError}
          activeShortcuts={activeShortcuts}
          commentTextareaRef={commentTextareaRef}
          t={t}
          onChangeBody={onChangeComposerBody}
          onCancel={onCancelComposer}
          onSubmit={onSubmitComposer}
        />
      )}
      {fileLevelAiFindings.length > 0 && (
        <InlineAiFindingList
          title={t("mrInlineFindingFileTitle")}
          entries={fileLevelAiFindings}
          comments={fileComments}
          t={t}
          onAdoptFinding={onAdoptFinding}
        />
      )}
    </div>
  );
}
