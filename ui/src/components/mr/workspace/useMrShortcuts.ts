import { batch } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { activateContextButton } from "../diff/context-shortcuts";
import { matchesShortcut } from "../shortcuts";
import { DEFAULT_DIFF_FONT_SIZE, type MrViewPrefsLocal } from "../viewPrefs";
import { isEditableEventTarget } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";

export function useMrShortcuts(params: {
  store: MrWorkspaceStore;
  searchInputRef: { current: HTMLInputElement | null };
  handleToggleRead: (filePath: string) => Promise<void>;
  handleDiffFontSizeChange: (nextSize: number) => void;
  updateViewPref: (patch: Partial<MrViewPrefsLocal>) => void;
}) {
  const { store, searchInputRef, handleToggleRead, handleDiffFontSizeChange, updateViewPref } =
    params;

  const subView = store.subView.value;
  const authDialog = store.authDialog.value;
  const activeShortcuts = store.activeShortcuts.value;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (subView !== "review" || authDialog !== null) return;
      if (e.defaultPrevented) return;

      const inEditable = isEditableEventTarget(e.target);
      if (inEditable) {
        if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey) {
          (e.target as HTMLElement).blur();
          return;
        }
        if (!e.metaKey && !e.ctrlKey && !e.altKey) {
          return;
        }
      }

      if (matchesShortcut(e, activeShortcuts.font_increase)) {
        e.preventDefault();
        handleDiffFontSizeChange(store.refs.viewPrefs.diffFontSize + 1);
        return;
      }
      if (matchesShortcut(e, activeShortcuts.font_decrease)) {
        e.preventDefault();
        handleDiffFontSizeChange(store.refs.viewPrefs.diffFontSize - 1);
        return;
      }
      if (matchesShortcut(e, activeShortcuts.font_reset)) {
        e.preventDefault();
        handleDiffFontSizeChange(DEFAULT_DIFF_FONT_SIZE);
        return;
      }

      if (matchesShortcut(e, activeShortcuts.search)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        return;
      }

      if (matchesShortcut(e, activeShortcuts.next_file)) {
        const orderedPaths = store.orderedPaths.peek();
        if (orderedPaths.length > 0) {
          e.preventDefault();
          const cur = store.selectedPath.peek();
          const idx = cur ? orderedPaths.indexOf(cur) : -1;
          const nextIdx = idx < 0 ? 0 : Math.min(orderedPaths.length - 1, idx + 1);
          batch(() => {
            store.selectedPath.value = orderedPaths[nextIdx];
            store.focusedCommentId.value = null;
          });
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.prev_file)) {
        const orderedPaths = store.orderedPaths.peek();
        if (orderedPaths.length > 0) {
          e.preventDefault();
          const cur = store.selectedPath.peek();
          const idx = cur ? orderedPaths.indexOf(cur) : 0;
          const prevIdx = idx <= 0 ? 0 : idx - 1;
          batch(() => {
            store.selectedPath.value = orderedPaths[prevIdx];
            store.focusedCommentId.value = null;
          });
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.toggle_read)) {
        const cur = store.selectedPath.peek();
        if (cur) {
          e.preventDefault();
          void handleToggleRead(cur);
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.file_comment)) {
        if (store.selectedPath.peek()) {
          e.preventDefault();
          store.fileCommentSignal.value = store.fileCommentSignal.peek() + 1;
        }
        return;
      }

      if (matchesShortcut(e, activeShortcuts.toggle_wrap)) {
        if (store.selectedPath.peek()) {
          e.preventDefault();
          updateViewPref({ wrapLines: !store.refs.viewPrefs.wrapLines });
        }
        return;
      }

      if (inEditable) return;
      if (matchesShortcut(e, activeShortcuts.expand_context_before)) {
        if (activateContextButton("before")) e.preventDefault();
        return;
      }
      if (matchesShortcut(e, activeShortcuts.expand_context_after)) {
        if (activateContextButton("after")) e.preventDefault();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    store,
    subView,
    authDialog,
    activeShortcuts,
    searchInputRef,
    handleToggleRead,
    handleDiffFontSizeChange,
    updateViewPref,
  ]);
}
