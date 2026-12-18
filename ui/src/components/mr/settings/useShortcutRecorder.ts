import { useEffect } from "preact/hooks";
import type { MrShortcutAction, MrShortcutsConfig } from "../../../types";
import { eventToShortcutString } from "../shortcuts";

export function useShortcutRecorder(
  recordingAction: MrShortcutAction | null,
  setRecordingAction: (next: MrShortcutAction | null) => void,
  setShortcuts: (updater: (prev: MrShortcutsConfig) => MrShortcutsConfig) => void,
) {
  useEffect(() => {
    if (!recordingAction) return;
    const onRecordKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecordingAction(null);
        return;
      }
      const captured = eventToShortcutString(e);
      if (!captured) return;
      setShortcuts((prev) => ({
        ...prev,
        [recordingAction]: captured,
      }));
      setRecordingAction(null);
    };
    window.addEventListener("keydown", onRecordKeyDown, true);
    return () => window.removeEventListener("keydown", onRecordKeyDown, true);
  }, [recordingAction, setRecordingAction, setShortcuts]);
}
