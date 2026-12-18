/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import { FUNNEL_NOISE_CATEGORIES, type FunnelNoiseCategory } from "./types";

export interface L1TriageOption {
  id: string;
  label: string;
  resolvedModel: string;
  isProvider: boolean;
}

export interface FunnelConfigSectionProps {
  t: TranslateFn;
  funnelL0Enabled: boolean;
  funnelL1Enabled: boolean;
  funnelL1ProviderId: string;
  funnelL1Model: string;
  funnelCustomPrompt: string;
  funnelCategories: FunnelNoiseCategory[];
  l1TriageOptions: L1TriageOption[];
  selectedL1Option: L1TriageOption | null;
  onL0EnabledChange: (next: boolean) => void;
  onL1EnabledChange: (next: boolean) => void;
  onL1ProviderChange: (nextId: string) => void;
  onL1ModelChange: (nextModel: string) => void;
  onFunnelCustomPromptChange: (nextPrompt: string) => void;
  onToggleCategory: (cat: FunnelNoiseCategory) => void;
  onOpenProviders?: () => void;
}

export function FunnelConfigSection({
  t,
  funnelL0Enabled,
  funnelL1Enabled,
  funnelL1ProviderId,
  funnelL1Model,
  funnelCustomPrompt,
  funnelCategories,
  l1TriageOptions,
  selectedL1Option,
  onL0EnabledChange,
  onL1EnabledChange,
  onL1ProviderChange,
  onL1ModelChange,
  onFunnelCustomPromptChange,
  onToggleCategory,
  onOpenProviders,
}: FunnelConfigSectionProps) {
  return (
    <div class="card" id="mr-funnel-pipeline-card">
      <div class="card-header">
        <div>
          <h3 class="card-title">{t("mrFunnelSection")}</h3>
          <div class="card-subtitle">{t("mrFunnelHint")}</div>
        </div>
      </div>

      <div class="pref-rows">
        <div class="pref-row">
          <div style={{ flex: "1 1 260px", minWidth: 0 }}>
            <div class="pref-row-label">{t("mrFunnelL0Label")}</div>
            <div class="field-hint">{t("mrFunnelL0Hint")}</div>
          </div>
          <label class="toggle">
            <input
              id="toggle-funnel-l0"
              type="checkbox"
              checked={funnelL0Enabled}
              onChange={(e) => onL0EnabledChange((e.currentTarget as HTMLInputElement).checked)}
            />
            <span class="toggle-track"><span class="toggle-thumb" /></span>
            <span>{funnelL0Enabled ? t("enabled") : t("disabled")}</span>
          </label>
        </div>

        <div class="mr-funnel-l1-subsettings">
          <div class="pref-row">
            <div style={{ flex: "1 1 260px", minWidth: 0 }}>
              <div class="pref-row-label">{t("mrFunnelL1Label")}</div>
              <div class="field-hint">{t("mrFunnelL1Hint")}</div>
            </div>
            <label class="toggle">
              <input
                id="toggle-funnel-l1"
                type="checkbox"
                checked={funnelL1Enabled}
                onChange={(e) => onL1EnabledChange((e.currentTarget as HTMLInputElement).checked)}
              />
              <span class="toggle-track"><span class="toggle-thumb" /></span>
              <span>{funnelL1Enabled ? t("enabled") : t("disabled")}</span>
            </label>
          </div>

          {funnelL1Enabled && (
            <>
              <div class="pref-row">
                <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                  <label class="pref-row-label" htmlFor="select-funnel-l1-provider">
                    {t("mrFunnelL1ProviderLabel")}
                  </label>
                  <div class="field-hint">
                    {selectedL1Option?.resolvedModel
                      ? t("mrFunnelL1ResolvedModel", { model: selectedL1Option.resolvedModel })
                      : selectedL1Option
                        ? t("mrFunnelL1NoTriageModel")
                        : t("mrFunnelL1AutoOption")}
                  </div>
                </div>
                <select
                  id="select-funnel-l1-provider"
                  class="select mr-settings-select"
                  value={funnelL1ProviderId}
                  onChange={(e) => onL1ProviderChange((e.currentTarget as HTMLSelectElement).value)}
                >
                  <option value="">{t("mrFunnelL1AutoOption")}</option>
                  {l1TriageOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>

              <div class="pref-row">
                <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                  <label class="pref-row-label" htmlFor="input-funnel-l1-model">
                    {t("mrFunnelL1ModelOverrideLabel")}
                  </label>
                </div>
                <input
                  id="input-funnel-l1-model"
                  type="text"
                  class="input mono mr-settings-select"
                  value={funnelL1Model}
                  placeholder={
                    selectedL1Option?.resolvedModel
                      ? t("mrFunnelL1ModelOverridePlaceholder", {
                          model: selectedL1Option.resolvedModel,
                        })
                      : "mimo-v2-flash / deepseek-chat"
                  }
                  onInput={(e) => onL1ModelChange((e.currentTarget as HTMLInputElement).value)}
                />
              </div>

              {selectedL1Option && !selectedL1Option.resolvedModel && !funnelL1Model.trim() && (
                <div class="notice warning mr-l1-triage-warn">
                  <span>{t("mrFunnelL1NoTriageModel")}</span>
                  {selectedL1Option.isProvider && onOpenProviders && (
                    <button type="button" class="btn btn-sm" onClick={onOpenProviders}>
                      {t("mrGlobalProvidersManageBtn")}
                    </button>
                  )}
                </div>
              )}

              <div class="pref-row mr-funnel-custom-prompt-row">
                <div class="mr-funnel-custom-prompt-header">
                  <label class="pref-row-label" htmlFor="textarea-funnel-l1-custom-prompt">
                    {t("mrFunnelL1CustomPromptLabel")}
                  </label>
                  <div class="field-hint">{t("mrFunnelL1CustomPromptHint")}</div>
                </div>
                <textarea
                  id="textarea-funnel-l1-custom-prompt"
                  class="mr-funnel-custom-prompt-textarea"
                  rows={3}
                  value={funnelCustomPrompt}
                  placeholder={t("mrFunnelL1CustomPromptPlaceholder")}
                  onInput={(e) =>
                    onFunnelCustomPromptChange((e.currentTarget as HTMLTextAreaElement).value)
                  }
                />
              </div>
            </>
          )}
        </div>

        <div class="pref-row">
          <div style={{ flex: "1 1 260px", minWidth: 0 }}>
            <div class="pref-row-label">{t("mrFunnelCategoriesLabel")}</div>
          </div>
          <div class="mr-funnel-category-chips">
            {FUNNEL_NOISE_CATEGORIES.map((cat) => {
              const checked = funnelCategories.includes(cat);
              return (
                <label key={cat} class={`mr-chip mr-funnel-cat-check ${checked ? "active" : ""}`}>
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={() => onToggleCategory(cat)}
                  />
                  <span>{t(`mrFunnelCat_${cat}`)}</span>
                </label>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
