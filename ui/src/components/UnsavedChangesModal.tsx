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

const FOCUSABLE_SELECTOR = [
  "button:not([disabled])",
  "a[href]",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1']):not([disabled])",
].join(", ");

export function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const candidates = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return candidates.filter(
    (el) =>
      !el.hasAttribute("disabled") &&
      el.getAttribute("aria-disabled") !== "true" &&
      !el.hasAttribute("hidden") &&
      el.getAttribute("tabindex") !== "-1" &&
      (typeof el.tabIndex !== "number" || el.tabIndex >= 0),
  );
}

export function trapModalTabKey(
  e: Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey" | "preventDefault" | "stopPropagation">,
  dialog: HTMLElement,
  activeElement: Element | null,
): boolean {
  if (e.key !== "Tab" || e.altKey || e.ctrlKey || e.metaKey) return false;
  e.preventDefault();
  e.stopPropagation();

  const focusable = getFocusableElements(dialog);
  if (focusable.length === 0) {
    dialog.focus?.();
    return true;
  }

  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  const isInsideDialog = Boolean(activeElement && dialog.contains(activeElement));
  const activeIndex = isInsideDialog ? focusable.indexOf(activeElement as HTMLElement) : -1;

  if (!isInsideDialog || activeIndex === -1) {
    (e.shiftKey ? last : first).focus();
    return true;
  }

  const nextIndex = e.shiftKey
    ? activeIndex <= 0
      ? focusable.length - 1
      : activeIndex - 1
    : activeIndex >= focusable.length - 1
      ? 0
      : activeIndex + 1;

  focusable[nextIndex].focus();
  return true;
}

export interface UnsavedChangesModalProps {
  open: boolean;
  saving: boolean;
  validationErrors: string[];
  t: TranslateFn;
  returnFocusRef?: { current: HTMLElement | null };
  onSaveAndSwitch: () => void | Promise<void>;
  onDiscard: () => void;
  onCancel: () => void;
}

export function UnsavedChangesModal({
  open,
  saving,
  validationErrors,
  t,
  returnFocusRef,
  onSaveAndSwitch,
  onDiscard,
  onCancel,
}: UnsavedChangesModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const savingRef = useRef(saving);
  savingRef.current = saving;
  const onCancelRef = useRef(onCancel);
  onCancelRef.current = onCancel;
  const returnFocusRefRef = useRef(returnFocusRef);
  returnFocusRefRef.current = returnFocusRef;

  useEffect(() => {
    if (!open) return;
    const activeEl = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const fallbackEl = returnFocusRefRef.current?.current;
    const previousActiveElement =
      activeEl && activeEl !== document.body
        ? activeEl
        : fallbackEl instanceof HTMLElement
          ? fallbackEl
          : activeEl;
    cancelBtnRef.current?.focus?.();
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!savingRef.current) {
          onCancelRef.current();
        }
        return;
      }
      const dialog = dialogRef.current;
      if (dialog) {
        trapModalTabKey(e, dialog, document.activeElement);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (returnFocusRefRef.current) {
        returnFocusRefRef.current.current = null;
      }
      if (previousActiveElement && previousActiveElement.isConnected) {
        previousActiveElement.focus();
      }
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
        ref={dialogRef}
        id="unsaved-changes-modal"
        class="modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="unsaved-modal-title"
        aria-describedby="unsaved-modal-desc"
        tabIndex={-1}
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
