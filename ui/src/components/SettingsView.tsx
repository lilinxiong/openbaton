/** @jsxImportSource preact */
import type { TranslateFn, UiDraftConfig, UiLang, UiTheme } from "../types";
import { hasGlobalProxyUrl, ProxyFieldsForm } from "./ProxyFieldsForm";

function ThemeIcon({ mode }: { mode: UiTheme }) {
  if (mode === "light") {
    return (
      <svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
        <circle cx="8" cy="8" r="3" />
        <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1" />
      </svg>
    );
  }
  if (mode === "dark") {
    return (
      <svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8Z" />
      </svg>
    );
  }
  return (
    <svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2" y="2.5" width="12" height="8.5" rx="1.5" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </svg>
  );
}

export interface SettingsViewProps {
  lang: UiLang;
  theme: UiTheme;
  webInspector: boolean;
  t: TranslateFn;
  draftConfig: UiDraftConfig;
  onLangChange: (nextLang: UiLang) => void;
  onThemeChange: (nextTheme: UiTheme) => void;
  onWebInspectorChange: (enabled: boolean) => void;
  onDraftChange: (updater: (prev: UiDraftConfig) => UiDraftConfig) => void;
}

/** UI display preferences and global proxy configuration view. */
export function SettingsView({
  lang,
  theme,
  webInspector,
  t,
  draftConfig,
  onLangChange,
  onThemeChange,
  onWebInspectorChange,
  onDraftChange,
}: SettingsViewProps) {
  const proxy = draftConfig.proxy;
  const missingGlobalUrl = Boolean(proxy.enabled && !hasGlobalProxyUrl(proxy));
  const hasInspectorBridge =
    typeof window !== "undefined" && Boolean(window.webkit?.messageHandlers?.openbatonInspector);

  return (
    <div class="content-container">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">{t("settingsTitle")}</h2>
            <div class="card-subtitle">{t("settingsSubtitle")}</div>
          </div>
        </div>
        <div class="pref-rows">
          <div class="pref-row">
            <span class="pref-row-label">{t("themeLabel")}</span>
            <div class="theme-segmented" role="group" aria-label={t("themeLabel")}>
              {([["system", "themeSystem"], ["light", "themeLight"], ["dark", "themeDark"]] as const).map(([mode, labelKey]) => (
                <button
                  key={mode}
                  type="button"
                  class={`theme-seg-btn ${theme === mode ? "active" : ""}`}
                  data-ui-theme={mode}
                  onClick={() => onThemeChange(mode)}
                >
                  <ThemeIcon mode={mode} />
                  <span>{t(labelKey)}</span>
                </button>
              ))}
            </div>
          </div>
          <div class="pref-row">
            <label class="pref-row-label" for="ui-lang-select">{t("languageLabel")}</label>
            <div class="theme-segmented" role="group" aria-label={t("languageLabel")}>
              {([["zh-CN", "langZh"], ["en", "langEn"]] as const).map(([code, labelKey]) => (
                <button
                  key={code}
                  type="button"
                  class={`theme-seg-btn ${lang === code ? "active" : ""}`}
                  data-ui-lang={code}
                  onClick={() => onLangChange(code)}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>
          {hasInspectorBridge && (
            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <label class="pref-row-label" for="ui-web-inspector">{t("webInspectorLabel")}</label>
                <div class="field-hint" style={{ marginTop: "4px" }}>{t("webInspectorHint")}</div>
              </div>
              <label class="toggle">
                <input
                  type="checkbox"
                  id="ui-web-inspector"
                  checked={webInspector}
                  onChange={(e) => onWebInspectorChange((e.currentTarget as HTMLInputElement).checked)}
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{webInspector ? t("enabled") : t("disabled")}</span>
              </label>
            </div>
          )}
        </div>
        <div class="field-hint" style={{ marginTop: "8px" }}>{t("languageHint")}</div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">{t("globalProxyTitle")}</h2>
            <div class="card-subtitle">{t("globalProxySubtitle")}</div>
          </div>
          <label class="toggle">
            <input
              type="checkbox"
              id="global-proxy-enabled"
              checked={proxy.enabled}
              onChange={(e) =>
                onDraftChange((prev) => ({
                  ...prev,
                  proxy: { ...prev.proxy, enabled: (e.currentTarget as HTMLInputElement).checked },
                }))
              }
            />
            <span class="toggle-track"><span class="toggle-thumb" /></span>
            <span>{proxy.enabled ? t("enabled") : t("disabled")}</span>
          </label>
        </div>
        <div class="notice info" style={{ marginBottom: "14px" }}>
          <div><strong>{t("proxyScopeLabel")}</strong>{t("proxyScopeBody")}</div>
        </div>
        {missingGlobalUrl && (
          <div id="gp-required-error" class="notice error" style={{ marginBottom: "12px" }}>
            {t("globalProxyRequiredError")}
          </div>
        )}
        <ProxyFieldsForm
          idPrefix="gp"
          values={proxy}
          t={t}
          showSchemeHint
          onChange={(key, value) =>
            onDraftChange((prev) => ({ ...prev, proxy: { ...prev.proxy, [key]: value } }))
          }
        />
      </div>
    </div>
  );
}
