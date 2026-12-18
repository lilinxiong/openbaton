/** @jsxImportSource preact */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  fetchPlugins,
  runCodeRabbitPluginAction,
  updateCodeRabbitPluginConfig,
} from "../api";
import { formatFetchedAt } from "../i18n";
import type {
  BannerType,
  CodeRabbitInstallSource,
  CodeRabbitPluginStatus,
  PluginJobAction,
  PluginJobSseEvent,
  PluginJobState,
  TranslateFn,
  UiLang,
} from "../types";
import { trapModalTabKey } from "./UnsavedChangesModal";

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

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

function validateHostInput(
  raw: string,
  existingHosts: readonly string[],
  t: TranslateFn,
): { host: string | null; error: string | null } {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return { host: null, error: t("pluginWhitelistInvalidEmpty") };
  }
  if (trimmed.includes("*")) {
    return { host: null, error: t("pluginWhitelistInvalidWildcard") };
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return { host: null, error: t("pluginWhitelistInvalidScheme") };
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("@") ||
    /\s/.test(trimmed)
  ) {
    return { host: null, error: t("pluginWhitelistInvalidPath") };
  }

  let hostPart = trimmed;
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx !== -1) {
    hostPart = trimmed.slice(0, colonIdx);
    const portStr = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) {
      return { host: null, error: t("pluginWhitelistInvalidPath") };
    }
    const portNum = Number(portStr);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { host: null, error: t("pluginWhitelistInvalidPath") };
    }
  }

  if (!hostPart || hostPart.length > 253 || !HOSTNAME_RE.test(hostPart)) {
    return { host: null, error: t("pluginWhitelistInvalidPath") };
  }

  if (existingHosts.some((item) => item.toLowerCase() === trimmed)) {
    return { host: null, error: t("pluginWhitelistDuplicate", { host: trimmed }) };
  }

  return { host: trimmed, error: null };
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

interface AddHostConfirmModalProps {
  targetHost: string | null;
  t: TranslateFn;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (confirmHostMatch: string) => Promise<void> | void;
}

