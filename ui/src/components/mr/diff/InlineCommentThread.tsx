/** @jsxImportSource preact */
import type { RefObject } from "preact";
import type { MrReviewComment, MrShortcutsConfig, TranslateFn } from "../../../types";
import { formatShortcutLabel, matchesShortcut } from "../shortcuts";
import { formatCommentLocationLabel } from "./diff-helpers";
import { getRiskBadgeClass, riskLabel } from "./review-helpers";
import type { CommentComposerState } from "./viewer-types";

export interface CommentComposerBoxProps {
  composer: CommentComposerState;
  savingComment: boolean;
  commentError: string | null;
  activeShortcuts: MrShortcutsConfig;
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onChangeBody: (body: string) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export function CommentComposerBox({
  composer,
  savingComment,
  commentError,
  activeShortcuts,
  commentTextareaRef,
  t,
  onChangeBody,
  onCancel,
  onSubmit,
}: CommentComposerBoxProps) {
  const saveShortcutLabel = formatShortcutLabel(activeShortcuts.save_comment);
  const placeholderText = saveShortcutLabel
    ? t("mrCommentPlaceholderWithShortcut", { shortcut: saveShortcutLabel })
    : t("mrCommentPlaceholder");
  const saveBtnLabel = saveShortcutLabel
    ? `${t("mrSaveCommentBtn")} (${saveShortcutLabel})`
    : t("mrSaveCommentBtn");

  return (
    <div class="mr-comment-composer">
      {commentError && <div class="notice error mr-comment-error">{commentError}</div>}
      <textarea
        ref={commentTextareaRef}
        class="textarea mr-comment-textarea"
        rows={3}
        autoFocus
        value={composer.body}
        placeholder={placeholderText}
        onInput={(e) => onChangeBody((e.currentTarget as HTMLTextAreaElement).value)}
        onKeyDown={(e) => {
          if (matchesShortcut(e, activeShortcuts.save_comment)) {
            e.preventDefault();
            onSubmit();
          } else if (e.key === "Escape" && !savingComment) {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      <div class="mr-comment-composer-actions">
        <button
          type="button"
          class="btn btn-sm"
          disabled={savingComment}
          onClick={onCancel}
        >
          {t("mrCancelBtn")}
        </button>
        <button
          type="button"
          class="btn btn-sm btn-primary"
          disabled={savingComment || !composer.body.trim()}
          onClick={onSubmit}
        >
          {savingComment ? t("mrSavingCommentBtn") : saveBtnLabel}
        </button>
      </div>
    </div>
  );
}

export interface CommentCardProps {
  comment: MrReviewComment;
  focusedCommentId?: string | null;
  composer: CommentComposerState | null;
  savingComment: boolean;
  deletingCommentId: string | null;
  commentError: string | null;
  activeShortcuts: MrShortcutsConfig;
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onEdit: (comment: MrReviewComment) => void;
  onDelete: (commentId: string) => void;
  onChangeBody: (body: string) => void;
  onCancelComposer: () => void;
  onSubmitComposer: () => void;
}

export function CommentCard({
  comment,
  focusedCommentId,
  composer,
  savingComment,
  deletingCommentId,
  commentError,
  activeShortcuts,
  commentTextareaRef,
  t,
  onEdit,
  onDelete,
  onChangeBody,
  onCancelComposer,
  onSubmitComposer,
}: CommentCardProps) {
  const isEditing = composer?.editingId === comment.id;
  const isFocused = focusedCommentId === comment.id;

  return (
    <div
      key={comment.id}
      data-comment-id={comment.id}
      class={`mr-comment-card ${isFocused ? "is-focused" : ""}`}
    >
      <div class="mr-comment-card-header">
        <div class="mr-comment-card-meta">
          <span class="mr-comment-loc-badge mono">
            {formatCommentLocationLabel(comment, t)}
          </span>
          {comment.risk && (
            <span class={getRiskBadgeClass(comment.risk)}>
              {riskLabel(comment.risk, t)}
            </span>
          )}
          {comment.sourceEngine && (
            <span class="mr-comment-source-badge">
              {t("mrCommentAdoptedFrom", {
                source: comment.sourceModel
                  ? `${comment.sourceEngine} (${comment.sourceModel})`
                  : comment.sourceEngine,
              })}
            </span>
          )}
        </div>
        <div class="mr-comment-card-actions">
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => onEdit(comment)}
          >
            {t("mrEditCommentBtn")}
          </button>
          <button
            type="button"
            class="btn btn-sm btn-danger"
            disabled={deletingCommentId === comment.id}
            onClick={() => onDelete(comment.id)}
          >
            {t("mrDeleteCommentBtn")}
          </button>
        </div>
      </div>
      {isEditing && composer ? (
        <CommentComposerBox
          composer={composer}
          savingComment={savingComment}
          commentError={commentError}
          activeShortcuts={activeShortcuts}
          commentTextareaRef={commentTextareaRef}
          t={t}
          onChangeBody={onChangeBody}
          onCancel={onCancelComposer}
          onSubmit={onSubmitComposer}
        />
      ) : (
        <div class="mr-comment-card-body">{comment.body}</div>
      )}
    </div>
  );
}

export interface InlineCommentThreadProps {
  comments: readonly MrReviewComment[];
  showComposer: boolean;
  wrapClass?: string;
  focusedCommentId?: string | null;
  composer: CommentComposerState | null;
  savingComment: boolean;
  deletingCommentId: string | null;
  commentError: string | null;
  activeShortcuts: MrShortcutsConfig;
  commentTextareaRef: RefObject<HTMLTextAreaElement | null>;
  t: TranslateFn;
  onEdit: (comment: MrReviewComment) => void;
  onDelete: (commentId: string) => void;
  onChangeBody: (body: string) => void;
  onCancelComposer: () => void;
  onSubmitComposer: () => void;
}

export function InlineCommentThread({
  comments,
  showComposer,
  wrapClass = "mr-inline-comment-wrap",
  focusedCommentId,
  composer,
  savingComment,
  deletingCommentId,
  commentError,
  activeShortcuts,
  commentTextareaRef,
  t,
  onEdit,
  onDelete,
  onChangeBody,
  onCancelComposer,
  onSubmitComposer,
}: InlineCommentThreadProps) {
  if (comments.length === 0 && !showComposer) return null;
  return (
    <div class={wrapClass}>
      {comments.map((comment) => (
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
          onEdit={onEdit}
          onDelete={onDelete}
          onChangeBody={onChangeBody}
          onCancelComposer={onCancelComposer}
          onSubmitComposer={onSubmitComposer}
        />
      ))}
      {showComposer && composer && (
        <CommentComposerBox
          composer={composer}
          savingComment={savingComment}
          commentError={commentError}
          activeShortcuts={activeShortcuts}
          commentTextareaRef={commentTextareaRef}
          t={t}
          onChangeBody={onChangeBody}
          onCancel={onCancelComposer}
          onSubmit={onSubmitComposer}
        />
      )}
    </div>
  );
}
