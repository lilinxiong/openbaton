/** @jsxImportSource preact */
import type { HostAuthSessionSummary, MrPlatform, TranslateFn } from "../../../types";

export interface HostsAndWorkspaceSectionProps {
  t: TranslateFn;
  workspaceDirs: string[];
  newWorkspaceDir: string;
  pickingDir: boolean;
  dirPickNotice: string | null;
  sessions: HostAuthSessionSummary[];
  authInput: string;
  authPlatform: MrPlatform;
  authTokenValue: string;
  authBusy: boolean;
  authNotice: { type: "success" | "error"; text: string } | null;
  hasNativeBridge: boolean;
  onNewWorkspaceDirChange: (next: string) => void;
  onAddWorkspaceDir: () => void;
  onPickWorkspaceDir: () => void;
  onRemoveWorkspaceDir: (dir: string) => void;
  onDismissAuthNotice: () => void;
  onClearSession: (host: string) => void;
  onAuthPlatformChange: (platform: MrPlatform) => void;
  onAuthInputChange: (next: string) => void;
  onAuthTokenValueChange: (next: string) => void;
  onOpenNativeLogin: () => void;
  onSaveManualToken: () => void;
}

export function HostsAndWorkspaceSection({
  t,
  workspaceDirs,
  newWorkspaceDir,
  pickingDir,
  dirPickNotice,
  sessions,
  authInput,
  authPlatform,
  authTokenValue,
  authBusy,
  authNotice,
  hasNativeBridge,
  onNewWorkspaceDirChange,
  onAddWorkspaceDir,
  onPickWorkspaceDir,
  onRemoveWorkspaceDir,
  onDismissAuthNotice,
  onClearSession,
  onAuthPlatformChange,
  onAuthInputChange,
  onAuthTokenValueChange,
  onOpenNativeLogin,
  onSaveManualToken,
}: HostsAndWorkspaceSectionProps) {
  return (
    <>
      <div class="card">
        <div class="card-header">
          <h3 class="card-title">{t("mrExecutionSection")}</h3>
        </div>
        <div class="form-grid">
          <div class="field full">
            <label class="field-label">{t("mrWorkspaceDirsLabel")}</label>
            <div class="field-hint">{t("mrWorkspaceDirsHint")}</div>
            <div class="mr-inline-add-row">
              <input
                type="text"
                class="input mono"
                value={newWorkspaceDir}
                placeholder={t("mrWorkspaceDirPlaceholder")}
                onInput={(e) => onNewWorkspaceDirChange((e.currentTarget as HTMLInputElement).value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    onAddWorkspaceDir();
                  }
                }}
              />
              <button type="button" class="btn" onClick={onAddWorkspaceDir}>
                {t("mrAddDirBtn")}
              </button>
              <button
                type="button"
                id="btn-mr-pick-workspace-dir"
                class="btn"
                disabled={pickingDir}
                onClick={onPickWorkspaceDir}
              >
                {pickingDir && <span class="mr-mini-spinner" aria-hidden="true" />}
                <span>{pickingDir ? t("mrPickingDirBtn") : t("mrPickDirBtn")}</span>
              </button>
            </div>
            {dirPickNotice && (
              <div class="notice warning" style={{ marginTop: "8px" }}>
                <span>{dirPickNotice}</span>
              </div>
            )}
            {workspaceDirs.length > 0 && (
              <div class="mr-dir-list">
                {workspaceDirs.map((dir) => (
                  <div key={dir} class="mr-dir-item">
                    <span class="mono">{dir}</span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => onRemoveWorkspaceDir(dir)}
                    >
                      {t("mrRemoveDirBtn")}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h3 class="card-title">{t("mrAuthSessionsSection")}</h3>
            <div class="card-subtitle">{t("mrAuthSessionsHint")}</div>
          </div>
        </div>

        {authNotice && (
          <div class={`notice ${authNotice.type}`} style={{ marginBottom: "12px" }}>
            <span>{authNotice.text}</span>
            <button type="button" class="btn btn-sm" onClick={onDismissAuthNotice}>
              {t("dismiss")}
            </button>
          </div>
        )}

        {sessions.length === 0 ? (
          <div class="field-hint" style={{ marginBottom: "12px" }}>
            {t("mrAuthNone")}
          </div>
        ) : (
          <div class="mr-session-list">
            {sessions.map((s) => (
              <div key={s.host} class="mr-session-row">
                <div class="mr-session-info">
                  <strong class="mono">{s.host}</strong>
                  {s.platform && <span class="badge">{s.platform}</span>}
                  {s.hasCookies && (
                    <span class="badge enabled">
                      {t("mrAuthCookiesBadge", { count: s.cookieCount })}
                    </span>
                  )}
                  {s.hasToken && <span class="badge custom">{t("mrAuthTokenBadge")}</span>}
                </div>
                <button
                  type="button"
                  class="btn btn-sm btn-danger"
                  disabled={authBusy}
                  onClick={() => onClearSession(s.host)}
                >
                  {t("mrClearAuthBtn")}
                </button>
              </div>
            ))}
          </div>
        )}

        <div class="mr-auth-connect-box">
          <div class="mr-inline-add-row">
            <select
              class="select mr-auth-platform-select"
              value={authPlatform}
              onChange={(e) =>
                onAuthPlatformChange((e.currentTarget as HTMLSelectElement).value as MrPlatform)
              }
            >
              <option value="gitlab">GitLab</option>
              <option value="github">GitHub</option>
            </select>
            <input
              type="text"
              class="input mono"
              value={authInput}
              placeholder={
                hasNativeBridge ? t("mrAuthUrlPlaceholder") : t("mrAuthHostPlaceholder")
              }
              onInput={(e) => onAuthInputChange((e.currentTarget as HTMLInputElement).value)}
            />
            {hasNativeBridge && (
              <button
                type="button"
                class="btn btn-primary"
                disabled={authBusy || !authInput.trim()}
                onClick={onOpenNativeLogin}
              >
                {t("mrOpenNativeLoginBtn")}
              </button>
            )}
          </div>

          <div class="mr-inline-add-row" style={{ marginTop: "8px" }}>
            <input
              type="password"
              autocomplete="off"
              class="input mono"
              value={authTokenValue}
              placeholder={t("mrAuthTokenInputPlaceholder")}
              onInput={(e) => onAuthTokenValueChange((e.currentTarget as HTMLInputElement).value)}
            />
            <button
              type="button"
              class="btn btn-primary"
              disabled={authBusy || !authInput.trim() || !authTokenValue.trim()}
              onClick={onSaveManualToken}
            >
              {t("mrSaveTokenBtn")}
            </button>
          </div>
        </div>
      </div>
    </>
  );
}
