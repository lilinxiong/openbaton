/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import type { TranslateFn } from "../../../types";
import { useMrStore } from "./mrSignals";

export interface MrReviewDocDrawerProps {
  t: TranslateFn;
  markdownPath: string;
  onCopyMarkdownPath: () => void;
  onCopyAgentPrompt: () => void;
}

export function MrReviewDocDrawer({
  t,
  markdownPath,
  onCopyMarkdownPath,
  onCopyAgentPrompt,
}: MrReviewDocDrawerProps) {
  const store = useMrStore();
  const copyFeedback = store.copyFeedback.value;
  const comments = store.comments.value;

  return (
    <div
      class="mr-popover mr-popover-doc mr-popover-right"
      role="dialog"
      aria-label={t("mrDocBarLabel")}
    >
      <div class="mr-popover-header">
        <span class="mr-popover-title">📝 {t("mrDocBarLabel")}</span>
      </div>
      <code class="mr-doc-path-pill mono" title={markdownPath}>
        {markdownPath}
      </code>
      <div class="mr-popover-doc-actions">
        <button
          type="button"
          class={`btn btn-sm ${copyFeedback === "path" ? "mr-btn-read-active" : ""}`}
          onClick={onCopyMarkdownPath}
        >
          {copyFeedback === "path" ? t("mrDocCopiedPath") : t("mrDocCopyPath")}
        </button>
        <button
          type="button"
          class={`btn btn-sm ${
            copyFeedback === "prompt" ? "mr-btn-read-active" : "btn-primary"
          }`}
          onClick={onCopyAgentPrompt}
        >
          {copyFeedback === "prompt" ? t("mrDocCopiedPrompt") : t("mrDocCopyPrompt")}
        </button>
      </div>

      {comments.length === 0 ? (
        <div class="mr-doc-popover-empty">{t("mrDocEmptyComments")}</div>
      ) : (
        <div class="mr-doc-popover-list">
          {comments.map((c) => {
            const loc =
              c.side === "file"
                ? t("mrFileLevelCommentTag")
                : c.side === "old" && c.oldLine !== undefined
                  ? t("mrLineCommentTagOld", { line: c.oldLine })
                  : c.newLine !== undefined
                    ? t("mrLineCommentTagNew", { line: c.newLine })
                    : c.hunkIndex !== undefined
                      ? t("mrHunkCommentTag", { index: c.hunkIndex })
                      : t("mrFileLevelCommentTag");
            return (
              <button
                key={c.id}
                type="button"
                class="mr-doc-popover-item"
                onClick={() => {
                  batch(() => {
                    store.selectedPath.value = c.path;
                    store.focusedCommentId.value = c.id;
                    store.activePopover.value = null;
                    store.subView.value = "review";
                  });
                }}
              >
                <div class="mr-doc-popover-item-top">
                  <span class="mr-doc-popover-path mono">{c.path}</span>
                  <span class="mr-comment-loc-badge mono">{loc}</span>
                </div>
                <div class="mr-doc-popover-item-body">{c.body}</div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
