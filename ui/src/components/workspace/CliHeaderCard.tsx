/** @jsxImportSource preact */
import { formatFetchedAt } from "../../i18n";
import type { ModelCatalogState, TranslateFn, UiAdapterSummary, UiCliProfile, UiLang } from "../../types";

interface CliHeaderCardProps {
  adapter: UiAdapterSummary;
  profile: UiCliProfile;
  modelState: ModelCatalogState;
  visibleModelCount: number;
  hasConfiguredWorkMode: boolean;
  lang: UiLang;
  t: TranslateFn;
  onRefreshModels: (cliId: string) => void;
  onUpdateProfile: (updater: (prev: UiCliProfile) => UiCliProfile) => void;
}

export function CliHeaderCard({
  adapter,
  profile,
  modelState,
  visibleModelCount,
  hasConfiguredWorkMode,
  lang,
  t,
  onRefreshModels,
  onUpdateProfile,
}: CliHeaderCardProps) {
  const cliId = adapter.id;
  return (
    <div class="card">
      <div class="card-header" style={{ marginBottom: 0 }}>
        <div>
          <h2 class="card-title">
            <span>{adapter.display_name || cliId}</span>
            <span class="version-pill mono">{cliId}</span>
            {modelState.version && <span class="version-pill mono">CLI {modelState.version}</span>}
          </h2>
          <div class="card-subtitle">
            {modelState.fetchedAt
              ? t("cliLoadedModels", { count: visibleModelCount, time: formatFetchedAt(modelState.fetchedAt, lang) })
              : t("cliClickRefresh")}
          </div>
        </div>
        <div class="header-actions">
          <button type="button" class="btn" id="btn-refresh-models" disabled={modelState.loading} onClick={() => onRefreshModels(cliId)}>
            {modelState.loading ? t("refreshingModels") : t("refreshModels")}
          </button>
          <label class="toggle">
            <input
              type="checkbox"
              id="cli-enabled"
              checked={profile.enabled}
              onChange={(e) =>
                onUpdateProfile((prev) => ({
                  ...prev,
                  enabled: (e.currentTarget as HTMLInputElement).checked,
                }))
              }
            />
            <span class="toggle-track"><span class="toggle-thumb" /></span>
            <span>{profile.enabled ? t("enabled") : t("disabled")}</span>
          </label>
        </div>
      </div>
      <div
        style={{
          borderTop: "1px solid var(--border)",
          marginTop: "12px",
          paddingTop: "12px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px",
          flexWrap: "wrap",
        }}
      >
        <div style={{ minWidth: 0, flex: "1 1 260px" }}>
          <div class="card-title" style={{ fontSize: "13.5px" }}>
            <span>{t("autoTriggerTitle")}</span>
            <span class="badge mono">auto_trigger</span>
          </div>
          <div class="card-subtitle">{t("autoTriggerDesc")}</div>
          {!profile.enabled ? (
            <div class="field-hint" id="cli-auto-trigger-hint" style={{ marginTop: "4px" }}>
              {t("autoTriggerRequiresEnabledHint")}
            </div>
          ) : !hasConfiguredWorkMode ? (
            <div class="field-hint" id="cli-auto-trigger-hint" style={{ marginTop: "4px" }}>
              {t("autoTriggerRequiresPoolHint")}
            </div>
          ) : null}
        </div>
        <label
          class="toggle"
          style={!profile.enabled ? { opacity: 0.52, cursor: "not-allowed" } : undefined}
        >
          <input
            type="checkbox"
            id="cli-auto-trigger"
            aria-label={t("autoTriggerTitle")}
            checked={profile.auto_trigger}
            disabled={!profile.enabled}
            onChange={(e) =>
              onUpdateProfile((prev) => ({
                ...prev,
                auto_trigger: (e.currentTarget as HTMLInputElement).checked,
              }))
            }
          />
          <span class="toggle-track"><span class="toggle-thumb" /></span>
          <span>{profile.auto_trigger ? t("autoTriggerEnabled") : t("autoTriggerDisabled")}</span>
        </label>
      </div>
      {modelState.error && (
        <div class="notice error" style={{ marginTop: "12px" }}>{t("modelDiscoverFailed", { err: modelState.error })}</div>
      )}
    </div>
  );
}
