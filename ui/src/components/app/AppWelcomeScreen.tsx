/** @jsxImportSource preact */
import type { TranslateFn } from "../../types";

interface AppWelcomeScreenProps {
  mode: "loading" | "error" | "init";
  t: TranslateFn;
  version: string;
  homeDir: string;
  configPath: string;
  loadError: string | null;
  initError: string | null;
  initializing: boolean;
  onRetryLoad: () => void;
  onInit: () => void;
}

export function AppWelcomeScreen({
  mode,
  t,
  version,
  homeDir,
  configPath,
  loadError,
  initError,
  initializing,
  onRetryLoad,
  onInit,
}: AppWelcomeScreenProps) {
  if (mode === "loading") {
    return (
      <div class="center-screen">
        <div class="welcome-card">
          <p style={{ margin: 0, color: "var(--text-secondary)" }}>{t("loadingState")}</p>
        </div>
      </div>
    );
  }

  if (mode === "error") {
    return (
      <div class="center-screen">
        <div class="welcome-card">
          <h2 class="welcome-title" style={{ marginTop: 0 }}>{t("connectFailed")}</h2>
          <div class="notice error" style={{ margin: "12px 0 18px" }}>{loadError}</div>
          <button type="button" id="btn-retry-load" class="btn btn-primary" onClick={onRetryLoad}>
            {t("retryConnect")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="center-screen">
      <div class="welcome-card">
        <div class="brand-row">
          <div class="brand-title">
            <img class="brand-logo" src="/favicon.png" alt="OpenBaton" />
            {t("brandCenter")}
          </div>
          <span class="version-pill mono">v{version}</span>
        </div>
        <h1 class="welcome-title">{t("welcomeTitle")}</h1>
        <p class="welcome-desc">{t("welcomeDesc", { dir: homeDir || "~/.baton" })}</p>
        <ul class="welcome-list">
          <li>{t("welcomeItem1")}</li>
          <li>{t("welcomeItem2", { path: configPath || "~/.baton/config.toml" })}</li>
          <li>{t("welcomeItem3")}</li>
        </ul>
        {initError && <div class="notice error" style={{ marginBottom: "14px" }}>{initError}</div>}
        <button
          id="btn-init"
          type="button"
          class="btn btn-primary"
          disabled={initializing}
          onClick={onInit}
        >
          {initializing ? t("initializing") : t("initBaton")}
        </button>
      </div>
    </div>
  );
}
