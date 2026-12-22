/** @jsxImportSource preact */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  fetchCodeRabbitUsage,
  fetchPlugins,
  runCodeRabbitPluginAction,
  updateCodeRabbitPluginConfig,
} from "../api";
import { formatFetchedAt } from "../i18n";
import type {
  BannerType,
  CodeRabbitInstallSource,
  CodeRabbitPluginStatus,
  CodeRabbitUsageResponse,
  PluginJobAction,
  PluginJobSseEvent,
  PluginJobState,
  TranslateFn,
  UiLang,
} from "../types";
import { CodeRabbitQuotaSection } from "./plugins/CodeRabbitQuotaSection";

export interface PluginsViewProps {
  token: string;
  lang: UiLang;
  t: TranslateFn;
  initialStatus?: CodeRabbitPluginStatus | null;
  pluginJobEvent?: PluginJobSseEvent | null;
  onStatusChange?: (status: CodeRabbitPluginStatus) => void;
  onOpenMr?: () => void;
  onBanner?: (type: BannerType, text: string) => void;
}

function installSourceLabel(source: CodeRabbitInstallSource, t: TranslateFn): string {
  switch (source) {
    case "official-script":
      return t("pluginSourceOfficial");
    case "homebrew":
      return t("pluginSourceHomebrew");
    case "path":
      return t("pluginSourcePath");
    default:
      return "";
  }
}

