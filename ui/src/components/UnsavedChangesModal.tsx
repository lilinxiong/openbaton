/** @jsxImportSource preact */
import { useEffect, useRef } from "preact/hooks";
import type { TranslateFn } from "../types";

export type TabSwitchAction = "noop" | "switch" | "prompt";

export function resolveTabSwitchAction(params: {
  activeTab: string;
  nextTab: string;
  dirty: boolean;
  saving: boolean;
}): TabSwitchAction {
  if (params.saving || params.nextTab === params.activeTab) return "noop";
  return params.dirty ? "prompt" : "switch";
}

export interface UnsavedChangesModalProps {
  open: boolean;
  saving: boolean;
  validationErrors: string[];
  t: TranslateFn;
  onSaveAndSwitch: () => void | Promise<void>;
  onDiscard: () => void;
  onCancel: () => void;
}

export function UnsavedChangesModal({
  open,
  saving,
  validationErrors,
  t,
  onSaveAndSwitch,
  onDiscard,
  onCancel,
}: UnsavedChangesModalProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;

  useEffect(() => {
    if (!open) return;
    cancelBtnRef.current?.focus?.();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!savingRef.current) {
          onCancelRef.current();
        }
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  if (!open) return null;

  const hasValidationErrors = validationErrors.length > 0;

  return (
    <div
      id="unsaved-changes-backdrop"
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving) {
          onCancel();
        }
      }}
    >
      <div
        id="unsaved-changes-modal"
        class="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="unsaved-modal-title"
        aria-describedby="unsaved-modal-desc"
      >
        <div class="modal-header">
          <span class="dot warn" aria-hidden="true" />
          <h3 id="unsaved-modal-title" class="modal-title">
            {t("unsavedModalTitle")}
          </h3>
        </div>

        <p id="unsaved-modal-desc" class="modal-body">
          {t("unsavedModalDesc")}
        </p>

        {hasValidationErrors && (
          <div id="unsaved-modal-errors" class="notice error modal-validation-error" role="alert">
            {validationErrors.map((err, index) => (
              <div key={index}>{err}</div>
            ))}
          </div>
        )}

        <div class="modal-actions">
          <button
            type="button"
            id="btn-modal-discard"
            class="btn btn-danger"
            disabled={saving}
            onClick={onDiscard}
          >
            {t("unsavedModalDiscard")}
          </button>
          <div class="modal-actions-right">
            <button
              ref={cancelBtnRef}
              type="button"
              id="btn-modal-cancel"
              class="btn"
              disabled={saving}
              onClick={onCancel}
            >
              {t("unsavedModalCancel")}
            </button>
            <button
              type="button"
              id="btn-modal-save-switch"
              class="btn btn-primary"
              disabled={saving || hasValidationErrors}
              onClick={() => void onSaveAndSwitch()}
            >
              {saving ? t("saving") : t("unsavedModalSaveAndSwitch")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
