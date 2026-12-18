/** @jsxImportSource preact */
import type {
  ApiProviderStatus,
  CodeRabbitPluginStatus,
  LocalCliPresetMeta,
  MrCollaborationMode,
  MrLocalCliPreset,
  TranslateFn,
  UpdateCodeRabbitAddHostRequest,
} from "../../../types";
import { CloudGuardrailsBox } from "./CloudGuardrailsBox";
import { LocalCliFormBox } from "./LocalCliFormBox";
import type { DraftEngineRow, LocalCliFormState } from "./types";

export interface EnginesAndCloudSectionProps {
  t: TranslateFn;
  mode: MrCollaborationMode;
  cloudNotice: { type: "success" | "error"; text: string } | null;
  hasGlobalDisclaimer: boolean;
  effectiveDisclaimerAcceptedAt: string;
  globalDisclaimerChecked: boolean;
  globalDisclaimerBusy: boolean;
  cloudAllowedHosts: string[];
  cloudWhitelistBusy: boolean;
  codeRabbit: CodeRabbitPluginStatus | null;
  codeRabbitInstalled: boolean;
  canToggleCodeRabbit: boolean;
  crBusy: boolean;
  providers: ApiProviderStatus[];
  providerBusyIds: Record<string, boolean>;
  builtinEngines: DraftEngineRow[];
  localCliEngines: DraftEngineRow[];
  synthesizableEngines: DraftEngineRow[];
  synthesizerEnabled: boolean;
  synthesizerEngineId: string;
  showLocalCliForm: boolean;
  localCliForm: LocalCliFormState;
  localCliFormError: string | null;
  localCliPresets?: Record<MrLocalCliPreset, LocalCliPresetMeta>;
  onModeChange: (next: MrCollaborationMode) => void;
  onDismissCloudNotice: () => void;
  onGlobalDisclaimerCheckedChange: (next: boolean) => void;
  onAcceptGlobalDisclaimer: () => void;
  onCloudWhitelistAddHost: (payload: UpdateCodeRabbitAddHostRequest) => Promise<void>;
  onCloudWhitelistRemoveHost: (host: string) => Promise<void>;
  onCodeRabbitToggle: (nextEnabled: boolean) => void;
  onProviderToggleMr: (provider: ApiProviderStatus, nextEnabled: boolean) => void;
  onToggleEngineEnabled: (engineId: string, nextVal: boolean) => void;
  onToggleEngineProxy: (engineId: string, nextVal: boolean) => void;
  onOpenAddLocalCliForm: () => void;
  onEditLocalCliEngine: (engine: DraftEngineRow) => void;
  onDeleteLocalCliEngine: (engineId: string) => void;
  onSelectLocalCliPreset: (cliPreset: MrLocalCliPreset) => void;
  onChangeLocalCliForm: (updater: (prev: LocalCliFormState) => LocalCliFormState) => void;
  onCancelLocalCliForm: () => void;
  onSubmitLocalCliForm: () => void;
  onSynthesizerEnabledChange: (next: boolean) => void;
  onSynthesizerEngineIdChange: (nextId: string) => void;
  onOpenPlugins?: () => void;
  onOpenProviders?: () => void;
}

