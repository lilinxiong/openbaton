/** @jsxImportSource preact */
import type { MrShortcutAction, MrShortcutsConfig, TranslateFn } from "../../../types";
import {
  DEFAULT_MR_SHORTCUTS,
  formatShortcutLabel,
  MR_SHORTCUT_ACTIONS,
  normalizeShortcutString,
} from "../shortcuts";
import {
  clampDiffFontSize,
  DEFAULT_DIFF_FONT_SIZE,
  MAX_DIFF_FONT_SIZE,
  MIN_DIFF_FONT_SIZE,
} from "./types";

export interface ShortcutsAndDisplaySectionProps {
  t: TranslateFn;
  diffFontSize: number;
  shortcuts: MrShortcutsConfig;
  recordingAction: MrShortcutAction | null;
  shortcutConflicts: Map<MrShortcutAction, MrShortcutAction[]>;
  allShortcutsDefault: boolean;
  onDiffFontSizeChange: (nextSize: number) => void;
  onResetAllShortcuts: () => void;
  onToggleRecordAction: (action: MrShortcutAction) => void;
  onBlurRecordAction: (action: MrShortcutAction) => void;
  onClearShortcutRow: (action: MrShortcutAction) => void;
  onResetShortcutRow: (action: MrShortcutAction) => void;
}

export function ShortcutsAndDisplaySection({
  t,
  diffFontSize,
  shortcuts,
  recordingAction,
  shortcutConflicts,
  allShortcutsDefault,
  onDiffFontSizeChange,
  onResetAllShortcuts,
  onToggleRecordAction,
  onBlurRecordAction,
  onClearShortcutRow,
  onResetShortcutRow,
}: ShortcutsAndDisplaySectionProps) {
  return (
    <>
      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">{t("mrCodeDisplaySection")}</h3>
            <div class="card-subtitle">{t("mrCodeDisplayHint")}</div>
          </div>
        </div>
        <div class="pref-rows">
          <div class="pref-row">
            <div style={{ flex: "1 1 200px", minWidth: 0 }}>
              <label class="pref-row-label" for="mr-diff-font-size-slider">
                {t("mrDiffFontSizeLabel")}
              </label>
            </div>
            <div class="mr-font-size-controls">
              <input
                id="mr-diff-font-size-slider"
                type="range"
                min={MIN_DIFF_FONT_SIZE}
                max={MAX_DIFF_FONT_SIZE}
                step={1}
                class="mr-font-size-slider"
                value={diffFontSize}
                onInput={(e) =>
                  onDiffFontSizeChange(
                    clampDiffFontSize(Number((e.currentTarget as HTMLInputElement).value)),
                  )
                }
              />
              <span class="badge mono mr-font-size-badge">{diffFontSize}px</span>
              <button
                type="button"
                class="btn btn-sm"
                disabled={diffFontSize === DEFAULT_DIFF_FONT_SIZE}
                onClick={() => onDiffFontSizeChange(DEFAULT_DIFF_FONT_SIZE)}
              >
                {t("mrDiffFontSizeReset")}
              </button>
            </div>
          </div>
        </div>
        <div class="mr-font-preview-wrap">
          <div class="mr-font-preview-label">{t("mrDiffFontSizePreview")}</div>
          <div class="mr-font-preview-box mono" style={{ fontSize: `${diffFontSize}px` }}>
            <div class="mr-font-preview-line">
              <span class="mr-font-preview-ln">14</span>
              <span class="mr-font-preview-code">{"  const timeoutMs = config.timeoutSec * 1000;"}</span>
            </div>
            <div class="mr-font-preview-line is-del">
              <span class="mr-font-preview-ln">15</span>
              <span class="mr-font-preview-code">{"- return fetchWithRetry(url, timeoutMs);"}</span>
            </div>
            <div class="mr-font-preview-line is-add">
              <span class="mr-font-preview-ln">15</span>
              <span class="mr-font-preview-code">
                {"+ return fetchWithRetry(url, Math.max(timeoutMs, 5000));"}
              </span>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">{t("mrShortcutsSection")}</h3>
            <div class="card-subtitle">{t("mrShortcutsHint")}</div>
          </div>
          <button
            type="button"
            class="btn btn-sm"
            disabled={allShortcutsDefault}
            onClick={onResetAllShortcuts}
          >
            {t("mrShortcutsResetAll")}
          </button>
        </div>

        <div class="mr-shortcuts-list">
          {MR_SHORTCUT_ACTIONS.map((action) => {
            const currentBinding = shortcuts[action];
            const isRecording = recordingAction === action;
            const isModified =
              normalizeShortcutString(currentBinding) !==
              normalizeShortcutString(DEFAULT_MR_SHORTCUTS[action]);
            const conflicts = shortcutConflicts.get(action);
            const displayLabel = formatShortcutLabel(currentBinding);

            return (
              <div
                key={action}
                class={`mr-shortcut-row ${conflicts ? "has-conflict" : ""}`}
              >
                <div class="mr-shortcut-info">
                  <span class="mr-shortcut-label">{t(`mrShortcutAction_${action}`)}</span>
                  {conflicts && (
                    <span class="mr-shortcut-conflict">
                      ⚠{" "}
                      {t("mrShortcutsConflict", {
                        actions: conflicts
                          .map((a) => t(`mrShortcutAction_${a}`))
                          .join(", "),
                      })}
                    </span>
                  )}
                </div>
                <div class="mr-shortcut-controls">
                  <button
                    type="button"
                    class={`btn btn-sm mr-shortcut-record-btn ${
                      isRecording ? "is-recording" : !displayLabel ? "is-unassigned" : ""
                    }`}
                    onClick={() => onToggleRecordAction(action)}
                    onBlur={() => onBlurRecordAction(action)}
                  >
                    {isRecording
                      ? t("mrShortcutsRecording")
                      : displayLabel || t("mrShortcutsUnassigned")}
                  </button>
                  {currentBinding !== "" && !isRecording && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => onClearShortcutRow(action)}
                    >
                      {t("mrShortcutsClearRow")}
                    </button>
                  )}
                  {isModified && (
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => onResetShortcutRow(action)}
                    >
                      {t("mrShortcutsResetRow")}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </>
  );
}
