/** @jsxImportSource preact */
import type { ModelCatalogState, TranslateFn, UiCliProfile, UiGlobalProxy } from "../../types";
import { ProxyFieldsForm } from "../ProxyFieldsForm";

interface CliProxyCardProps {
  cliId: string;
  profile: UiCliProfile;
  globalProxy: UiGlobalProxy;
  modelState: ModelCatalogState;
  t: TranslateFn;
  onRefreshModels: (cliId: string) => void;
  onUpdateProfile: (updater: (prev: UiCliProfile) => UiCliProfile) => void;
}

function renderGlobalProxySummary(gp: UiGlobalProxy, t: TranslateFn): string {
  if (!gp.enabled) return t("globalProxyDisabledSummary");
  const parts: string[] = [];
  if (gp.http_proxy) parts.push(`HTTP=${gp.http_proxy}`);
  if (gp.https_proxy) parts.push(`HTTPS=${gp.https_proxy}`);
  if (gp.all_proxy) parts.push(`ALL=${gp.all_proxy}`);
  if (gp.no_proxy) parts.push(`NO_PROXY=${gp.no_proxy}`);
  return parts.length ? t("globalProxyInheritSummary", { parts: parts.join(" · ") }) : t("globalProxyEmptySummary");
}

export function CliProxyCard({
  cliId,
  profile,
  globalProxy,
  modelState,
  t,
  onRefreshModels,
  onUpdateProfile,
}: CliProxyCardProps) {
  const cliProxy = profile.proxy;
  return (
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">{t("cliProxyTitle")}</h3>
          <div class="card-subtitle">{t("cliProxySubtitle")}</div>
        </div>
        <button type="button" id="btn-test-proxy-refresh" class="btn btn-sm" disabled={modelState.loading} onClick={() => onRefreshModels(cliId)}>
          {modelState.loading ? t("testProxyRefreshing") : t("testProxyRefresh")}
        </button>
      </div>
      <div style={{ marginBottom: "12px" }}>
        <div class="segmented" role="radiogroup" aria-label={t("cliProxyTitle")}>
          {([["inherit", "proxyModeInherit"], ["custom", "proxyModeCustom"], ["direct", "proxyModeDirect"]] as const).map(([mode, labelKey]) => (
            <button
              key={mode}
              type="button"
              class={cliProxy.mode === mode ? "active" : ""}
              onClick={() => onUpdateProfile((prev) => ({ ...prev, proxy: { ...prev.proxy, mode } }))}
            >
              {t(labelKey)}
            </button>
          ))}
        </div>
      </div>
      {cliProxy.mode === "inherit" ? (
        <div class="notice">{renderGlobalProxySummary(globalProxy, t)}</div>
      ) : cliProxy.mode === "direct" ? (
        <div class="notice warning">{t("proxyDirectNotice")}</div>
      ) : (
        <ProxyFieldsForm
          idPrefix="cp"
          values={cliProxy}
          t={t}
          onChange={(key, value) =>
            onUpdateProfile((prev) => ({ ...prev, proxy: { ...prev.proxy, [key]: value } }))
          }
        />
      )}
    </div>
  );
}