export function EnginesAndCloudSection({
  t,
  mode,
  cloudNotice,
  hasGlobalDisclaimer,
  effectiveDisclaimerAcceptedAt,
  globalDisclaimerChecked,
  globalDisclaimerBusy,
  cloudAllowedHosts,
  cloudWhitelistBusy,
  codeRabbit,
  codeRabbitInstalled,
  canToggleCodeRabbit,
  crBusy,
  providers,
  providerBusyIds,
  builtinEngines,
  localCliEngines,
  synthesizableEngines,
  synthesizerEnabled,
  synthesizerEngineId,
  showLocalCliForm,
  localCliForm,
  localCliFormError,
  localCliPresets,
  onModeChange,
  onDismissCloudNotice,
  onGlobalDisclaimerCheckedChange,
  onAcceptGlobalDisclaimer,
  onCloudWhitelistAddHost,
  onCloudWhitelistRemoveHost,
  onCodeRabbitToggle,
  onProviderToggleMr,
  onToggleEngineEnabled,
  onToggleEngineProxy,
  onOpenAddLocalCliForm,
  onEditLocalCliEngine,
  onDeleteLocalCliEngine,
  onSelectLocalCliPreset,
  onChangeLocalCliForm,
  onCancelLocalCliForm,
  onSubmitLocalCliForm,
  onSynthesizerEnabledChange,
  onSynthesizerEngineIdChange,
  onOpenPlugins,
  onOpenProviders,
}: EnginesAndCloudSectionProps) {
  return (
    <>
      <div class="card" id="mr-engines-pool-card">
        <div class="card-header">
          <div>
            <h3 class="card-title">{t("mrEnginesSection")}</h3>
          </div>
        </div>

        <div class="pref-rows" style={{ marginBottom: "14px" }}>
          <div class="pref-row">
            <div style={{ flex: "1 1 260px", minWidth: 0 }}>
              <div class="pref-row-label">{t("mrModeLabel")}</div>
              <div class="field-hint">{t("mrModeHint")}</div>
            </div>
            <select
              class="select mr-settings-select"
              value={mode}
              onChange={(e) =>
                onModeChange((e.currentTarget as HTMLSelectElement).value as MrCollaborationMode)
              }
            >
              <option value="cross_review">{t("mrModeCrossReview")}</option>
              <option value="load_balance">{t("mrModeLoadBalance")}</option>
            </select>
          </div>
        </div>

        <CloudGuardrailsBox
          t={t}
          cloudNotice={cloudNotice}
          hasGlobalDisclaimer={hasGlobalDisclaimer}
          effectiveDisclaimerAcceptedAt={effectiveDisclaimerAcceptedAt}
          globalDisclaimerChecked={globalDisclaimerChecked}
          globalDisclaimerBusy={globalDisclaimerBusy}
          cloudAllowedHosts={cloudAllowedHosts}
          cloudWhitelistBusy={cloudWhitelistBusy}
          onDismissCloudNotice={onDismissCloudNotice}
          onGlobalDisclaimerCheckedChange={onGlobalDisclaimerCheckedChange}
          onAcceptGlobalDisclaimer={onAcceptGlobalDisclaimer}
          onCloudWhitelistAddHost={onCloudWhitelistAddHost}
          onCloudWhitelistRemoveHost={onCloudWhitelistRemoveHost}
        />

        <div class="mr-engine-group-header" style={{ marginTop: "14px" }}>
          <div class="mr-engine-group-title">{t("mrL2EnginesSectionTitle")}</div>
          <div class="mr-engine-card-actions">
            {onOpenPlugins && (
              <button type="button" class="btn btn-sm" id="btn-mr-open-plugins" onClick={onOpenPlugins}>
                {t("mrCodeRabbitManageBtn")}
              </button>
            )}
            {onOpenProviders && (
              <button type="button" class="btn btn-sm" id="btn-mr-open-providers" onClick={onOpenProviders}>
                {t("mrGlobalProvidersManageBtn")}
              </button>
            )}
          </div>
        </div>

        <div class="mr-engine-cards">
          <div class="mr-engine-card" id="mr-coderabbit-access-card">
            <div class="mr-engine-card-top">
              <div class="mr-engine-card-info">
                <strong>{t("mrCodeRabbitCardTitle")}</strong>
                <span class="badge mono">coderabbit</span>
                <span class={`badge ${codeRabbitInstalled ? "enabled" : "warn"}`}>
                  {codeRabbitInstalled ? t("pluginInstalledBadge") : t("pluginNotInstalledBadge")}
                </span>
                {codeRabbitInstalled && (
                  <span class={`badge ${codeRabbit?.auth?.authenticated ? "enabled" : "warn"}`}>
                    {codeRabbit?.auth?.authenticated
                      ? t("pluginAuthAuthenticated")
                      : t("pluginAuthNotLoggedIn")}
                  </span>
                )}
              </div>
              <label
                class={`toggle ${!canToggleCodeRabbit ? "is-disabled" : ""}`}
                title={
                  !codeRabbitInstalled
                    ? t("mrCodeRabbitNeedInstallHint")
                    : !hasGlobalDisclaimer
                      ? t("mrCodeRabbitNeedDisclaimer")
                      : undefined
                }
              >
                <input
                  id="toggle-mr-coderabbit-enabled"
                  type="checkbox"
                  checked={Boolean(codeRabbit?.config.enabled)}
                  disabled={!canToggleCodeRabbit || crBusy}
                  onChange={(e) =>
                    onCodeRabbitToggle((e.currentTarget as HTMLInputElement).checked)
                  }
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
              </label>
            </div>
          </div>

          {providers.length === 0 ? (
            <div class="field-hint" style={{ padding: "6px 0" }}>
              {t("mrGlobalProvidersEmpty")}
            </div>
          ) : (
            providers.map((provider) => {
              const busy = Boolean(providerBusyIds[provider.id]);
              const reviewModel = provider.review_models?.[0] || provider.models?.[0];
              const triageModel = provider.triage_models?.[0];
              const canToggle =
                provider.hasApiKey && (hasGlobalDisclaimer || globalDisclaimerChecked);

              return (
                <div
                  key={provider.id}
                  class="mr-engine-card"
                  id={`mr-provider-card-${provider.id}`}
                >
                  <div class="mr-engine-card-top">
                    <div class="mr-engine-card-info">
                      <strong>{provider.name}</strong>
                      <span class="badge mono">{provider.id}</span>
                      <span class="badge">{provider.protocol}</span>
                      {reviewModel && (
                        <span class="badge mono">
                          {t("mrProviderReviewModelBadge", { model: reviewModel })}
                        </span>
                      )}
                      {triageModel && (
                        <span class="badge mono">
                          {t("mrProviderTriageModelBadge", { model: triageModel })}
                        </span>
                      )}
                      <span class={`badge ${provider.hasApiKey ? "enabled" : "warn"}`}>
                        {provider.hasApiKey
                          ? t("providerApiKeyConfiguredHint", {
                              hint: provider.apiKeyHint || "••••",
                            })
                          : t("providerApiKeyNotSet")}
                      </span>
                    </div>
                    <label
                      class={`toggle ${!canToggle ? "is-disabled" : ""}`}
                      title={
                        !provider.hasApiKey
                          ? t("mrProviderNeedKeyHint")
                          : !hasGlobalDisclaimer
                            ? t("mrProviderNeedDisclaimer")
                            : undefined
                      }
                    >
                      <input
                        id={`toggle-mr-provider-${provider.id}`}
                        type="checkbox"
                        checked={Boolean(provider.mr_enabled)}
                        disabled={!canToggle || busy}
                        onChange={(e) =>
                          onProviderToggleMr(
                            provider,
                            (e.currentTarget as HTMLInputElement).checked,
                          )
                        }
                      />
                      <span class="toggle-track"><span class="toggle-thumb" /></span>
                    </label>
                  </div>
                </div>
              );
            })
          )}
        </div>

        <div class="mr-engine-group-title" style={{ marginTop: "16px" }}>
          {t("mrBuiltinClisTitle")}
        </div>
        <div class="mr-engine-cards">
          {builtinEngines.map((eng) => {
            const models =
              eng.batonReviewModels.length > 0 ? eng.batonReviewModels : eng.fallbackModels;
            return (
              <div key={eng.id} class="mr-engine-card">
                <div class="mr-engine-card-top">
                  <div class="mr-engine-card-info">
                    <strong>{eng.name}</strong>
                    <span class="badge mono">{eng.cli || eng.id}</span>
                    <span class={`badge ${eng.cliAvailable ? "enabled" : "warn"}`}>
                      {eng.cliAvailable ? t("mrCliAvailable") : t("mrCliUnavailable")}
                    </span>
                  </div>
                  <label class="toggle">
                    <input
                      type="checkbox"
                      checked={eng.enabled}
                      onChange={(e) =>
                        onToggleEngineEnabled(eng.id, (e.currentTarget as HTMLInputElement).checked)
                      }
                    />
                    <span class="toggle-track"><span class="toggle-thumb" /></span>
                  </label>
                </div>
                <div class="mr-engine-card-meta">
                  {models.length > 0 ? (
                    <span class="field-hint">
                      {t("mrBatonReviewModels", { models: models.join(", ") })}
                    </span>
                  ) : (
                    <span class="field-hint">{t("mrBatonNoModels")}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>

        <div class="mr-engine-group-header">
          <div class="mr-engine-group-title">{t("mrLocalClisTitle")}</div>
          <button
            type="button"
            class="btn btn-sm btn-primary"
            onClick={onOpenAddLocalCliForm}
          >
            {t("mrAddLocalCliBtn")}
          </button>
        </div>

        {localCliEngines.length === 0 && !showLocalCliForm && (
          <div class="field-hint" style={{ padding: "6px 0" }}>
            {t("mrNoLocalClis")}
          </div>
        )}

        <div class="mr-engine-cards">
          {localCliEngines.map((eng) => {
            const presetTag =
              eng.cliPreset === "gemini-api"
                ? "gemini-api"
                : eng.cliPreset === "custom"
                  ? "custom"
                  : undefined;
            const cmdLine = [eng.command ?? "", ...(eng.args ?? [])].filter(Boolean).join(" ");
            return (
              <div key={eng.id} class="mr-engine-card">
                <div class="mr-engine-card-top">
                  <div class="mr-engine-card-info">
                    <strong>{eng.name}</strong>
                    <span class="badge mono">{eng.id}</span>
                    {presetTag && <span class="badge">{presetTag}</span>}
                    {eng.model && <span class="badge mono">{eng.model}</span>}
                    <span class={`badge ${eng.cliAvailable ? "enabled" : "warn"}`}>
                      {eng.cliAvailable ? t("mrCliAvailable") : t("mrCliUnavailable")}
                    </span>
                  </div>
                  <div class="mr-engine-card-actions">
                    <label class="toggle" title={t("mrLocalCliUseProxyLabel")}>
                      <input
                        type="checkbox"
                        checked={eng.useProxy !== false}
                        onChange={(e) =>
                          onToggleEngineProxy(
                            eng.id,
                            (e.currentTarget as HTMLInputElement).checked,
                          )
                        }
                      />
                      <span class="toggle-track"><span class="toggle-thumb" /></span>
                      <span class="field-hint">Proxy</span>
                    </label>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => onEditLocalCliEngine(eng)}
                    >
                      {t("mrEditEngineBtn")}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-danger"
                      onClick={() => onDeleteLocalCliEngine(eng.id)}
                    >
                      {t("mrDeleteEngineBtn")}
                    </button>
                    <label class="toggle">
                      <input
                        type="checkbox"
                        checked={eng.enabled}
                        onChange={(e) =>
                          onToggleEngineEnabled(
                            eng.id,
                            (e.currentTarget as HTMLInputElement).checked,
                          )
                        }
                      />
                      <span class="toggle-track"><span class="toggle-thumb" /></span>
                    </label>
                  </div>
                </div>
                {cmdLine && <div class="mr-engine-card-meta mono field-hint">{cmdLine}</div>}
              </div>
            );
          })}
        </div>

        {showLocalCliForm && (
          <LocalCliFormBox
            t={t}
            localCliForm={localCliForm}
            localCliFormError={localCliFormError}
            localCliPresets={localCliPresets}
            onSelectPreset={onSelectLocalCliPreset}
            onChangeForm={onChangeLocalCliForm}
            onCancel={onCancelLocalCliForm}
            onSubmit={onSubmitLocalCliForm}
          />
        )}
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">{t("mrSynthesizerSection")}</h3>
            <div class="card-subtitle">{t("mrSynthesizerHint")}</div>
          </div>
        </div>
        <div class="pref-rows">
          <div class="pref-row">
            <span class="pref-row-label">{t("mrSynthesizerEnabledLabel")}</span>
            <label class="toggle">
              <input
                type="checkbox"
                checked={synthesizerEnabled}
                onChange={(e) =>
                  onSynthesizerEnabledChange((e.currentTarget as HTMLInputElement).checked)
                }
              />
              <span class="toggle-track"><span class="toggle-thumb" /></span>
              <span>{synthesizerEnabled ? t("enabled") : t("disabled")}</span>
            </label>
          </div>
          <div class="pref-row">
            <label class="pref-row-label" for="mr-synthesizer-select">
              {t("mrSynthesizerEngineLabel")}
            </label>
            <select
              id="mr-synthesizer-select"
              class="select mr-settings-select"
              value={synthesizerEngineId}
              disabled={!synthesizerEnabled}
              onChange={(e) =>
                onSynthesizerEngineIdChange((e.currentTarget as HTMLSelectElement).value)
              }
            >
              {synthesizableEngines.map((eng) => (
                <option key={eng.id} value={eng.id}>
                  {eng.name} ({eng.id})
                </option>
              ))}
            </select>
          </div>
        </div>
      </div>
    </>
  );
}