function formatVersionPill(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return "";
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function jobActionLabel(action: PluginJobAction, t: TranslateFn): string {
  return t(`pluginJobAction_${action}`);
}

export function PluginsView({
  token,
  lang,
  t,
  initialStatus = null,
  pluginJobEvent = null,
  onStatusChange,
  onOpenMr,
  onBanner,
}: PluginsViewProps) {
  const [status, setStatus] = useState<CodeRabbitPluginStatus | null>(initialStatus);
  const [loading, setLoading] = useState<boolean>(initialStatus === null);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [savingConfig, setSavingConfig] = useState<boolean>(false);
  const [savingBatch, setSavingBatch] = useState<boolean>(false);
  const [startingAction, setStartingAction] = useState<boolean>(false);
  const [jobState, setJobState] = useState<PluginJobState | null>(initialStatus?.job ?? null);
  const [usage, setUsage] = useState<CodeRabbitUsageResponse | null>(null);
  const [usageLoading, setUsageLoading] = useState<boolean>(false);
  const [usageError, setUsageError] = useState<string | null>(null);

  // Disclaimer acknowledgment checkbox (before persisted)
  const [disclaimerChecked, setDisclaimerChecked] = useState<boolean>(false);
  const [globalDisclaimerAcceptedAt, setGlobalDisclaimerAcceptedAt] = useState<string>("");

  // API Key login collapsible form
  const [showApiKeyForm, setShowApiKeyForm] = useState<boolean>(false);
  const [apiKeyInput, setApiKeyInput] = useState<string>("");
  const [regionInput, setRegionInput] = useState<"us" | "eu">("us");

  // Uninstall confirmation box
  const [showUninstallConfirm, setShowUninstallConfirm] = useState<boolean>(false);
  const [purgeDataOnUninstall, setPurgeDataOnUninstall] = useState<boolean>(false);

  // Switch-account dropdown, collapsible job logs, and collapsible accepted disclaimer
  const [showAccountMenu, setShowAccountMenu] = useState<boolean>(false);
  const [logsExpanded, setLogsExpanded] = useState<boolean>(
    () =>
      !initialStatus?.job ||
      initialStatus.job.status === "running" ||
      initialStatus.job.status === "failed",
  );
  const [disclaimerExpanded, setDisclaimerExpanded] = useState<boolean>(false);

  const logsPreRef = useRef<HTMLPreElement | null>(null);
  const accountMenuRef = useRef<HTMLDivElement | null>(null);

  const applyPluginStatus = useCallback(
    (next: CodeRabbitPluginStatus) => {
      setStatus(next);
      onStatusChange?.(next);
      if (next.job) {
        setJobState((prev) => {
          if (!prev) return next.job;
          if (next.job && next.job.id !== prev.id) return next.job;
          if (prev.status === "running" && next.job?.status === "running") {
            return prev.logs.length >= (next.job.logs?.length ?? 0) ? prev : next.job;
          }
          return next.job ?? prev;
        });
      }
    },
    [onStatusChange],
  );

  const loadPluginsStatus = useCallback(
    async (silent = false) => {
      if (silent) setRefreshing(true);
      else setLoading(true);
      setLoadError(null);
      try {
        const res = await fetchPlugins(token);
        setGlobalDisclaimerAcceptedAt(res.thirdPartyDisclaimerAcceptedAt ?? "");
        applyPluginStatus(res.plugins.coderabbit);
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [token, applyPluginStatus],
  );

  useEffect(() => {
    void loadPluginsStatus(initialStatus !== null);
  }, [loadPluginsStatus]);

  useEffect(() => {
    if (!pluginJobEvent) return;
    if (pluginJobEvent.pluginId && pluginJobEvent.pluginId !== "coderabbit") return;

    const incoming = pluginJobEvent.job;
    setJobState((prev) => {
      if (pluginJobEvent.type === "started" || !prev || prev.id !== incoming.id) {
        return {
          ...incoming,
          logs: [...(incoming.logs ?? [])],
        };
      }
      const nextLogs =
        Array.isArray(incoming.logs) && incoming.logs.length >= prev.logs.length
          ? [...incoming.logs]
          : [...prev.logs];
      if (pluginJobEvent.line && nextLogs[nextLogs.length - 1] !== pluginJobEvent.line) {
        nextLogs.push(pluginJobEvent.line);
      }
      return {
        ...incoming,
        logs: nextLogs,
      };
    });

    if (pluginJobEvent.type === "done") {
      if (pluginJobEvent.plugin) {
        applyPluginStatus(pluginJobEvent.plugin);
      } else {
        void loadPluginsStatus(true);
      }
    }
  }, [pluginJobEvent, applyPluginStatus, loadPluginsStatus]);

  useEffect(() => {
    if (!logsExpanded) return;
    const el = logsPreRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [jobState?.logs.length, logsExpanded]);

  useEffect(() => {
    if (!jobState) return;
    if (jobState.status === "running" || jobState.status === "failed") {
      setLogsExpanded(true);
    } else {
      setLogsExpanded(false);
    }
  }, [jobState?.id, jobState?.status]);

  useEffect(() => {
    if (!showAccountMenu) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (accountMenuRef.current && !accountMenuRef.current.contains(event.target as Node)) {
        setShowAccountMenu(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setShowAccountMenu(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [showAccountMenu]);

  const isJobRunning = startingAction || jobState?.status === "running";
  const installed = Boolean(status?.installed);
  const disclaimerAcceptedAt =
    globalDisclaimerAcceptedAt || status?.config.disclaimer_accepted_at || "";
  const hasAcceptedDisclaimer = Boolean(disclaimerAcceptedAt);
  const authInfo = status?.auth ?? null;
  const authenticated = Boolean(authInfo?.authenticated);

  const loadUsage = useCallback(async () => {
    setUsageLoading(true);
    setUsageError(null);
    try {
      const res = await fetchCodeRabbitUsage(token);
      setUsage(res);
    } catch (err) {
      setUsageError(err instanceof Error ? err.message : String(err));
    } finally {
      setUsageLoading(false);
    }
  }, [token]);

  useEffect(() => {
    if (installed && authenticated) {
      void loadUsage();
    } else {
      setUsage(null);
      setUsageError(null);
    }
  }, [installed, authenticated, loadUsage]);

  const handleToggleBatchReview = async (nextEnabled: boolean) => {
    if (savingBatch) return;
    setSavingBatch(true);
    try {
      const res = await updateCodeRabbitPluginConfig(token, { batchReview: nextEnabled });
      applyPluginStatus(res.plugin);
    } catch (err) {
      onBanner?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingBatch(false);
    }
  };

  const authSummaryText = useMemo(() => {
    if (!authInfo?.authenticated) return t("pluginAuthNotLoggedIn");
    const details = [authInfo.user, authInfo.currentOrg, authInfo.provider, authInfo.region]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return details.length > 0
      ? `${t("pluginAuthAuthenticated")} (${details.join(" · ")})`
      : t("pluginAuthAuthenticated");
  }, [authInfo, t]);

  const handleAcceptDisclaimer = async () => {
    if (!disclaimerChecked || savingConfig) return;
    setSavingConfig(true);
    try {
      const res = await updateCodeRabbitPluginConfig(token, { acceptDisclaimer: true });
      setGlobalDisclaimerAcceptedAt(res.plugin.config.disclaimer_accepted_at ?? "");
      applyPluginStatus(res.plugin);
    } catch (err) {
      onBanner?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const triggerAction = async (
    action: PluginJobAction,
    opts?: { apiKey?: string; region?: "us" | "eu"; purgeData?: boolean },
  ) => {
    if (isJobRunning) return;
    setStartingAction(true);
    try {
      const res = await runCodeRabbitPluginAction(token, {
        action,
        ...(opts?.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
        ...(opts?.region !== undefined ? { region: opts.region } : {}),
        ...(opts?.purgeData !== undefined ? { purgeData: opts.purgeData } : {}),
      });
      if (res.job) {
        setJobState(res.job);
      }
      if (action === "auth_api_key") {
        setApiKeyInput("");
        setShowApiKeyForm(false);
      }
      if (action === "uninstall") {
        setShowUninstallConfirm(false);
        setPurgeDataOnUninstall(false);
      }
    } catch (err) {
      onBanner?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setStartingAction(false);
    }
  };

  const installSourceText = status ? installSourceLabel(status.installSource, t) : "";

  return (
    <div class="management-page plugins-view" id="plugins-view">
      <header class="management-heading">
        <h1>{t("pluginsTitle")}</h1>
        <p>{t("pluginsSlimSubtitle")}</p>
      </header>

      {loadError && (
        <div class="notice error" role="alert">
          <span>{t("pluginsLoadError", { err: loadError })}</span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => void loadPluginsStatus(false)}
          >
            {t("insightsRetry")}
          </button>
        </div>
      )}

      {/* CodeRabbit Review Plugin Card (Pure Lifecycle Management) */}
      <div class="card plugin-card" id="plugin-card-coderabbit">
        {/* Header & Status Pills */}
        <div class="plugin-management-grid">
          <div class="plugin-header-main">
            <div class="plugin-title-row">
              <h2 class="card-title">{t("pluginCodeRabbitTitle")}</h2>
              <span
                class={`badge ${installed ? "enabled" : "warn"}`}
                id="coderabbit-install-badge"
              >
                {installed ? t("pluginInstalledBadge") : t("pluginNotInstalledBadge")}
              </span>
              {installed && status?.version && (
                <span class="badge mono" id="coderabbit-version-badge">
                  {formatVersionPill(status.version)}
                </span>
              )}
              {installed && installSourceText && (
                <span class="badge custom" id="coderabbit-source-badge">
                  {installSourceText}
                </span>
              )}
            </div>
            <div class="card-subtitle">{t("pluginCodeRabbitSubtitle")}</div>
            {installed && status?.binaryPath && (
              <details class="plugin-location">
                <summary>{t("pluginBinaryPathLabel")}</summary>
                <code>{status.binaryPath}</code>
              </details>
            )}

            {/* Lifecycle Action Bar */}
            <div class="plugin-action-bar" id="coderabbit-action-bar">
              {!installed ? (
                <button
                  type="button"
                  class="btn btn-primary"
                  id="btn-coderabbit-install"
                  disabled={loading || isJobRunning}
                  onClick={() => void triggerAction("install")}
                >
                  {t("pluginInstallBtn")}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    class="btn btn-sm"
                    id="btn-coderabbit-update"
                    disabled={isJobRunning}
                    onClick={() => void triggerAction("update")}
                  >
                    {t("pluginUpdateBtn")}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm"
                    id="btn-coderabbit-doctor"
                    disabled={isJobRunning}
                    onClick={() => void triggerAction("doctor")}
                  >
                    {t("pluginDoctorBtn")}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm btn-danger"
                    id="btn-coderabbit-uninstall-toggle"
                    disabled={isJobRunning}
                    onClick={() => setShowUninstallConfirm((v) => !v)}
                  >
                    {t("pluginUninstallBtn")}
                  </button>
                </>
              )}
            </div>
          </div>
          {installed && (
            <div class="plugin-account-group">
              <div class="plugin-account-status">
                <span class="field-label">{t("pluginAccountTitle")}</span>
                <span
                  class={`badge ${authInfo?.authenticated ? "enabled" : "warn"}`}
                  id="coderabbit-auth-badge"
                >
                  {authSummaryText}
                </span>
              </div>
              <div class="plugin-action-bar">
                {authInfo?.authenticated ? (
                  <div class="plugin-account-menu-wrap" ref={accountMenuRef}>
                    <button
                      type="button"
                      class="btn btn-sm"
                      id="btn-coderabbit-switch-account"
                      aria-haspopup="menu"
                      aria-expanded={showAccountMenu}
                      disabled={isJobRunning}
                      onClick={() => setShowAccountMenu((v) => !v)}
                    >
                      {t("pluginSwitchAccountBtn")} ▾
                    </button>
                    {showAccountMenu && !isJobRunning && (
                      <div class="plugin-account-popover" role="menu" id="coderabbit-account-menu">
                        <button
                          type="button"
                          role="menuitem"
                          class="plugin-account-menu-item"
                          id="btn-coderabbit-relogin-oauth"
                          onClick={() => {
                            setShowAccountMenu(false);
                            void triggerAction("auth_login");
                          }}
                        >
                          {t("pluginReloginOAuthBtn")}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          class="plugin-account-menu-item"
                          id="btn-coderabbit-switch-apikey"
                          onClick={() => {
                            setShowAccountMenu(false);
                            setShowApiKeyForm((v) => !v);
                          }}
                        >
                          {t("pluginSwitchApiKeyBtn")}
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          class="plugin-account-menu-item is-danger"
                          id="btn-coderabbit-logout"
                          onClick={() => {
                            setShowAccountMenu(false);
                            void triggerAction("auth_logout");
                          }}
                        >
                          {t("pluginLogoutBtn")}
                        </button>
                      </div>
                    )}
                  </div>
                ) : (
                  <>
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      id="btn-coderabbit-login-oauth"
                      disabled={isJobRunning}
                      onClick={() => void triggerAction("auth_login")}
                    >
                      {t("pluginLoginOAuthBtn")}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      id="btn-coderabbit-login-apikey-toggle"
                      disabled={isJobRunning}
                      onClick={() => setShowApiKeyForm((v) => !v)}
                    >
                      {t("pluginLoginApiKeyBtn")}
                    </button>
                  </>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Collapsible API Key Login Form */}
        {installed && showApiKeyForm && (
          <div class="plugin-inline-panel" id="coderabbit-apikey-form">
            <div class="form-grid">
              <div class="field">
                <label class="field-label" htmlFor="input-coderabbit-apikey">
                  {t("pluginApiKeyLabel")}
                </label>
                <input
                  id="input-coderabbit-apikey"
                  type="password"
                  class="input mono"
                  autocomplete="off"
                  value={apiKeyInput}
                  placeholder={t("pluginApiKeyPlaceholder")}
                  disabled={isJobRunning}
                  onInput={(e) => setApiKeyInput((e.currentTarget as HTMLInputElement).value)}
                />
              </div>
              <div class="field">
                <label class="field-label" htmlFor="select-coderabbit-region">
                  {t("pluginRegionLabel")}
                </label>
                <select
                  id="select-coderabbit-region"
                  class="select"
                  value={regionInput}
                  disabled={isJobRunning}
                  onChange={(e) =>
                    setRegionInput(
                      ((e.currentTarget as HTMLSelectElement).value as "us" | "eu") || "us",
                    )
                  }
                >
                  <option value="us">{t("pluginRegionUs")}</option>
                  <option value="eu">{t("pluginRegionEu")}</option>
                </select>
              </div>
            </div>
            <div class="plugin-inline-panel-actions">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => {
                  setShowApiKeyForm(false);
                  setApiKeyInput("");
                }}
              >
                {t("pluginCancelBtn")}
              </button>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                id="btn-coderabbit-apikey-submit"
                disabled={isJobRunning || !apiKeyInput.trim()}
                onClick={() =>
                  void triggerAction("auth_api_key", {
                    apiKey: apiKeyInput.trim(),
                    region: regionInput,
                  })
                }
              >
                {t("pluginSubmitApiKeyBtn")}
              </button>
            </div>
          </div>
        )}

        {/* Uninstall Confirmation Box */}
        {installed && showUninstallConfirm && (
          <div class="plugin-inline-panel is-danger" id="coderabbit-uninstall-confirm">
            <div style={{ fontWeight: 650, marginBottom: "4px" }}>
              {t("pluginUninstallConfirmTitle")}
            </div>
            <div class="field-hint" style={{ marginBottom: "10px" }}>
              {t("pluginUninstallConfirmDesc")}
            </div>
            <label class="plugin-confirm-checkbox-row" htmlFor="chk-coderabbit-purge-data">
              <input
                id="chk-coderabbit-purge-data"
                type="checkbox"
                checked={purgeDataOnUninstall}
                disabled={isJobRunning}
                onChange={(e) =>
                  setPurgeDataOnUninstall((e.currentTarget as HTMLInputElement).checked)
                }
              />
              <span>{t("pluginUninstallPurgeLabel")}</span>
            </label>
            <div class="plugin-inline-panel-actions">
              <button
                type="button"
                class="btn btn-sm"
                disabled={isJobRunning}
                onClick={() => {
                  setShowUninstallConfirm(false);
                  setPurgeDataOnUninstall(false);
                }}
              >
                {t("pluginCancelBtn")}
              </button>
              <button
                type="button"
                class="btn btn-sm btn-danger-solid"
                id="btn-coderabbit-uninstall-confirm"
                disabled={isJobRunning}
                onClick={() =>
                  void triggerAction("uninstall", { purgeData: purgeDataOnUninstall })
                }
              >
                {t("pluginUninstallConfirmBtn")}
              </button>
            </div>
          </div>
        )}

        {/* Live SSE Terminal Log Panel */}
        {jobState && (
          <div
            class={`plugin-terminal-panel${logsExpanded ? "" : " is-collapsed"}`}
            id="coderabbit-job-logs-panel"
          >
            <button
              type="button"
              class="plugin-terminal-header"
              id="btn-coderabbit-logs-toggle"
              aria-expanded={logsExpanded}
              onClick={() => setLogsExpanded((v) => !v)}
            >
              <div class="plugin-terminal-title-group">
                <span class="field-label">{t("pluginJobSectionTitle")}</span>
                <span class="badge mono">{jobActionLabel(jobState.action, t)}</span>
                <span
                  class={`badge ${
                    jobState.status === "running"
                      ? "custom"
                      : jobState.status === "failed"
                        ? "danger"
                        : "enabled"
                  }`}
                  id="coderabbit-job-status-badge"
                >
                  {jobState.status === "running"
                    ? t("pluginJobStatusRunning")
                    : jobState.status === "failed"
                      ? t("pluginJobStatusFailed")
                      : t("pluginJobStatusSucceeded")}
                </span>
              </div>
              <div class="plugin-terminal-header-right">
                {(jobState.error || jobState.message) && (
                  <span
                    class={`field-hint ${jobState.status === "failed" ? "is-error" : ""}`}
                  >
                    {jobState.error || jobState.message}
                  </span>
                )}
                <span class="plugin-terminal-toggle">
                  [{logsExpanded ? t("pluginLogsCollapseBtn") : t("pluginLogsExpandBtn")}{" "}
                  {logsExpanded ? "▴" : "▾"}]
                </span>
              </div>
            </button>
            {logsExpanded && (
              <pre class="plugin-terminal-logs mono" ref={logsPreRef}>
                {jobState.logs.length > 0 ? jobState.logs.join("\n") : t("pluginJobNoOutput")}
              </pre>
            )}
          </div>
        )}

        {/* CodeRabbit Quota & Batch Review Settings */}
        {status && (
          <CodeRabbitQuotaSection
            lang={lang}
            t={t}
            installed={installed}
            authenticated={authenticated}
            usage={usage}
            usageLoading={usageLoading}
            usageError={usageError}
            batchReview={Boolean(status.config.batch_review)}
            batchSize={status.config.batch_size}
            savingBatch={savingBatch}
            onRefreshUsage={() => void loadUsage()}
            onToggleBatchReview={(enabled) => void handleToggleBatchReview(enabled)}
          />
        )}

        {/* Prominent Disclaimer Card (Compact 1-line strip when accepted) */}
        <div
          class={`plugin-disclaimer-card${hasAcceptedDisclaimer ? " is-accepted" : ""}`}
          id="coderabbit-disclaimer-card"
        >
          {hasAcceptedDisclaimer ? (
            <>
              <div class="plugin-disclaimer-compact-row">
                <span class="plugin-disclaimer-compact-text" id="coderabbit-disclaimer-accepted-badge">
                  {t("pluginDisclaimerAcceptedCompact", {
                    time: formatFetchedAt(disclaimerAcceptedAt, lang) || disclaimerAcceptedAt,
                  })}
                </span>
                <button
                  type="button"
                  class="plugin-disclaimer-toggle-btn"
                  id="btn-coderabbit-disclaimer-toggle"
                  aria-expanded={disclaimerExpanded}
                  onClick={() => setDisclaimerExpanded((v) => !v)}
                >
                  [{disclaimerExpanded ? t("disclaimerHideDetailsBtn") : t("disclaimerShowDetailsBtn")}{" "}
                  {disclaimerExpanded ? "▴" : "▾"}]
                </button>
              </div>
              {disclaimerExpanded && (
                <ul class="plugin-disclaimer-list">
                  <li>{t("pluginDisclaimerP1")}</li>
                  <li>{t("pluginDisclaimerP2")}</li>
                  <li>{t("pluginDisclaimerP3")}</li>
                  <li>{t("pluginDisclaimerP4")}</li>
                </ul>
              )}
            </>
          ) : (
            <>
              <div class="plugin-disclaimer-header">
                <span class="dot warn" aria-hidden="true" />
                <h4 class="plugin-section-title">{t("pluginDisclaimerTitle")}</h4>
              </div>
              <ul class="plugin-disclaimer-list">
                <li>{t("pluginDisclaimerP1")}</li>
                <li>{t("pluginDisclaimerP2")}</li>
                <li>{t("pluginDisclaimerP3")}</li>
                <li>{t("pluginDisclaimerP4")}</li>
              </ul>
              <div class="plugin-disclaimer-ack-row">
                <label class="plugin-confirm-checkbox-row" htmlFor="chk-coderabbit-disclaimer">
                  <input
                    id="chk-coderabbit-disclaimer"
                    type="checkbox"
                    checked={disclaimerChecked}
                    disabled={savingConfig}
                    onChange={(e) =>
                      setDisclaimerChecked((e.currentTarget as HTMLInputElement).checked)
                    }
                  />
                  <span>{t("pluginDisclaimerCheckbox")}</span>
                </label>
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  id="btn-coderabbit-accept-disclaimer"
                  disabled={!disclaimerChecked || savingConfig}
                  onClick={() => void handleAcceptDisclaimer()}
                >
                  {t("pluginDisclaimerAcceptBtn")}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
