import { useEffect, useState } from "preact/hooks";
import { fetchAbout, openConfigDir } from "../api";
import type { AboutInfo, BannerType, TranslateFn, UiLang } from "../types";

export interface AboutViewProps {
  token: string;
  lang: UiLang;
  version: string;
  t: TranslateFn;
  onBanner?: (type: BannerType, text: string) => void;
}

function platformLabel(platform: string, arch: string): string {
  const os = platform === "darwin" ? "macOS" : platform === "win32" ? "Windows" : platform === "linux" ? "Linux" : platform;
  return `${os} ${arch}`;
}

export function AboutView({ token, lang, version, t, onBanner }: AboutViewProps) {
  const [info, setInfo] = useState<AboutInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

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
  const updateCmd = "npm i -g @zhouliuya/openbaton@latest && baton update";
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
        <div class="card-header">
          <h3 class="card-title">{t("aboutMaintTitle")}</h3>
          <div class="card-subtitle">{t("aboutMaintSubtitle")}</div>
        </div>
        <div class="about-rows">
          <div class="about-row">
            <span class="about-row-label">{t("aboutUpdateCmd")}</span>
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
