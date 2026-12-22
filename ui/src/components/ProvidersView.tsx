/** @jsxImportSource preact */
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { formatFetchedAt } from "../i18n";
import type { ApiProviderStatus, BannerType, TranslateFn, UiLang } from "../types";
import { normalizeProvidersCollection } from "./providers/draftHelpers";
import { ProviderEditorForm } from "./providers/ProviderEditorForm";
import { ProviderSidebarList } from "./providers/ProviderSidebarList";
import { useProvidersController } from "./providers/useProvidersController";

export { normalizeProvidersCollection };

export interface ProvidersViewProps {
  token: string;
  lang: UiLang;
  t: TranslateFn;
  onProvidersChanged?: (providers: ApiProviderStatus[]) => void;
  onBanner?: (type: BannerType, text: string) => void;
}

export function ProvidersView({
  token,
  lang,
  t,
  onProvidersChanged,
  onBanner,
}: ProvidersViewProps) {
  const ctrl = useProvidersController({ token, t, onProvidersChanged, onBanner });

  const workbench = useRef<HTMLDivElement>(null);
  const picker = useRef<HTMLDialogElement>(null);
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    if (!workbench.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setCompact(entry.contentRect.width <= 760));
    observer.observe(workbench.current);
    return () => observer.disconnect();
  }, []);

  const sidebar = (
    <ProviderSidebarList
      t={t}
      providers={ctrl.providers}
      loading={ctrl.loading}
      selectedId={ctrl.selectedId}
      draft={ctrl.draft}
      togglingIds={ctrl.togglingIds}
      toggleError={ctrl.toggleError}
      balanceByProviderId={ctrl.balanceByProviderId}
      onDismissToggleError={() => ctrl.setToggleError(null)}
      onSelectProvider={(provider) => {
        ctrl.selectExistingProvider(provider);
        picker.current?.close();
      }}
      onToggleEnabled={(provider, nextEnabled) => void ctrl.handleToggleProviderEnabled(provider, nextEnabled)}
      onQuickAddPreset={(preset) => {
        ctrl.handleQuickAddPreset(preset);
        picker.current?.close();
      }}
    />
  );

  return (
    <div class="management-page providers-view" id="providers-view">
      <div class="providers-page-top">
        <header class="management-heading">
          <h1>{t("providersTitle")}</h1>
          <p>{t("providersSubtitle")}</p>
        </header>

        <div
          class={`plugin-disclaimer-card${ctrl.hasAcceptedDisclaimer ? " is-accepted" : ""}`}
          id="provider-disclaimer-card"
        >
          {ctrl.hasAcceptedDisclaimer ? (
            <>
              <div class="plugin-disclaimer-compact-row">
                <span
                  class="plugin-disclaimer-compact-text"
                  id="provider-disclaimer-accepted-badge"
                >
                  {t("providerDisclaimerAcceptedCompact", {
                    time: formatFetchedAt(ctrl.disclaimerAcceptedAt, lang) || ctrl.disclaimerAcceptedAt,
                  })}
                </span>
                <button
                  type="button"
                  class="plugin-disclaimer-toggle-btn"
                  id="btn-provider-disclaimer-toggle"
                  aria-expanded={ctrl.disclaimerExpanded}
                  onClick={() => ctrl.setDisclaimerExpanded((v) => !v)}
                >
                  [
                  {ctrl.disclaimerExpanded
                    ? t("disclaimerHideDetailsBtn")
                    : t("disclaimerShowDetailsBtn")}{" "}
                  {ctrl.disclaimerExpanded ? "▴" : "▾"}]
                </button>
              </div>
              {ctrl.disclaimerExpanded && (
                <ul class="plugin-disclaimer-list">
                  <li>{t("providerDisclaimerP1")}</li>
                  <li>{t("providerDisclaimerP2")}</li>
                  <li>{t("providerDisclaimerP3")}</li>
                </ul>
              )}
            </>
          ) : (
            <>
              <div class="plugin-disclaimer-header">
                <span class="dot warn" aria-hidden="true" />
                <h4 class="plugin-section-title">{t("providerDisclaimerTitle")}</h4>
              </div>
              <ul class="plugin-disclaimer-list">
                <li>{t("providerDisclaimerP1")}</li>
                <li>{t("providerDisclaimerP2")}</li>
                <li>{t("providerDisclaimerP3")}</li>
              </ul>
              <div class="plugin-disclaimer-ack-row">
                <label class="plugin-confirm-checkbox-row" htmlFor="chk-provider-disclaimer">
                  <input
                    id="chk-provider-disclaimer"
                    type="checkbox"
                    checked={ctrl.disclaimerChecked}
                    disabled={ctrl.saving}
                    onChange={(e) =>
                      ctrl.setDisclaimerChecked((e.currentTarget as HTMLInputElement).checked)
                    }
                  />
                  <span>{t("providerDisclaimerCheckbox")}</span>
                </label>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  id="btn-provider-accept-disclaimer"
                  disabled={!ctrl.disclaimerChecked || ctrl.saving}
                  onClick={() => void ctrl.handleAcceptDisclaimer()}
                >
                  {t("providerDisclaimerAcceptBtn")}
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {ctrl.loadError && (
        <div class="notice error" role="alert">
          <span>{ctrl.loadError}</span>
          <button type="button" class="btn btn-sm" onClick={() => void ctrl.loadAll()}>
            {t("insightsRetry")}
          </button>
        </div>
      )}

      <div class="providers-workbench" ref={workbench}>
        {compact ? (
          <>
            <button type="button" class="btn provider-picker-trigger" aria-haspopup="dialog"
              onClick={() => picker.current?.showModal()}>
              {t("providersChoose")} ({ctrl.providers.length}) ▾
            </button>
            <dialog class="provider-picker" ref={picker} aria-label={t("providersChoose")}
              onClick={(event) => {
                if (event.target === event.currentTarget) picker.current?.close();
              }}>
              <div class="provider-picker-bar">
                <strong>{t("providersChoose")}</strong>
                <button class="btn btn-sm" type="button" onClick={() => picker.current?.close()}>
                  {t("dismiss")}
                </button>
              </div>
              {sidebar}
            </dialog>
          </>
        ) : sidebar}

        <ProviderEditorForm
          key={ctrl.selectedId ?? "new"}
          compact={compact}
          lang={lang}
          t={t}
          providers={ctrl.providers}
          presets={ctrl.presets}
          draft={ctrl.draft}
          setDraft={ctrl.setDraft}
          poolSearch={ctrl.poolSearch}
          setPoolSearch={ctrl.setPoolSearch}
          manualModelInput={ctrl.manualModelInput}
          setManualModelInput={ctrl.setManualModelInput}
          filteredPoolModels={ctrl.filteredPoolModels}
          saving={ctrl.saving}
          testing={ctrl.testing}
          fetchingModels={ctrl.fetchingModels}
          deleting={ctrl.deleting}
          confirmDelete={ctrl.confirmDelete}
          setConfirmDelete={ctrl.setConfirmDelete}
          togglingIds={ctrl.togglingIds}
          statusNotice={ctrl.statusNotice}
          onDismissStatusNotice={() => ctrl.setStatusNotice(null)}
          balanceByProviderId={ctrl.balanceByProviderId}
          balanceLoadingId={ctrl.balanceLoadingId}
          onToggleEnabled={(provider, nextEnabled) => void ctrl.handleToggleProviderEnabled(provider, nextEnabled)}
          onSave={() => void ctrl.handleSave()}
          onTestConnection={(model) => void ctrl.handleTestConnection(model)}
          onFetchModels={() => void ctrl.handleFetchModels()}
          onDelete={() => void ctrl.handleDelete()}
          onRefreshBalance={() => void ctrl.handleRefreshBalance()}
          onAddManualModel={ctrl.handleAddManualModel}
          onRemovePoolModel={ctrl.handleRemovePoolModel}
          onToggleModeModel={ctrl.toggleModeModel}
          onMoveModeModel={ctrl.moveModeModel}
        />
      </div>
    </div>
  );
}
