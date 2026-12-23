/** @jsxImportSource preact */
import type {
  ApiProviderStatus,
  SseStatus,
  TranslateFn,
  UiAdapterSummary,
  UiDraftConfig,
  UpdateCheckResponse,
} from "../../types";
import { normalizeCliProfile } from "../WorkspaceView";
import {
  AboutNavIcon,
  InsightsNavIcon,
  TraceNavIcon,
  MrNavIcon,
  PluginsNavIcon,
  ProvidersNavIcon,
  renderAdapterIcon,
  SettingsNavIcon,
} from "./AdapterIcons";

interface AppSidebarProps {
  t: TranslateFn;
  version: string;
  homeDir: string;
  activeTab: string;
  sseStatus: SseStatus;
  adapters: UiAdapterSummary[];
  draftConfig: UiDraftConfig | null;
  providersList: ApiProviderStatus[];
  hasUpdateAvailable: boolean;
  restartPending: boolean;
  updateInfo: UpdateCheckResponse | null;
  codeRabbitActive: boolean;
  pluginJobRunning: boolean;
  onSelectTab: (tab: string) => void;
}

export function AppSidebar({
  t,
  version,
  homeDir,
  activeTab,
  sseStatus,
  adapters,
  draftConfig,
  providersList,
  hasUpdateAvailable,
  restartPending,
  updateInfo,
  codeRabbitActive,
  pluginJobRunning,
  onSelectTab,
}: AppSidebarProps) {
  const sseDot = sseStatus === "open" ? "on" : sseStatus === "error" ? "err" : sseStatus === "closed" ? "" : "warn";
  const sseLabel = t(
    sseStatus === "open" ? "sseOpen" : sseStatus === "error" ? "sseError" : sseStatus === "closed" ? "sseClosed" : "sseConnecting",
  );

  return (
    <>
      <div class="sidebar-brand">
        <div class="brand-row">
          <div class="brand-title">
            <img class="brand-logo" src="/favicon.png" alt="OpenBaton" />
            OpenBaton
          </div>
          <button
            type="button"
            class={`version-pill mono ${hasUpdateAvailable || restartPending ? "has-update" : ""}`}
            title={
              hasUpdateAvailable
                ? t("updateVersionPillTitle", {
                    version: updateInfo?.targetVersion || updateInfo?.latestVersion || "",
                  })
                : undefined
            }
            onClick={() => onSelectTab("__about__")}
          >
            v{version}
            {(hasUpdateAvailable || restartPending) && (
              <span class={`dot ${restartPending ? "on" : "warn"} version-pill-dot`} />
            )}
          </button>
        </div>
        <div class="brand-meta">
          <span class="sse-status" id="sse-status">
            <span class={`dot ${sseDot}`} />
            {sseLabel}
          </span>
        </div>
      </div>

      <div class="sidebar-scroll">
        <div class="nav-section-label">{t("navOverviewSection")}</div>
        <button
          type="button"
          class={`nav-item ${activeTab === "__insights__" ? "active" : ""}`}
          data-nav="__insights__"
          onClick={() => onSelectTab("__insights__")}
        >
          <span class="nav-item-main">
            <InsightsNavIcon />
            <span class="nav-item-label">{t("navInsights")}</span>
          </span>
        </button>
        <button
          type="button"
          class={`nav-item ${activeTab === "__mr__" ? "active" : ""}`}
          data-nav="__mr__"
          onClick={() => onSelectTab("__mr__")}
        >
          <span class="nav-item-main">
            <MrNavIcon />
            <span class="nav-item-label">{t("navCodeReview")}</span>
          </span>
        </button>

        <button
          type="button"
          class={`nav-item ${activeTab === "__traces__" ? "active" : ""}`}
          data-nav="__traces__"
          onClick={() => onSelectTab("__traces__")}
        >
          <span class="nav-item-main">
            <TraceNavIcon />
            <span class="nav-item-label">{t("navTraces")}</span>
          </span>
        </button>

        <div class="nav-section-label" style={{ marginTop: "12px" }}>{t("navCliSection")}</div>
        {adapters.length > 0 ? (
          adapters.map((adapter) => {
            const profile = draftConfig?.cli[adapter.id] || normalizeCliProfile({});
            const isActive = activeTab === adapter.id;
            const proxyMode = profile.proxy?.mode || "inherit";
            const label = adapter.display_name || adapter.id;
            return (
              <button
                key={adapter.id}
                type="button"
                class={`nav-item ${isActive ? "active" : ""}`}
                data-nav={adapter.id}
                onClick={() => onSelectTab(adapter.id)}
              >
                <span class="nav-item-main">
                  {renderAdapterIcon(adapter.id)}
                  <span class="nav-item-label">{label}</span>
                </span>
                <span class="nav-badges">
                  {proxyMode === "custom" && <span class="badge custom">{t("badgeCustomProxy")}</span>}
                  {proxyMode === "direct" && <span class="badge direct">{t("badgeDirect")}</span>}
                  <span
                    class={`dot ${profile.enabled ? "on" : ""}`}
                    title={profile.enabled ? t("enabled") : t("disabled")}
                  />
                </span>
              </button>
            );
          })
        ) : (
          <div class="field-hint" style={{ padding: "6px 8px" }}>{t("navNoCli")}</div>
        )}

        <div class="nav-section-label" style={{ marginTop: "12px" }}>{t("navSystemSection")}</div>
        <button
          type="button"
          class={`nav-item ${activeTab === "__providers__" ? "active" : ""}`}
          data-nav="__providers__"
          onClick={() => onSelectTab("__providers__")}
        >
          <span class="nav-item-main">
            <ProvidersNavIcon />
            <span class="nav-item-label">{t("navProviders")}</span>
          </span>
          <span class="nav-badges">
            {providersList.length > 0 && (
              <span class="badge mono">{providersList.length}</span>
            )}
          </span>
        </button>
        <button
          type="button"
          class={`nav-item ${activeTab === "__plugins__" ? "active" : ""}`}
          data-nav="__plugins__"
          onClick={() => onSelectTab("__plugins__")}
        >
          <span class="nav-item-main">
            <PluginsNavIcon />
            <span class="nav-item-label">{t("navPlugins")}</span>
          </span>
          <span class="nav-badges">
            {codeRabbitActive && (
              <span class="dot on" title={t("enabled")} />
            )}
            {pluginJobRunning && (
              <span class="badge custom">{t("pluginJobRunningBadge")}</span>
            )}
          </span>
        </button>
        <button
          type="button"
          class={`nav-item ${activeTab === "__settings__" ? "active" : ""}`}
          data-nav="__settings__"
          onClick={() => onSelectTab("__settings__")}
        >
          <span class="nav-item-main">
            <SettingsNavIcon />
            <span class="nav-item-label">{t("navSettings")}</span>
          </span>
          <span class="nav-badges">
            {draftConfig?.proxy?.enabled && <span class="badge enabled">Proxy</span>}
          </span>
        </button>
        <button
          type="button"
          class={`nav-item ${activeTab === "__about__" ? "active" : ""}`}
          data-nav="__about__"
          onClick={() => onSelectTab("__about__")}
        >
          <span class="nav-item-main">
            <AboutNavIcon />
            <span class="nav-item-label">{t("navAbout")}</span>
          </span>
          <span class="nav-badges">
            {restartPending ? (
              <span class="badge enabled">{t("updateRestartBadge")}</span>
            ) : hasUpdateAvailable ? (
              <span class="badge warn">{t("updateAvailableBadge")}</span>
            ) : null}
          </span>
        </button>
      </div>

      <div class="sidebar-footer-info mono" title={homeDir}>
        {homeDir || "~/.baton"}
      </div>
    </>
  );
}
