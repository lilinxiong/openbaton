import { useEffect, useState } from "preact/hooks";
import { fetchAbout, openConfigDir } from "../api";
import { formatFetchedAt } from "../i18n";
import type {
  AboutInfo,
  BannerType,
  InstallMethod,
  TranslateFn,
  UiLang,
  UiUpdateJob,
  UpdateCheckResponse,
  UpdateStage,
} from "../types";

export interface AboutViewProps {
  token: string;
  lang: UiLang;
  version: string;
  t: TranslateFn;
  onBanner?: (type: BannerType, text: string) => void;
  updateInfo: UpdateCheckResponse | null;
  updateChecking: boolean;
  updateCheckError: string | null;
  updateStarting: boolean;
  updateJob: UiUpdateJob | null;
  restarting: boolean;
  restartError: string | null;
  onCheckUpdate: (force?: boolean) => void | Promise<void>;
  onApplyUpdate: () => void | Promise<void>;
  onRestartToApply: () => void | Promise<void>;
}

function platformLabel(platform: string, arch: string): string {
  const os = platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform === "linux" ? "Linux" : platform;
  return `${os} ${arch}`;
}

function installMethodLabel(method: InstallMethod, t: TranslateFn): string {
  switch (method) {
    case "npm-global":
      return t("updateMethodNpm");
    case "bun-global":
      return t("updateMethodBun");
    case "pnpm-global":
      return t("updateMethodPnpm");
    case "local-checkout":
      return t("updateMethodLocalCheckout");
    default:
      return t("updateMethodUnknown");
  }
}

function stageLabel(stage: UpdateStage, t: TranslateFn): string {
  switch (stage) {
    case "checking":
      return t("updateStageChecking");
    case "installing":
      return t("updateStageInstalling");
    case "syncing":
      return t("updateStageSyncing");
    case "refreshing_app":
      return t("updateStageRefreshingApp");
    case "completed":
      return t("updateStageCompleted");
    case "failed":
      return t("updateStageFailed");
  }
}

function manualUpdateCommand(info: UpdateCheckResponse | null): string {
  if (info?.installMethod === "local-checkout") {
    return info.localCheckoutHint || "python3 scripts/update_local_baton.py";
  }
  if (info?.installMethod === "bun-global") {
    return "bun add -g @zhouliuya/openbaton@latest && baton update --sync-only";
  }
  if (info?.installMethod === "pnpm-global") {
    return "pnpm add -g @zhouliuya/openbaton@latest && baton update --sync-only";
  }
  return "npm i -g @zhouliuya/openbaton@latest && baton update --sync-only";
}

