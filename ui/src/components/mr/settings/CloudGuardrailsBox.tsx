/** @jsxImportSource preact */
import { formatFetchedAt } from "../../../i18n";
import type { TranslateFn, UpdateCodeRabbitAddHostRequest } from "../../../types";
import { HostWhitelistSection } from "../HostWhitelistSection";

export interface CloudGuardrailsBoxProps {
  t: TranslateFn;
  cloudNotice: { type: "success" | "error"; text: string } | null;
  hasGlobalDisclaimer: boolean;
  effectiveDisclaimerAcceptedAt: string;
  globalDisclaimerChecked: boolean;
  globalDisclaimerBusy: boolean;
  cloudAllowedHosts: string[];
  cloudWhitelistBusy: boolean;
  onDismissCloudNotice: () => void;
  onGlobalDisclaimerCheckedChange: (next: boolean) => void;
  onAcceptGlobalDisclaimer: () => void;
  onCloudWhitelistAddHost: (payload: UpdateCodeRabbitAddHostRequest) => Promise<void>;
  onCloudWhitelistRemoveHost: (host: string) => Promise<void>;
}

export function CloudGuardrailsBox({
  t,
  cloudNotice,
  hasGlobalDisclaimer,
  effectiveDisclaimerAcceptedAt,
  globalDisclaimerChecked,
  globalDisclaimerBusy,
  cloudAllowedHosts,
  cloudWhitelistBusy,
  onDismissCloudNotice,
  onGlobalDisclaimerCheckedChange,
  onAcceptGlobalDisclaimer,
  onCloudWhitelistAddHost,
  onCloudWhitelistRemoveHost,
}: CloudGuardrailsBoxProps) {
  return (
    <>
      {cloudNotice && (
        <div class={`notice ${cloudNotice.type}`} style={{ marginBottom: "12px" }}>
          <span>{cloudNotice.text}</span>
          <button type="button" class="btn btn-sm" onClick={onDismissCloudNotice}>
            {t("dismiss")}
          </button>
        </div>
      )}

      <div class="mr-engine-group-title">{t("mrL2CloudSectionTitle")}</div>
      <div class="field-hint" style={{ marginBottom: "10px" }}>
        {t("mrL2CloudSectionHint")}
      </div>

      <div
        class={`plugin-disclaimer-card${hasGlobalDisclaimer ? " is-accepted" : ""}`}
        id="mr-global-disclaimer-card"
        style={{ marginBottom: "12px" }}
      >
        {hasGlobalDisclaimer ? (
          <div class="plugin-disclaimer-compact-row">
            <span class="plugin-disclaimer-compact-text" id="mr-global-disclaimer-accepted-badge">
              {t("mrUnifiedDisclaimerAccepted", {
                time:
                  formatFetchedAt(effectiveDisclaimerAcceptedAt, "zh-CN") ||
                  effectiveDisclaimerAcceptedAt,
              })}
            </span>
          </div>
        ) : (
          <>
            <div class="plugin-disclaimer-header">
              <span class="dot warn" aria-hidden="true" />
              <h4 class="plugin-section-title">{t("mrUnifiedDisclaimerLabel")}</h4>
            </div>
            <div class="field-hint">{t("mrUnifiedDisclaimerRequired")}</div>
            <div class="plugin-disclaimer-ack-row">
              <label class="plugin-confirm-checkbox-row" htmlFor="chk-mr-global-disclaimer">
                <input
                  id="chk-mr-global-disclaimer"
                  type="checkbox"
                  checked={globalDisclaimerChecked}
                  disabled={globalDisclaimerBusy}
                  onChange={(e) =>
                    onGlobalDisclaimerCheckedChange(
                      (e.currentTarget as HTMLInputElement).checked,
                    )
                  }
                />
                <span>{t("mrProviderDisclaimerQuickAccept")}</span>
              </label>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                id="btn-mr-accept-global-disclaimer"
                disabled={!globalDisclaimerChecked || globalDisclaimerBusy}
                onClick={onAcceptGlobalDisclaimer}
              >
                {t("mrUnifiedDisclaimerAcceptBtn")}
              </button>
            </div>
          </>
        )}
      </div>

      <HostWhitelistSection
        idPrefix="mr-cloud"
        serviceName={t("mrUnifiedDisclaimerLabel")}
        title={t("mrUnifiedWhitelistTitle")}
        allowedHosts={cloudAllowedHosts}
        disclaimerPoints={[
          t("providerDisclaimerP1"),
          t("providerDisclaimerP2"),
          t("providerDisclaimerP3"),
          t("pluginDisclaimerP4"),
        ]}
        saving={cloudWhitelistBusy}
        t={t}
        onAddHost={onCloudWhitelistAddHost}
        onRemoveHost={onCloudWhitelistRemoveHost}
      />
    </>
  );
}
