/** @jsxImportSource preact */
import type { MrConfigResponse, TranslateFn } from "../../types";
import { DEFAULT_MR_SHORTCUTS } from "./shortcuts";
import { CustomPromptSection } from "./settings/CustomPromptSection";
import { EnginesAndCloudSection } from "./settings/EnginesAndCloudSection";
import { FunnelConfigSection } from "./settings/FunnelConfigSection";
import { HostsAndWorkspaceSection } from "./settings/HostsAndWorkspaceSection";
import { ShortcutsAndDisplaySection } from "./settings/ShortcutsAndDisplaySection";
import { useMrSettingsState } from "./settings/useMrSettingsState";

export interface MrSettingsPanelProps {
  token: string;
  configData: MrConfigResponse | null;
  t: TranslateFn;
  onConfigUpdated: (next: MrConfigResponse) => void;
  onConfigSaved?: () => void;
  onOpenPlugins?: () => void;
  onOpenProviders?: () => void;
}

export function MrSettingsPanel({
  token,
  configData,
  t,
  onConfigUpdated,
  onConfigSaved,
  onOpenPlugins,
  onOpenProviders,
}: MrSettingsPanelProps) {
  const s = useMrSettingsState({
    token,
    configData,
    t,
    onConfigUpdated,
    onConfigSaved,
  });

  return (
    <div class="mr-settings-scroll">
      <div class="content-container mr-settings-container">
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">{t("mrSettingsTitle")}</h2>
              <div class="card-subtitle">{t("mrSettingsSubtitle")}</div>
            </div>
            <div class="mr-settings-save-group">
              {s.autoSaveStatus === "saving" ? (
                <span class="mr-autosave-pill is-saving" role="status" aria-live="polite">
                  <span class="mr-mini-spinner" aria-hidden="true" />
                  <span>{t("mrAutoSaveSaving")}</span>
                </span>
              ) : s.autoSaveStatus === "error" ? (
                <div class="mr-autosave-pill is-error" role="status" aria-live="polite">
                  <span class="dot err" />
                  <span>{t("mrAutoSaveFailed")}</span>
                  <button
                    type="button"
                    id="btn-mr-autosave-retry"
                    class="btn btn-sm mr-autosave-retry-btn"
                    disabled={!configData}
                    onClick={s.handleRetrySave}
                  >
                    {t("mrAutoSaveRetryBtn")}
                  </button>
                </div>
              ) : s.isDirty ? (
                <span class="mr-autosave-pill is-pending" role="status" aria-live="polite">
                  <span class="dot warn" />
                  <span>{t("mrAutoSavePending")}</span>
                </span>
              ) : s.autoSaveStatus === "saved" ? (
                <span class="mr-autosave-pill is-saved" role="status" aria-live="polite">
                  <span class="dot on" />
                  <span>{t("mrAutoSaveSaved")}</span>
                </span>
              ) : null}
            </div>
          </div>

          {s.saveError && (
            <div class="notice error" style={{ marginBottom: "14px" }}>
              <span>{t("mrSettingsSaveFailed", { err: s.saveError })}</span>
              <button type="button" class="btn btn-sm" onClick={() => s.setSaveError(null)}>
                {t("dismiss")}
              </button>
            </div>
          )}

          <div class="pref-rows">
            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrMasterEnabledLabel")}</div>
                <div class="field-hint">{t("mrMasterEnabledHint")}</div>
              </div>
              <label class="toggle">
                <input
                  type="checkbox"
                  checked={s.enabled}
                  onChange={(e) => s.setEnabled((e.currentTarget as HTMLInputElement).checked)}
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{s.enabled ? t("enabled") : t("disabled")}</span>
              </label>
            </div>

            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrAutoReviewLabel")}</div>
                <div class="field-hint">{t("mrAutoReviewHint")}</div>
              </div>
              <label class="toggle">
                <input
                  type="checkbox"
                  checked={s.autoReview}
                  onChange={(e) => s.setAutoReview((e.currentTarget as HTMLInputElement).checked)}
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{s.autoReview ? t("enabled") : t("disabled")}</span>
              </label>
            </div>
          </div>
        </div>

        <CustomPromptSection
          t={t}
          prompt={s.customPrompt}
          draft={s.customPromptDraft}
          editing={s.customPromptEditing}
          saving={s.customPromptSaving}
          disabled={!configData}
          notice={s.customPromptNotice}
          onStartEdit={s.handleStartEditCustomPrompt}
          onChangeDraft={s.setCustomPromptDraft}
          onResetDefault={s.handleResetDefaultCustomPrompt}
          onCancelEdit={s.handleCancelEditCustomPrompt}
          onSavePrompt={() => void s.handleSaveCustomPrompt()}
          onDismissNotice={() => s.setCustomPromptNotice(null)}
        />

        <FunnelConfigSection
          t={t}
          planner={s.planner}
          defaultPlannerPrompt={configData?.defaultPlannerPrompt ?? ""}
          onPlannerChange={s.setPlanner}
          funnelL0Enabled={s.funnelL0Enabled}
          funnelL1Enabled={s.funnelL1Enabled}
          funnelL1ProviderId={s.funnelL1ProviderId}
          funnelL1Model={s.funnelL1Model}
          funnelCustomPrompt={s.funnelCustomPrompt}
          funnelCategories={s.funnelCategories}
          l1TriageOptions={s.l1TriageOptions}
          selectedL1Option={s.selectedL1Option}
          onL0EnabledChange={s.setFunnelL0Enabled}
          onL1EnabledChange={s.setFunnelL1Enabled}
          onL1ProviderChange={s.setFunnelL1ProviderId}
          onL1ModelChange={s.setFunnelL1Model}
          onFunnelCustomPromptChange={s.setFunnelCustomPrompt}
          onToggleCategory={s.toggleFunnelCategory}
          onOpenProviders={onOpenProviders}
        />

        {s.selectedDisabledL1Provider && (
          <div class="notice warning mr-disabled-providers-notice" role="status">
            <span>
              {t("mrFunnelL1ProviderDisabledNotice", {
                name: s.selectedDisabledL1Provider.name,
              })}
            </span>
            {onOpenProviders && (
              <button type="button" class="btn btn-sm" onClick={onOpenProviders}>
                {t("mrGlobalProvidersManageBtn")}
              </button>
            )}
          </div>
        )}

        {s.disabledProviders.length > 0 && (
          <div class="notice mr-disabled-providers-notice" id="mr-disabled-providers-notice">
            <span>
              {t("mrDisabledProvidersNotice", {
                names: s.disabledProviders.map((p) => p.name).join(", "),
              })}
            </span>
            {onOpenProviders && (
              <button type="button" class="btn btn-sm" onClick={onOpenProviders}>
                {t("mrGlobalProvidersManageBtn")}
              </button>
            )}
          </div>
        )}

        <EnginesAndCloudSection
          t={t}
          mode={s.mode}
          cloudNotice={s.cloudNotice}
          hasGlobalDisclaimer={s.hasGlobalDisclaimer}
          effectiveDisclaimerAcceptedAt={s.effectiveDisclaimerAcceptedAt}
          globalDisclaimerChecked={s.globalDisclaimerChecked}
          globalDisclaimerBusy={s.globalDisclaimerBusy}
          cloudAllowedHosts={s.cloudAllowedHosts}
          cloudWhitelistBusy={s.cloudWhitelistBusy}
          codeRabbit={s.codeRabbit}
          codeRabbitInstalled={s.codeRabbitInstalled}
          canToggleCodeRabbit={s.canToggleCodeRabbit}
          crBusy={s.crBusy}
          providers={s.enabledProviders}
          providerBusyIds={s.providerBusyIds}
          builtinEngines={s.builtinEngines}
          localCliEngines={s.localCliEngines}
          synthesizableEngines={s.synthesizableEngines}
          synthesizerEnabled={s.synthesizerEnabled}
          synthesizerEngineId={s.synthesizerEngineId}
          showLocalCliForm={s.showLocalCliForm}
          localCliForm={s.localCliForm}
          localCliFormError={s.localCliFormError}
          localCliPresets={configData?.localCliPresets}
          onModeChange={s.setMode}
          onDismissCloudNotice={() => s.setCloudNotice(null)}
          onGlobalDisclaimerCheckedChange={s.setGlobalDisclaimerChecked}
          onAcceptGlobalDisclaimer={() => void s.handleAcceptGlobalDisclaimer()}
          onCloudWhitelistAddHost={s.handleCloudWhitelistAddHost}
          onCloudWhitelistRemoveHost={s.handleCloudWhitelistRemoveHost}
          onCodeRabbitToggle={(next) => void s.handleCodeRabbitToggle(next)}
          onProviderToggleMr={(provider, next) => void s.handleProviderToggleMr(provider, next)}
          onToggleEngineEnabled={s.toggleEngineEnabled}
          onToggleEngineProxy={s.toggleEngineProxy}
          onOpenAddLocalCliForm={s.handleOpenAddLocalCliForm}
          onEditLocalCliEngine={s.handleEditLocalCliEngine}
          onDeleteLocalCliEngine={s.handleDeleteLocalCliEngine}
          onSelectLocalCliPreset={s.handleSelectLocalCliPreset}
          onChangeLocalCliForm={s.setLocalCliForm}
          onCancelLocalCliForm={() => {
            s.setShowLocalCliForm(false);
            s.setLocalCliFormError(null);
          }}
          onSubmitLocalCliForm={s.handleSubmitLocalCliForm}
          onSynthesizerEnabledChange={s.setSynthesizerEnabled}
          onSynthesizerEngineIdChange={s.setSynthesizerEngineId}
          onOpenPlugins={onOpenPlugins}
          onOpenProviders={onOpenProviders}
        />

        <HostsAndWorkspaceSection
          t={t}
          workspaceDirs={s.workspaceDirs}
          newWorkspaceDir={s.newWorkspaceDir}
          pickingDir={s.pickingDir}
          dirPickNotice={s.dirPickNotice}
          sessions={s.sessions}
          authInput={s.authInput}
          authPlatform={s.authPlatform}
          authTokenValue={s.authTokenValue}
          authBusy={s.authBusy}
          authNotice={s.authNotice}
          hasNativeBridge={s.hasNativeBridge}
          onNewWorkspaceDirChange={s.setNewWorkspaceDir}
          onAddWorkspaceDir={s.handleAddWorkspaceDir}
          onPickWorkspaceDir={() => void s.handlePickWorkspaceDir()}
          onRemoveWorkspaceDir={(dir) =>
            s.setWorkspaceDirs((prev) => prev.filter((d) => d !== dir))
          }
          onDismissAuthNotice={() => s.setAuthNotice(null)}
          onClearSession={(host) => void s.handleClearSession(host)}
          onAuthPlatformChange={s.setAuthPlatform}
          onAuthInputChange={s.setAuthInput}
          onAuthTokenValueChange={s.setAuthTokenValue}
          onOpenNativeLogin={() => void s.handleOpenNativeLogin()}
          onSaveManualToken={() => void s.handleSaveManualToken()}
        />

        <ShortcutsAndDisplaySection
          t={t}
          diffFontSize={s.diffFontSize}
          shortcuts={s.shortcuts}
          recordingAction={s.recordingAction}
          shortcutConflicts={s.shortcutConflicts}
          allShortcutsDefault={s.allShortcutsDefault}
          onDiffFontSizeChange={s.setDiffFontSize}
          onResetAllShortcuts={() => {
            s.setShortcuts({ ...DEFAULT_MR_SHORTCUTS });
            s.setRecordingAction(null);
          }}
          onToggleRecordAction={(action) =>
            s.setRecordingAction((curr) => (curr === action ? null : action))
          }
          onBlurRecordAction={(action) =>
            s.setRecordingAction((curr) => (curr === action ? null : curr))
          }
          onClearShortcutRow={(action) =>
            s.setShortcuts((prev) => ({ ...prev, [action]: "" }))
          }
          onResetShortcutRow={(action) => {
            s.setShortcuts((prev) => ({
              ...prev,
              [action]: DEFAULT_MR_SHORTCUTS[action],
            }));
            if (s.recordingAction === action) s.setRecordingAction(null);
          }}
        />
      </div>
    </div>
  );
}
