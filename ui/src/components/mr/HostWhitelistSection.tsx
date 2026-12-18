/** @jsxImportSource preact */
import { useEffect, useRef, useState } from "preact/hooks";
import type { TranslateFn, UpdateCodeRabbitAddHostRequest } from "../../types";
import { trapModalTabKey } from "../UnsavedChangesModal";

const HOSTNAME_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function validateHostInput(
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

export interface AddHostConfirmModalProps {
  targetHost: string | null;
  serviceName: string;
  disclaimerPoints?: readonly string[];
  t: TranslateFn;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: (confirmHostMatch: string) => Promise<void> | void;
}

export function AddHostConfirmModal({
  targetHost,
  serviceName,
  disclaimerPoints,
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

  const trimmedMatch = confirmHostMatch.trim().toLowerCase();
  const hostMatches = trimmedMatch === targetHost.toLowerCase();
  const canConfirm = confirmRiskAccepted && hostMatches && !submitting;
  const summaryLines = disclaimerPoints ?? [
    t("providerDisclaimerP1"),
    t("providerDisclaimerP2"),
    t("providerDisclaimerP3"),
  ];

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
            {t("whitelistModalTitle", { service: serviceName })}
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
                <div>{t("whitelistModalStep1Warning", { host: targetHost, service: serviceName })}</div>
              </div>
            </div>

            <div class="plugin-modal-disclaimer-summary">
              <div class="field-label" style={{ marginBottom: "6px" }}>
                {t("pluginHostModalDisclaimerSummaryTitle")}
              </div>
              <ul class="plugin-disclaimer-list">
                {summaryLines.map((line, i) => (
                  <li key={i}>{line}</li>
                ))}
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
              <span>{t("whitelistModalRiskCheckbox", { host: targetHost, service: serviceName })}</span>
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
                    : t("whitelistModalFinalConfirmBtn", { service: serviceName })}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

export interface ReuseWhitelistConfirmModalProps {
  open: boolean;
  targetServiceName: string;
  hosts: readonly string[];
  t: TranslateFn;
  submitting: boolean;
  error: string | null;
  onClose: () => void;
  onConfirm: () => Promise<void> | void;
}

export function ReuseWhitelistConfirmModal({
  open,
  targetServiceName,
  hosts,
  t,
  submitting,
  error,
  onClose,
  onConfirm,
}: ReuseWhitelistConfirmModalProps) {
  const [confirmRiskAccepted, setConfirmRiskAccepted] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const submittingRef = useRef(submitting);
  submittingRef.current = submitting;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    setConfirmRiskAccepted(false);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const prevActive = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (!submittingRef.current) onCloseRef.current();
        return;
      }
      const dialog = dialogRef.current;
      if (dialog) trapModalTabKey(e, dialog, document.activeElement);
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      if (prevActive && prevActive.isConnected) prevActive.focus();
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div
        ref={dialogRef}
        class="modal-dialog plugin-host-modal"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
      >
        <div class="modal-header">
          <span class="dot warn" aria-hidden="true" />
          <h3 class="modal-title">{t("whitelistReuseModalTitle")}</h3>
        </div>

        <div class="plugin-modal-step-body">
          <div class="notice error plugin-risk-notice">
            <div>
              <div style={{ fontWeight: 650, marginBottom: "4px" }}>
                {t("pluginHostModalStep1Forbidden")}
              </div>
              <div>{t("whitelistReuseModalDesc", { service: targetServiceName })}</div>
            </div>
          </div>

          <div class="plugin-host-chips">
            {hosts.map((host) => (
              <span key={host} class="plugin-host-chip mono">
                {host}
              </span>
            ))}
          </div>

          <label class="plugin-confirm-checkbox-row">
            <input
              type="checkbox"
              checked={confirmRiskAccepted}
              disabled={submitting}
              onChange={(e) =>
                setConfirmRiskAccepted((e.currentTarget as HTMLInputElement).checked)
              }
            />
            <span>{t("whitelistReuseModalCheckbox", { service: targetServiceName })}</span>
          </label>

          {error && (
            <div class="notice error" role="alert">
              <span>{error}</span>
            </div>
          )}

          <div class="modal-actions">
            <button type="button" class="btn" disabled={submitting} onClick={onClose}>
              {t("pluginCancelBtn")}
            </button>
            <button
              type="button"
              class="btn btn-danger-solid"
              disabled={!confirmRiskAccepted || submitting}
              onClick={() => void onConfirm()}
            >
              {submitting ? t("pluginHostModalSubmitting") : t("whitelistReuseModalConfirmBtn")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export interface HostWhitelistSectionProps {
  idPrefix: string;
  serviceName: string;
  title?: string;
  allowedHosts: readonly string[];
  disclaimerPoints?: readonly string[];
  saving?: boolean;
  disabled?: boolean;
  t: TranslateFn;
  onAddHost: (payload: UpdateCodeRabbitAddHostRequest) => Promise<void>;
  onRemoveHost: (host: string) => Promise<void>;
  reuseWhitelist?: {
    hosts: readonly string[];
    onReuseHosts: (hosts: readonly string[]) => Promise<void>;
  };
}

export function HostWhitelistSection({
  idPrefix,
  serviceName,
  title,
  allowedHosts,
  disclaimerPoints,
  saving = false,
  disabled = false,
  t,
  onAddHost,
  onRemoveHost,
  reuseWhitelist,
}: HostWhitelistSectionProps) {
  const [hostInput, setHostInput] = useState<string>("");
  const [hostInputError, setHostInputError] = useState<string | null>(null);
  const [pendingAddHost, setPendingAddHost] = useState<string | null>(null);
  const [modalSubmitting, setModalSubmitting] = useState<boolean>(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [reuseOpen, setReuseOpen] = useState<boolean>(false);
  const [reuseSubmitting, setReuseSubmitting] = useState<boolean>(false);
  const [reuseError, setReuseError] = useState<string | null>(null);

  const reusableHosts = reuseWhitelist?.hosts ?? [];
  const hasReusableHosts = reusableHosts.length > 0;

  const handleStartAddHost = () => {
    if (disabled || saving) return;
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
      await onAddHost({
        host: pendingAddHost,
        confirmRiskAccepted: true,
        confirmHostMatch,
      });
      setHostInput("");
      setHostInputError(null);
      setPendingAddHost(null);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : String(err));
    } finally {
      setModalSubmitting(false);
    }
  };

  const handleConfirmReuse = async () => {
    if (!reuseWhitelist || reuseSubmitting) return;
    setReuseSubmitting(true);
    setReuseError(null);
    try {
      await reuseWhitelist.onReuseHosts(reusableHosts);
      setReuseOpen(false);
    } catch (err) {
      setReuseError(err instanceof Error ? err.message : String(err));
    } finally {
      setReuseSubmitting(false);
    }
  };

  return (
    <div class="plugin-whitelist-section" id={`${idPrefix}-whitelist-section`}>
      <div class="plugin-section-header">
        <h4 class="plugin-section-title">
          {title ?? t("mrUnifiedWhitelistTitle")}
        </h4>
        {hasReusableHosts && (
          <button
            type="button"
            class="btn btn-sm"
            id={`btn-${idPrefix}-reuse-coderabbit`}
            disabled={disabled || saving}
            onClick={() => {
              setReuseError(null);
              setReuseOpen(true);
            }}
          >
            {t("whitelistReuseCodeRabbitBtn", { count: reusableHosts.length })}
          </button>
        )}
      </div>

      <div
        class="notice error plugin-whitelist-risk-banner"
        id={`${idPrefix}-whitelist-risk-banner`}
        role="note"
      >
        <span>{t("whitelistRiskBanner", { service: serviceName })}</span>
      </div>

      {allowedHosts.length === 0 ? (
        <div class="plugin-whitelist-empty" id={`${idPrefix}-whitelist-empty`}>
          {t("whitelistEmpty", { service: serviceName })}
        </div>
      ) : (
        <div class="plugin-host-chips" id={`${idPrefix}-whitelist-chips`}>
          {allowedHosts.map((host) => (
            <div key={host} class="plugin-host-chip">
              <span class="mono">{host}</span>
              <button
                type="button"
                class="btn btn-sm btn-danger plugin-host-remove-btn"
                disabled={disabled || saving}
                onClick={() => void onRemoveHost(host)}
              >
                {t("pluginWhitelistRemoveBtn")}
              </button>
            </div>
          ))}
        </div>
      )}

      <div class="plugin-whitelist-add-box">
        <label class="field-label" htmlFor={`input-${idPrefix}-host`}>
          {t("pluginWhitelistInputLabel")}
        </label>
        <div class="mr-inline-add-row">
          <input
            id={`input-${idPrefix}-host`}
            type="text"
            class={`input mono ${hostInputError ? "invalid" : ""}`}
            value={hostInput}
            placeholder={t("pluginWhitelistInputPlaceholder")}
            autocomplete="off"
            spellcheck={false}
            disabled={disabled || saving}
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
            id={`btn-${idPrefix}-add-host`}
            disabled={disabled || saving}
            onClick={handleStartAddHost}
          >
            {t("pluginWhitelistAddBtn")}
          </button>
        </div>
        {hostInputError && (
          <div class="field-error" id={`${idPrefix}-host-error`}>
            {hostInputError}
          </div>
        )}
        <div class="plugin-quick-fill-row">
          <span class="field-hint">{t("pluginWhitelistQuickFillLabel")}</span>
          <button
            type="button"
            class="mr-chip mono"
            id={`btn-${idPrefix}-quickfill-github`}
            disabled={disabled || saving}
            onClick={() => {
              setHostInput("github.com");
              setHostInputError(null);
            }}
          >
            github.com
          </button>
        </div>
      </div>

      <AddHostConfirmModal
        targetHost={pendingAddHost}
        serviceName={serviceName}
        disclaimerPoints={disclaimerPoints}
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

      <ReuseWhitelistConfirmModal
        open={reuseOpen}
        targetServiceName={serviceName}
        hosts={reusableHosts}
        t={t}
        submitting={reuseSubmitting}
        error={reuseError}
        onClose={() => {
          if (!reuseSubmitting) {
            setReuseOpen(false);
            setReuseError(null);
          }
        }}
        onConfirm={handleConfirmReuse}
      />
    </div>
  );
}
