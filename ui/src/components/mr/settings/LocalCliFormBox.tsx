/** @jsxImportSource preact */
import type { LocalCliPresetMeta, MrLocalCliPreset, TranslateFn } from "../../../types";
import {
  DEFAULT_GEMINI_MODELS,
  LOCAL_CLI_PRESET_ORDER,
  type LocalCliFormState,
} from "./types";

export interface LocalCliFormBoxProps {
  t: TranslateFn;
  localCliForm: LocalCliFormState;
  localCliFormError: string | null;
  localCliPresets?: Record<MrLocalCliPreset, LocalCliPresetMeta>;
  onSelectPreset: (cliPreset: MrLocalCliPreset) => void;
  onChangeForm: (updater: (prev: LocalCliFormState) => LocalCliFormState) => void;
  onCancel: () => void;
  onSubmit: () => void;
}

export function LocalCliFormBox({
  t,
  localCliForm,
  localCliFormError,
  localCliPresets,
  onSelectPreset,
  onChangeForm,
  onCancel,
  onSubmit,
}: LocalCliFormBoxProps) {
  return (
    <div class="mr-api-form-box">
      <div class="field-label" style={{ marginBottom: "8px" }}>
        {t("mrPresetLabel")}
      </div>
      <div class="mr-preset-pills">
        {LOCAL_CLI_PRESET_ORDER.map((presetKey) => (
          <button
            key={presetKey}
            type="button"
            class={`mr-chip ${localCliForm.cliPreset === presetKey ? "active" : ""}`}
            onClick={() => onSelectPreset(presetKey)}
          >
            {presetKey === "gemini-api"
              ? t("mrLocalCliPresetGemini")
              : t("mrLocalCliPresetCustom")}
          </button>
        ))}
      </div>

      <div class="field-hint" style={{ marginTop: "8px" }}>
        {localCliForm.cliPreset === "gemini-api"
          ? t("mrLocalCliPresetHintGemini")
          : t("mrLocalCliPresetHintCustom")}
      </div>

      {localCliForm.cliPreset === "gemini-api" && (
        <div class="field-hint" style={{ marginTop: "4px" }}>
          <span
            class={`badge ${
              localCliPresets?.["gemini-api"]?.detectedAvailable ? "enabled" : "warn"
            }`}
          >
            {localCliPresets?.["gemini-api"]?.detectedAvailable
              ? t("mrLocalCliDetected")
              : t("mrLocalCliNotDetected")}
          </span>
        </div>
      )}

      {localCliFormError && (
        <div class="notice error" style={{ margin: "10px 0" }}>
          {localCliFormError}
        </div>
      )}

      <div class="form-grid" style={{ marginTop: "12px" }}>
        <div class="field">
          <label class="field-label">{t("mrEngineIdLabel")}</label>
          <input
            type="text"
            class="input mono"
            value={localCliForm.id}
            disabled={localCliForm.editingId !== null}
            onInput={(e) =>
              onChangeForm((p) => ({
                ...p,
                id: (e.currentTarget as HTMLInputElement).value,
              }))
            }
          />
        </div>
        <div class="field">
          <label class="field-label">{t("mrEngineNameLabel")}</label>
          <input
            type="text"
            class="input"
            value={localCliForm.name}
            onInput={(e) =>
              onChangeForm((p) => ({
                ...p,
                name: (e.currentTarget as HTMLInputElement).value,
              }))
            }
          />
        </div>
        <div class="field full">
          <label class="field-label">{t("mrLocalCliCommandLabel")}</label>
          <input
            type="text"
            class="input mono"
            value={localCliForm.command}
            placeholder={t("mrLocalCliCommandPlaceholder")}
            onInput={(e) =>
              onChangeForm((p) => ({
                ...p,
                command: (e.currentTarget as HTMLInputElement).value,
              }))
            }
          />
        </div>
        {localCliForm.cliPreset !== "gemini-api" && (
          <div class="field full">
            <label class="field-label">{t("mrLocalCliArgsLabel")}</label>
            <input
              type="text"
              class="input mono"
              value={localCliForm.argsText}
              placeholder={t("mrLocalCliArgsPlaceholder")}
              onInput={(e) =>
                onChangeForm((p) => ({
                  ...p,
                  argsText: (e.currentTarget as HTMLInputElement).value,
                }))
              }
            />
          </div>
        )}
        <div class="field full">
          <label class="field-label">
            {localCliForm.cliPreset === "gemini-api"
              ? t("mrEngineModelLabel")
              : t("mrLocalCliModelOptionalLabel")}
          </label>
          {localCliForm.cliPreset === "gemini-api" && (
            <div class="mr-preset-pills" style={{ marginBottom: "6px" }}>
              {(localCliPresets?.["gemini-api"]?.suggestedModels ?? DEFAULT_GEMINI_MODELS).map(
                (modelOpt) => (
                  <button
                    key={modelOpt}
                    type="button"
                    class={`mr-chip ${localCliForm.model === modelOpt ? "active" : ""}`}
                    onClick={() => onChangeForm((p) => ({ ...p, model: modelOpt }))}
                  >
                    {modelOpt}
                  </button>
                ),
              )}
            </div>
          )}
          <input
            type="text"
            class="input mono"
            value={localCliForm.model}
            placeholder={t("mrLocalCliModelPlaceholder")}
            onInput={(e) =>
              onChangeForm((p) => ({
                ...p,
                model: (e.currentTarget as HTMLInputElement).value,
              }))
            }
          />
        </div>
      </div>

      <div class="mr-api-form-footer">
        <label class="toggle">
          <input
            type="checkbox"
            checked={localCliForm.useProxy}
            onChange={(e) =>
              onChangeForm((p) => ({
                ...p,
                useProxy: (e.currentTarget as HTMLInputElement).checked,
              }))
            }
          />
          <span class="toggle-track"><span class="toggle-thumb" /></span>
          <span>{t("mrLocalCliUseProxyLabel")}</span>
        </label>

        <div class="mr-api-form-actions">
          <button type="button" class="btn btn-sm" onClick={onCancel}>
            {t("mrCancelBtn")}
          </button>
          <button type="button" class="btn btn-sm btn-primary" onClick={onSubmit}>
            {localCliForm.editingId !== null
              ? t("mrUpdateEngineBtn")
              : t("mrConfirmAddEngineBtn")}
          </button>
        </div>
      </div>
    </div>
  );
}
