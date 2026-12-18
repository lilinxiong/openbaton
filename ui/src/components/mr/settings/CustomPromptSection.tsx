/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import { DEFAULT_MR_CUSTOM_PROMPT } from "./types";

export interface CustomPromptSectionProps {
  t: TranslateFn;
  prompt: string;
  draft: string;
  editing: boolean;
  saving: boolean;
  disabled: boolean;
  notice: { type: "success" | "error"; text: string } | null;
  onStartEdit: () => void;
  onChangeDraft: (next: string) => void;
  onResetDefault: () => void;
  onCancelEdit: () => void;
  onSavePrompt: () => void;
  onDismissNotice: () => void;
}

export function CustomPromptSection({
  t,
  prompt,
  draft,
  editing,
  saving,
  disabled,
  notice,
  onStartEdit,
  onChangeDraft,
  onResetDefault,
  onCancelEdit,
  onSavePrompt,
  onDismissNotice,
}: CustomPromptSectionProps) {
  const activeText = editing ? draft : prompt;
  const isDefault = activeText === DEFAULT_MR_CUSTOM_PROMPT;
  const isEmpty = activeText.trim() === "";

  const statusBadgeClass = isEmpty ? "badge warn" : isDefault ? "badge" : "badge custom";
  const statusBadgeLabel = isEmpty
    ? t("mrPromptBadgeDisabled")
    : isDefault
      ? t("mrPromptBadgeDefault")
      : t("mrPromptBadgeCustom");

  return (
    <div class="card" id="mr-custom-prompt-card">
      <div class="card-header">
        <div>
          <h3 class="card-title">
            <span>{t("mrPromptSectionTitle")}</span>
            <span class={statusBadgeClass}>{statusBadgeLabel}</span>
          </h3>
          <div class="card-subtitle">{t("mrPromptSectionHint")}</div>
        </div>
        {!editing && (
          <button
            type="button"
            id="btn-mr-prompt-edit"
            class="btn btn-sm"
            disabled={disabled || saving}
            onClick={onStartEdit}
          >
            {t("mrPromptEditBtn")}
          </button>
        )}
      </div>

      {notice && (
        <div class={`notice ${notice.type}`} style={{ marginBottom: "12px" }}>
          <span>{notice.text}</span>
          <button type="button" class="btn btn-sm" onClick={onDismissNotice}>
            {t("dismiss")}
          </button>
        </div>
      )}

      {editing ? (
        <div class="mr-prompt-editor-wrap">
          <textarea
            id="mr-prompt-editor"
            class="mr-prompt-textarea"
            rows={16}
            value={draft}
            placeholder={t("mrPromptEditorPlaceholder")}
            disabled={saving}
            onInput={(e) => onChangeDraft((e.currentTarget as HTMLTextAreaElement).value)}
          />
          <div class="field-hint" style={{ marginTop: "6px" }}>
            {t("mrPromptEmptyDisableHint")}
          </div>
          <div class="mr-prompt-editor-footer">
            <button
              type="button"
              id="btn-mr-prompt-reset"
              class="btn btn-sm"
              disabled={saving || draft === DEFAULT_MR_CUSTOM_PROMPT}
              onClick={onResetDefault}
            >
              {t("mrPromptResetDefaultBtn")}
            </button>
            <div class="mr-prompt-editor-actions">
              <button
                type="button"
                id="btn-mr-prompt-cancel"
                class="btn btn-sm"
                disabled={saving}
                onClick={onCancelEdit}
              >
                {t("mrPromptCancelBtn")}
              </button>
              <button
                type="button"
                id="btn-mr-prompt-save"
                class="btn btn-sm btn-primary"
                disabled={saving || disabled}
                onClick={onSavePrompt}
              >
                {saving ? t("mrPromptSavingBtn") : t("mrPromptSaveBtn")}
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div
          id="mr-prompt-readonly"
          class="mr-prompt-readonly-box"
          role="region"
          aria-label={t("mrPromptSectionTitle")}
          aria-readonly="true"
        >
          {prompt.trim() === "" ? (
            <div class="mr-prompt-empty-hint">{t("mrPromptEmptyDisabled")}</div>
          ) : (
            <pre class="mr-prompt-readonly-text">{prompt}</pre>
          )}
        </div>
      )}
    </div>
  );
}