function AddHostConfirmModal({
  targetHost,
  t,
  submitting,
  error,
  onClose,
  onConfirm,
}: AddHostConfirmModalProps) {
  const [step, setStep] = useState<1 | 2>(1);
  const [confirmRiskAccepted, setConfirmRiskAccepted] = useState(false);
  const [confirmHostMatch, setConfirmHostMatch] = useState("");
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!targetHost) return;
    setStep(1);
    setConfirmRiskAccepted(false);
    setConfirmHostMatch("");
  }, [targetHost]);

  useEffect(() => {
    if (!targetHost) return;
    const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submittingRef.current) {
          onCloseRef.current();
        }
        return;
      }
      const dialog = dialogRef.current;
      if (dialog) {
        trapModalTabKey(e, dialog, document.activeElement);
      }
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (prevActive && prevActive.isConnected) {
        prevActive.focus();
      }
    };
  }, [targetHost]);

  if (!targetHost) return null;

  const trimmedMatch = confirmHostMatch.trim();
  const hostMatches = trimmedMatch === targetHost;
  const canConfirm = confirmRiskAccepted && hostMatches && !submitting;

  return (
    <div
      id="plugin-host-confirm-backdrop"
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        id="plugin-host-confirm-modal"
        class="modal-dialog plugin-host-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="plugin-host-modal-title"
        tabIndex={-1}
      >
        <div class="modal-header">
          <span class="dot warn" aria-hidden="true" />
          <h3 id="plugin-host-modal-title" class="modal-title">
            {t("pluginHostModalTitle")}
          </h3>
        </div>

        <div class="plugin-modal-step-row">
          <span class={`badge ${step === 1 ? "direct" : "warn"}`}>
            {step === 1 ? t("pluginHostModalStep1Badge") : t("pluginHostModalStep2Badge")}
          </span>
        </div>

        <div class="plugin-modal-target-box">
          <span class="field-label">{t("pluginHostModalTargetLabel")}</span>
          <code class="plugin-modal-target-host mono" id="plugin-modal-target-host">
            {targetHost}
          </code>
        </div>

        {step === 1 ? (
          <div class="plugin-modal-step-body">
            <div class="notice error plugin-risk-notice">
              <div>
                <div style={{ fontWeight: 650, marginBottom: "4px" }}>
                  {t("pluginHostModalStep1Forbidden")}
                </div>
                <div>{t("pluginHostModalStep1Warning", { host: targetHost })}</div>
              </div>
            </div>

            <div class="plugin-modal-disclaimer-summary">
              <div class="field-label" style={{ marginBottom: "6px" }}>
                {t("pluginHostModalDisclaimerSummaryTitle")}
              </div>
              <ul class="plugin-disclaimer-list">
                <li>{t("pluginDisclaimerP1")}</li>
                <li>{t("pluginDisclaimerP2")}</li>
                <li>{t("pluginDisclaimerP3")}</li>
                <li>{t("pluginDisclaimerP4")}</li>
              </ul>
            </div>

            <div class="modal-actions">
              <button
                type="button"
                class="btn"
                id="btn-plugin-host-cancel-step1"
                onClick={onClose}
              >
                {t("pluginCancelBtn")}
              </button>
              <button
                type="button"
                class="btn btn-primary"
                id="btn-plugin-host-next"
                onClick={() => setStep(2)}
              >
                {t("pluginHostModalNextBtn")}
              </button>
            </div>
          </div>
        ) : (
          <div class="plugin-modal-step-body">
            <label class="plugin-confirm-checkbox-row" htmlFor="chk-plugin-host-risk">
              <input
                id="chk-plugin-host-risk"
                type="checkbox"
                checked={confirmRiskAccepted}
                disabled={submitting}
                onChange={(e) =>
                  setConfirmRiskAccepted((e.currentTarget as HTMLInputElement).checked)
                }
              />
              <span>{t("pluginHostModalRiskCheckbox", { host: targetHost })}</span>
            </label>

            <div class="field">
              <label class="field-label" htmlFor="input-plugin-host-retype">
                {t("pluginHostModalRetypeLabel", { host: targetHost })}
              </label>
              <input
                id="input-plugin-host-retype"
                type="text"
                class={`input mono ${trimmedMatch.length > 0 && !hostMatches ? "invalid" : ""}`}
                value={confirmHostMatch}
                placeholder={t("pluginHostModalRetypePlaceholder", { host: targetHost })}
                autocomplete="off"
                spellcheck={false}
                disabled={submitting}
                onInput={(e) =>
                  setConfirmHostMatch((e.currentTarget as HTMLInputElement).value)
                }
              />
              {trimmedMatch.length > 0 && !hostMatches && (
                <span class="field-error">{t("pluginHostModalRetypeMismatch")}</span>
              )}
            </div>

            {error && (
              <div class="notice error" role="alert">
                <span>{error}</span>
              </div>
            )}

            <div class="modal-actions">
              <button
                type="button"
                class="btn"
                id="btn-plugin-host-back"
                disabled={submitting}
                onClick={() => setStep(1)}
              >
                {t("pluginHostModalBackBtn")}
              </button>
              <div class="modal-actions-right">
                <button
                  type="button"
                  class="btn"
                  id="btn-plugin-host-cancel-step2"
                  disabled={submitting}
                  onClick={onClose}
                >
                  {t("pluginCancelBtn")}
                </button>
                <button
                  type="button"
                  class="btn btn-danger-solid"
                  id="btn-plugin-host-final-confirm"
                  disabled={!canConfirm}
                  onClick={() => void onConfirm(trimmedMatch)}
                >
                  {submitting
                    ? t("pluginHostModalSubmitting")
                    : t("pluginHostModalFinalConfirmBtn")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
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
  const [startingAction, setStartingAction] = useState<boolean>(false);
  const [jobState, setJobState] = useState<PluginJobState | null>(initialStatus?.job ?? null);

  // Disclaimer acknowledgment checkbox (before persisted)
  const [disclaimerChecked, setDisclaimerChecked] = useState<boolean>(false);

  // API Key login collapsible form
  const [showApiKeyForm, setShowApiKeyForm] = useState<boolean>(false);
  const [apiKeyInput, setApiKeyInput] = useState<string>("");
  const [regionInput, setRegionInput] = useState<"us" | "eu">("us");

  // Uninstall confirmation box
  const [showUninstallConfirm, setShowUninstallConfirm] = useState<boolean>(false);
  const [purgeDataOnUninstall, setPurgeDataOnUninstall] = useState<boolean>(false);

  // Whitelist add input & strict two-step modal
  const [hostInput, setHostInput] = useState<string>("");
  const [hostInputError, setHostInputError] = useState<string | null>(null);
  const [pendingAddHost, setPendingAddHost] = useState<string | null>(null);
  const [modalSubmitting, setModalSubmitting] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const logsPreRef = useRef<HTMLPreElement | null>(null);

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
    const el = logsPreRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [jobState?.logs.length]);

  const isJobRunning = startingAction || jobState?.status === "running";
  const installed = Boolean(status?.installed);
  const disclaimerAcceptedAt = status?.config.disclaimer_accepted_at || "";
  const hasAcceptedDisclaimer = Boolean(disclaimerAcceptedAt);
  const canToggleEnable = installed && hasAcceptedDisclaimer;
  const allowedHosts = status?.config.allowed_hosts ?? [];
  const authInfo = status?.auth ?? null;

  const authSummaryText = useMemo(() => {
    if (!authInfo?.authenticated) return t("pluginAuthNotLoggedIn");
    const details = [authInfo.user, authInfo.currentOrg, authInfo.provider, authInfo.region]
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    return details.length > 0
      ? `${t("pluginAuthAuthenticated")} (${details.join(" · ")})`
      : t("pluginAuthAuthenticated");
  }, [authInfo, t]);

  const handleToggleEnabled = async (nextEnabled: boolean) => {
    if (!canToggleEnable || savingConfig) return;
    setSavingConfig(true);
    try {
      const res = await updateCodeRabbitPluginConfig(token, { enabled: nextEnabled });
      applyPluginStatus(res.plugin);
    } catch (err) {
      onBanner?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const handleAcceptDisclaimer = async () => {
    if (!disclaimerChecked || savingConfig) return;
    setSavingConfig(true);
    try {
      const res = await updateCodeRabbitPluginConfig(token, { acceptDisclaimer: true });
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

  const handleStartAddHost = () => {
    const { host, error } = validateHostInput(hostInput, allowedHosts, t);
    if (error || !host) {
      setHostInputError(error);
      return;
    }
    setHostInputError(null);
    setModalError(null);
    setPendingAddHost(host);
  };

  const handleConfirmAddHost = async (confirmHostMatch: string) => {
    if (!pendingAddHost || modalSubmitting) return;
    setModalSubmitting(true);
    setModalError(null);
    try {
      const res = await updateCodeRabbitPluginConfig(token, {
        acceptDisclaimer: true,
        addHost: {
          host: pendingAddHost,
          confirmRiskAccepted: true,
          confirmHostMatch,
        },
      });
      applyPluginStatus(res.plugin);
      setHostInput("");
      setHostInputError(null);
      setPendingAddHost(null);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleRemoveHost = async (host: string) => {
    if (savingConfig) return;
    setSavingConfig(true);
    try {
      const res = await updateCodeRabbitPluginConfig(token, { removeHost: host });
      applyPluginStatus(res.plugin);
    } catch (err) {
      onBanner?.("error", err instanceof Error ? err.message : String(err));
    } finally {
      setSavingConfig(false);
    }
  };

  const installSourceText = status ? installSourceLabel(status.installSource, t) : "";

  return (
    <div class="content-container plugins-view" id="plugins-view">
      {/* Page Header Card */}
      <div class="card">
        <div class="card-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 class="card-title">{t("pluginsTitle")}</h2>
            <div class="card-subtitle">{t("pluginsSubtitle")}</div>
          </div>
          <div class="header-actions">
            {onOpenMr && (
              <button
                type="button"
                class="btn btn-sm"
                id="btn-plugins-open-mr"
                onClick={onOpenMr}
              >
                {t("pluginsOpenMrBtn")}
              </button>
            )}
            <button
              type="button"
              class="btn btn-sm"
              id="btn-plugins-refresh"
              disabled={loading || refreshing}
              onClick={() => void loadPluginsStatus(true)}
            >
              {refreshing || loading ? t("pluginsRefreshingBtn") : t("pluginsRefreshBtn")}
            </button>
          </div>
        </div>
      </div>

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

      {/* CodeRabbit Review Plugin Card */}
      <div class="card plugin-card" id="plugin-card-coderabbit">
        {/* (a) Header & Status Pills */}
        <div class="card-header">
          <div class="plugin-header-main">
            <div class="plugin-title-row">
              <h3 class="card-title">{t("pluginCodeRabbitTitle")}</h3>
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
              {installed && (
                <span
                  class={`badge ${authInfo?.authenticated ? "enabled" : "warn"}`}
                  id="coderabbit-auth-badge"
                >
                  {authSummaryText}
                </span>
              )}
            </div>
            <div class="card-subtitle">{t("pluginCodeRabbitSubtitle")}</div>
            {installed && status?.binaryPath && (
              <div class="field-hint mono" style={{ marginTop: "4px" }}>
                {t("pluginBinaryPathLabel")}: {status.binaryPath}
              </div>
            )}
          </div>

          <div
            class="plugin-enable-wrap"
            title={!canToggleEnable ? t("pluginEnableDisabledTooltip") : undefined}
          >
            <label
              class={`toggle ${!canToggleEnable ? "is-disabled" : ""}`}
              title={!canToggleEnable ? t("pluginEnableDisabledTooltip") : undefined}
            >
              <input
                id="toggle-coderabbit-enabled"
                type="checkbox"
                checked={Boolean(status?.config.enabled)}
                disabled={!canToggleEnable || savingConfig}
                onChange={(e) =>
                  void handleToggleEnabled((e.currentTarget as HTMLInputElement).checked)
                }
              />
              <span class="toggle-track">
                <span class="toggle-thumb" />
              </span>
              <span>{t("pluginEnableToggleLabel")}</span>
            </label>
          </div>
        </div>

        {status?.config.enabled && allowedHosts.length === 0 && (
          <div class="notice warning" style={{ marginBottom: "12px" }}>
            <span>{t("pluginEnabledNoHostHint")}</span>
          </div>
        )}

        {/* (b) Lifecycle Action Bar */}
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
              {authInfo?.authenticated && (
                <button
                  type="button"
                  class="btn btn-sm"
                  id="btn-coderabbit-logout"
                  disabled={isJobRunning}
                  onClick={() => void triggerAction("auth_logout")}
                >
                  {t("pluginLogoutBtn")}
                </button>
              )}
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
          <div class="plugin-terminal-panel" id="coderabbit-job-logs-panel">
            <div class="plugin-terminal-header">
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
              {(jobState.error || jobState.message) && (
                <span
                  class={`field-hint ${jobState.status === "failed" ? "is-error" : ""}`}
                >
                  {jobState.error || jobState.message}
                </span>
              )}
            </div>
            <pre class="plugin-terminal-logs mono" ref={logsPreRef}>
              {jobState.logs.length > 0 ? jobState.logs.join("\n") : t("pluginJobNoOutput")}
            </pre>
          </div>
        )}

        {/* (c) Prominent Disclaimer Card */}
        <div class="plugin-disclaimer-card" id="coderabbit-disclaimer-card">
          <div class="plugin-disclaimer-header">
            <span class="dot warn" aria-hidden="true" />
            <h4 class="plugin-section-title">{t("pluginDisclaimerTitle")}</h4>
            {hasAcceptedDisclaimer && (
              <span class="badge enabled" id="coderabbit-disclaimer-accepted-badge">
                {t("pluginDisclaimerAcceptedAt", {
                  time: formatFetchedAt(disclaimerAcceptedAt, lang) || disclaimerAcceptedAt,
                })}
              </span>
            )}
          </div>
          <ul class="plugin-disclaimer-list">
            <li>{t("pluginDisclaimerP1")}</li>
            <li>{t("pluginDisclaimerP2")}</li>
            <li>{t("pluginDisclaimerP3")}</li>
            <li>{t("pluginDisclaimerP4")}</li>
          </ul>
          {!hasAcceptedDisclaimer && (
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
          )}
        </div>

        {/* (d) Default-Empty Git Host Whitelist + Permanent Risk Warning */}
        <div class="plugin-whitelist-section" id="coderabbit-whitelist-section">
          <div class="plugin-section-header">
            <h4 class="plugin-section-title">{t("pluginWhitelistTitle")}</h4>
          </div>

          <div
            class="notice error plugin-whitelist-risk-banner"
            id="coderabbit-whitelist-risk-banner"
            role="note"
          >
            <span>{t("pluginWhitelistRiskBanner")}</span>
          </div>

          {allowedHosts.length === 0 ? (
            <div class="plugin-whitelist-empty" id="coderabbit-whitelist-empty">
              {t("pluginWhitelistEmpty")}
            </div>
          ) : (
            <div class="plugin-host-chips" id="coderabbit-whitelist-chips">
              {allowedHosts.map((host) => (
                <div key={host} class="plugin-host-chip">
                  <span class="mono">{host}</span>
                  <button
                    type="button"
                    class="btn btn-sm btn-danger plugin-host-remove-btn"
                    disabled={savingConfig}
                    onClick={() => void handleRemoveHost(host)}
                  >
                    {t("pluginWhitelistRemoveBtn")}
                  </button>
                </div>
              ))}
            </div>
          )}

          <div class="plugin-whitelist-add-box">
            <label class="field-label" htmlFor="input-coderabbit-host">
              {t("pluginWhitelistInputLabel")}
            </label>
            <div class="mr-inline-add-row">
              <input
                id="input-coderabbit-host"
                type="text"
                class={`input mono ${hostInputError ? "invalid" : ""}`}
                value={hostInput}
                placeholder={t("pluginWhitelistInputPlaceholder")}
                autocomplete="off"
                spellcheck={false}
                onInput={(e) => {
                  setHostInput((e.currentTarget as HTMLInputElement).value);
                  if (hostInputError) setHostInputError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    handleStartAddHost();
                  }
                }}
              />
              <button
                type="button"
                class="btn btn-primary"
                id="btn-coderabbit-add-host"
                disabled={savingConfig}
                onClick={handleStartAddHost}
              >
                {t("pluginWhitelistAddBtn")}
              </button>
            </div>
            {hostInputError && (
              <div class="field-error" id="coderabbit-host-error">
                {hostInputError}
              </div>
            )}
            <div class="plugin-quick-fill-row">
              <span class="field-hint">{t("pluginWhitelistQuickFillLabel")}</span>
              <button
                type="button"
                class="mr-chip mono"
                id="btn-coderabbit-quickfill-github"
                onClick={() => {
                  setHostInput("github.com");
                  setHostInputError(null);
                }}
              >
                github.com
              </button>
            </div>
          </div>
        </div>
      </div>

      <AddHostConfirmModal
        targetHost={pendingAddHost}
        t={t}
        submitting={modalSubmitting}
        error={modalError}
        onClose={() => {
          if (!modalSubmitting) {
            setPendingAddHost(null);
            setModalError(null);
          }
        }}
        onConfirm={handleConfirmAddHost}
      />
    </div>
  );
}