export function AboutView({
  token,
  lang,
  version,
  t,
  onBanner,
  updateInfo,
  updateChecking,
  updateCheckError,
  updateStarting,
  updateJob,
  restarting,
  restartError,
  onCheckUpdate,
  onApplyUpdate,
  onRestartToApply,
}: AboutViewProps) {
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [logsExpanded, setLogsExpanded] = useState(false);

  useEffect(() => {
    let active = true;
    fetchAbout(token)
      .then((data) => {
        if (active) setInfo(data);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      active = false;
    };
  }, [token]);

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      onBanner?.("error", value);
    }
  };

  const handleOpenConfigDir = async () => {
    try {
      await openConfigDir(token);
    } catch (err) {
      onBanner?.("error", err instanceof Error ? err.message : String(err));
    }
  };

  const docsUrl = info ? (lang === "zh-CN" ? info.docsUrlZh : info.docsUrlEn) : "https://github.com/lilinxiong/openbaton";
  const releasesUrl = updateInfo?.releasesUrl || "https://github.com/lilinxiong/openbaton/releases";
  const currentVersion = updateInfo?.currentVersion || info?.version || version;
  const targetVersion = updateInfo?.targetVersion || updateInfo?.latestVersion || "";
  const isLocalCheckout =
    updateInfo?.installMethod === "local-checkout" ||
    updateJob?.result?.status === "local_checkout";
  const isUnknownInstall =
    updateInfo?.installMethod === "unknown" || updateJob?.result?.status === "unsupported";
  const isUpdating = updateStarting || updateJob?.status === "running";
  const restartPending =
    updateJob?.status === "completed" && updateJob.result?.status === "updated";
  const updateFailed = updateJob?.status === "failed";
  const updateCmd = manualUpdateCommand(updateInfo);
  const uninstallCmd = "baton uninstall";

  return (
    <div class="content-container about-view">
      <div class="card about-hero-card">
        <div class="about-hero">
          <img class="about-hero-logo" src="/favicon.png" alt="OpenBaton" />
          <div class="about-hero-meta">
            <div class="about-hero-title-row">
              <h2 class="card-title" style={{ margin: 0 }}>OpenBaton</h2>
              <span class="version-pill mono">v{info?.version || version}</span>
              <span class="badge">{info?.license || "MIT"}</span>
            </div>
            <div class="card-subtitle" style={{ marginTop: "4px" }}>{t("aboutTagline")}</div>
            <div class="about-hero-pkg mono">{info?.packageName || "@zhouliuya/openbaton"}</div>
          </div>
        </div>
      </div>

      {error && <div class="notice error" style={{ marginBottom: "16px" }}>{error}</div>}

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">{t("aboutEnvTitle")}</h3>
          <div class="card-subtitle">{t("aboutEnvSubtitle")}</div>
        </div>
        {!info ? (
          <div class="field-hint">{t("aboutLoading")}</div>
        ) : (
          <div class="about-rows">
            <div class="about-row">
              <span class="about-row-label">{t("aboutConfigDir")}</span>
              <div class="about-row-value">
                <span class="mono about-path" title={info.configFile}>{info.configDir}</span>
                <button type="button" class="btn btn-sm" onClick={() => void handleCopy("configDir", info.configDir)}>
                  {copiedKey === "configDir" ? t("aboutCopied") : t("aboutCopy")}
                </button>
                <button type="button" class="btn btn-sm" onClick={() => void handleOpenConfigDir()}>
                  {t("aboutOpen")}
                </button>
              </div>
            </div>

            <div class="about-row">
              <span class="about-row-label">{t("aboutDataLogs")}</span>
              <div class="about-row-value">
                <span class="mono about-path" title={`${info.dispatchesFile}\n${info.resultsFile}`}>{info.dispatchesFile}</span>
                <button type="button" class="btn btn-sm" onClick={() => void handleCopy("logs", info.dispatchesFile)}>
                  {copiedKey === "logs" ? t("aboutCopied") : t("aboutCopy")}
                </button>
              </div>
            </div>

            <div class="about-row">
              <span class="about-row-label">{t("aboutServerOrigin")}</span>
              <div class="about-row-value">
                <span class="mono about-path">{info.serverOrigin}</span>
                <button type="button" class="btn btn-sm" onClick={() => void handleCopy("origin", info.serverOrigin)}>
                  {copiedKey === "origin" ? t("aboutCopied") : t("aboutCopy")}
                </button>
              </div>
            </div>

            <div class="about-row">
              <span class="about-row-label">{t("aboutCliStatus")}</span>
              <div class="about-row-value">
                <span class={`dot ${info.cliPath ? "on" : "warn"}`} />
                <span class="mono about-path">{info.cliPath || t("aboutCliNotFound")}</span>
                {info.cliPath && (
                  <button type="button" class="btn btn-sm" onClick={() => void handleCopy("cli", info.cliPath!)}>
                    {copiedKey === "cli" ? t("aboutCopied") : t("aboutCopy")}
                  </button>
                )}
              </div>
            </div>

            <div class="about-row">
              <span class="about-row-label">{t("aboutRuntime")}</span>
              <div class="about-row-value">
                <span class="mono about-path">{platformLabel(info.platform, info.arch)} · {info.runtime}</span>
              </div>
            </div>

            <div class="about-row">
              <span class="about-row-label">{t("aboutAdapters")}</span>
              <div class="about-row-value about-adapters">
                {info.adapters.map((adapter) => (
                  <span key={adapter.id} class={`badge ${adapter.command ? "enabled" : ""}`} title={adapter.command || t("aboutAdapterMissing")}>
                    {adapter.id}
                  </span>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <div class="card">
        <div class="card-header">
          <h3 class="card-title">{t("aboutLinksTitle")}</h3>
          <div class="card-subtitle">{t("aboutLinksSubtitle")}</div>
        </div>
        <div class="about-rows">
          <div class="about-row">
            <span class="about-row-label">{t("aboutRepo")}</span>
            <div class="about-row-value">
              <span class="mono about-path">github.com/lilinxiong/openbaton</span>
              <a class="btn btn-sm" href={info?.homepage || "https://github.com/lilinxiong/openbaton"} target="_blank" rel="noopener noreferrer">
                {t("aboutOpen")}
              </a>
            </div>
          </div>
          <div class="about-row">
            <span class="about-row-label">{t("aboutDocs")}</span>
            <div class="about-row-value">
              <a class="btn btn-sm" href={docsUrl} target="_blank" rel="noopener noreferrer">
                {t("aboutOpen")}
              </a>
            </div>
          </div>
          <div class="about-row">
            <span class="about-row-label">{t("aboutIssues")}</span>
            <div class="about-row-value">
              <a class="btn btn-sm" href={info?.issuesUrl || "https://github.com/lilinxiong/openbaton/issues"} target="_blank" rel="noopener noreferrer">
                {t("aboutOpen")}
              </a>
            </div>
          </div>
          <div class="about-row">
            <span class="about-row-label">{t("aboutLicense")}</span>
            <div class="about-row-value">
              <span class="mono about-path">MIT License</span>
              <a class="btn btn-sm" href={info?.licenseUrl || "https://github.com/lilinxiong/openbaton/blob/main/LICENSE"} target="_blank" rel="noopener noreferrer">
                {t("aboutOpen")}
              </a>
            </div>
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header update-card-header">
          <div>
            <h3 class="card-title">{t("updateCardTitle")}</h3>
            <div class="card-subtitle">{t("updateCardSubtitle")}</div>
          </div>
          <div class="update-header-actions">
            <a class="btn btn-sm" href={releasesUrl} target="_blank" rel="noopener noreferrer">
              {t("updateReleasesLink")}
            </a>
            <button
              type="button"
              id="btn-check-update"
              class="btn btn-sm"
              disabled={updateChecking || isUpdating || restarting}
              onClick={() => void onCheckUpdate(true)}
            >
              {updateChecking ? t("updateCheckingBtn") : t("updateCheckBtn")}
            </button>
          </div>
        </div>

        <div class="about-rows">
          <div class="about-row">
            <span class="about-row-label">{t("updateCurrentVersion")}</span>
            <div class="about-row-value">
              <span class="version-pill mono">v{currentVersion}</span>
              {restartPending ? (
                <span class="badge enabled">{t("updateStageCompleted")}</span>
              ) : updateInfo && !updateInfo.updateAvailable ? (
                <span class="badge enabled">{t("updateUpToDateBadge")}</span>
              ) : updateInfo?.updateAvailable ? (
                <span class="badge warn">{t("updateAvailableBadge")}</span>
              ) : null}
            </div>
          </div>

          {updateInfo && (
            <>
              <div class="about-row">
                <span class="about-row-label">{t("updateLatestVersion")}</span>
                <div class="about-row-value">
                  <span class="mono about-path">
                    {updateInfo.latestVersion ? `v${updateInfo.latestVersion}` : "-"}
                  </span>
                  {updateInfo.checkedAt && (
                    <span class="field-hint">
                      {t("updateLastChecked", { time: formatFetchedAt(updateInfo.checkedAt, lang) })}
                    </span>
                  )}
                  {updateInfo.fromCache && (
                    <span class="badge">{t("updateCachedTag")}</span>
                  )}
                </div>
              </div>

              <div class="about-row">
                <span class="about-row-label">{t("updateInstallMethod")}</span>
                <div class="about-row-value">
                  <span class="badge">{installMethodLabel(updateInfo.installMethod, t)}</span>
                </div>
              </div>

              {updateInfo.registryUrl && (
                <div class="about-row">
                  <span class="about-row-label">{t("updateRegistry")}</span>
                  <div class="about-row-value">
                    <span class="mono about-path" title={updateInfo.registryUrl}>
                      {updateInfo.registryUrl}
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        {updateCheckError && (
          <div class="notice error update-status-box">
            <span>{t("updateCheckFailed", { err: updateCheckError })}</span>
          </div>
        )}

        {isLocalCheckout ? (
          <div class="notice info update-status-box">
            <span>{t("updateLocalCheckoutNotice")}</span>
          </div>
        ) : isUnknownInstall ? (
          <div class="notice warning update-status-box">
            <span>{t("updateUnknownNotice")}</span>
          </div>
        ) : restartPending ? (
          <div class="update-status-panel">
            <div class="notice success">
              <span>{t("updateRestartHint")}</span>
              <button
                type="button"
                id="btn-restart-to-apply"
                class="btn btn-sm btn-primary"
                disabled={restarting}
                onClick={() => void onRestartToApply()}
              >
                {restarting ? t("updateRestartingBtn") : t("updateRestartBtn")}
              </button>
            </div>
            {restartError && (
              <div class="notice error">
                <span>{t("updateRestartFailed", { err: restartError })}</span>
              </div>
            )}
          </div>
        ) : isUpdating ? (
          <div class="update-progress-box">
            <div class="update-progress-header">
              <span class="badge custom">{stageLabel(updateJob?.stage || "checking", t)}</span>
              <span class="update-progress-msg">{updateJob?.message || t("updateUpdatingBtn")}</span>
            </div>
          </div>
        ) : updateFailed ? (
          <div class="update-status-panel">
            <div class="notice error">
              <div>
                <div>{t("updateApplyFailed", { err: updateJob?.error || updateJob?.message || "" })}</div>
                {updateJob?.result?.hint && (
                  <div class="field-hint" style={{ marginTop: "4px" }}>{updateJob.result.hint}</div>
                )}
              </div>
              {updateInfo?.canSelfUpdate && (
                <button
                  type="button"
                  id="btn-retry-update"
                  class="btn btn-sm"
                  disabled={updateStarting}
                  onClick={() => void onApplyUpdate()}
                >
                  {t("updateRetryBtn")}
                </button>
              )}
            </div>
          </div>
        ) : updateInfo?.updateAvailable && updateInfo.canSelfUpdate ? (
          <div class="notice info update-status-box">
            <span>
              {t("updateAvailableNotice", {
                current: currentVersion,
                target: targetVersion,
              })}
            </span>
            <button
              type="button"
              id="btn-apply-update"
              class="btn btn-sm btn-primary"
              disabled={updateStarting}
              onClick={() => void onApplyUpdate()}
            >
              {t("updateApplyBtn", { version: targetVersion })}
            </button>
          </div>
        ) : null}

        {updateJob && updateJob.logs.length > 0 && (
          <div class="update-logs-section">
            <button
              type="button"
              id="btn-toggle-update-logs"
              class="btn btn-sm"
              onClick={() => setLogsExpanded((prev) => !prev)}
            >
              {logsExpanded
                ? t("updateLogsHide", { count: updateJob.logs.length })
                : t("updateLogsShow", { count: updateJob.logs.length })}
            </button>
            {logsExpanded && (
              <pre class="update-logs mono">{updateJob.logs.join("\n")}</pre>
            )}
          </div>
        )}

        <div class="about-rows" style={{ marginTop: "12px" }}>
          <div class="about-row">
            <span class="about-row-label">
              {isLocalCheckout ? t("updateLocalCheckoutCmd") : t("aboutUpdateCmd")}
            </span>
            <div class="about-row-value">
              <code class="mono about-cmd">{updateCmd}</code>
              <button type="button" class="btn btn-sm" onClick={() => void handleCopy("update", updateCmd)}>
                {copiedKey === "update" ? t("aboutCopied") : t("aboutCopy")}
              </button>
            </div>
          </div>
          <div class="about-row">
            <span class="about-row-label">{t("aboutUninstallCmd")}</span>
            <div class="about-row-value">
              <code class="mono about-cmd">{uninstallCmd}</code>
              <button type="button" class="btn btn-sm" onClick={() => void handleCopy("uninstall", uninstallCmd)}>
                {copiedKey === "uninstall" ? t("aboutCopied") : t("aboutCopy")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
