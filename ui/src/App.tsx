import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  connectBatonEvents,
  discoverModels,
  fetchState,
  initBaton,
  saveConfig,
  saveUiPrefs,
} from "./api";
import InsightsView from "./components/InsightsView";
import WorkspaceView, {
  isDraftDirty,
  normalizeConfigForUi,
  prepareCliProxyRequest,
  serializeConfigForSave,
  validateDraftConfig,
} from "./components/WorkspaceView";
import { createTranslator } from "./i18n";
import type {
  BannerState,
  BannerType,
  BootstrapConfig,
  MainTab,
  ModelCatalogState,
  SseStatus,
  SubagentProbeState,
  SubagentTestEventPayload,
  UiAdapterSummary,
  UiDraftConfig,
  UiLang,
  UiStatePayload,
  UiTheme,
} from "./types";

const LANG_STORAGE_KEY = "openbaton_ui_lang";
const THEME_STORAGE_KEY = "openbaton.ui.theme";
const ACTIVE_TAB_STORAGE_KEY = "openbaton.ui.activeTab";
const ALLOWED_REFRESH_SECS = [0, 15, 30, 60, 300];
const ALLOWED_PAGE_SIZES = [5, 10, 20, 50];
const BANNER_AUTO_DISMISS_MS = 3800;

function readStorage(key: string): string {
  try {
    return window.localStorage.getItem(key) || "";
  } catch {
    return "";
  }
}

function writeStorage(key: string, value: string): void {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    // ignore storage access errors
  }
}

function readBootstrap(): BootstrapConfig {
  const raw = window.__BATON_BOOTSTRAP__ || {};
  return {
    token: typeof raw.token === "string" ? raw.token : "",
    version: typeof raw.version === "string" ? raw.version : "",
    lang: raw.lang === "zh-CN" || raw.lang === "en" ? raw.lang : "",
    theme: raw.theme === "light" || raw.theme === "dark" || raw.theme === "system" ? raw.theme : "system",
    insightsRefreshSec: typeof raw.insightsRefreshSec === "number" ? raw.insightsRefreshSec : 0,
    insightsPageSize: typeof raw.insightsPageSize === "number" ? raw.insightsPageSize : 10,
    activeTab: typeof raw.activeTab === "string" ? raw.activeTab : "",
  };
}

function detectInitialLang(bootstrap: BootstrapConfig): UiLang {
  if (bootstrap.lang === "zh-CN" || bootstrap.lang === "en") return bootstrap.lang;
  const saved = readStorage(LANG_STORAGE_KEY);
  if (saved === "zh-CN" || saved === "en") return saved;
  return String(navigator.language || "").toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function detectInitialTheme(bootstrap: BootstrapConfig): UiTheme {
  if (bootstrap.theme === "light" || bootstrap.theme === "dark" || bootstrap.theme === "system") return bootstrap.theme;
  const saved = readStorage(THEME_STORAGE_KEY);
  return saved === "light" || saved === "dark" || saved === "system" ? saved : "system";
}

function applyThemeToDom(theme: UiTheme, systemDark: boolean): void {
  const safe: UiTheme = theme === "light" || theme === "dark" ? theme : "system";
  document.documentElement.setAttribute("data-theme", safe);
  document.documentElement.setAttribute("data-system-theme", systemDark ? "dark" : "light");
  try {
    window.webkit?.messageHandlers?.openbatonTheme?.postMessage(safe);
  } catch {
    // ignore outside macOS WKWebView
  }
}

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

export default function App() {
  const bootstrap = useMemo(() => readBootstrap(), []);
  const token = bootstrap.token;
  const initialStoredTab = useMemo(
    () => (bootstrap.activeTab || readStorage(ACTIVE_TAB_STORAGE_KEY)).trim(),
    [bootstrap],
  );

  const [lang, setLangState] = useState<UiLang>(() => detectInitialLang(bootstrap));
  const [theme, setThemeState] = useState<UiTheme>(() => detectInitialTheme(bootstrap));
  const [insightsRefreshSec, setInsightsRefreshSec] = useState<number>(() =>
    ALLOWED_REFRESH_SECS.includes(Number(bootstrap.insightsRefreshSec)) ? Number(bootstrap.insightsRefreshSec) : 0,
  );
  const [insightsPageSize, setInsightsPageSize] = useState<number>(() =>
    ALLOWED_PAGE_SIZES.includes(Number(bootstrap.insightsPageSize)) ? Number(bootstrap.insightsPageSize) : 10,
  );
  const [mainTab, setMainTab] = useState<MainTab>(() => (initialStoredTab === "__insights__" ? "insights" : "workspace"));
  const [workspaceTab, setWorkspaceTab] = useState<string>(() =>
    initialStoredTab && initialStoredTab !== "__insights__" ? initialStoredTab : "",
  );

  const [loading, setLoading] = useState(true);
  const [initializing, setInitializing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const [banner, setBannerState] = useState<BannerState | null>(null);

  const [initialized, setInitialized] = useState(false);
  const [version, setVersion] = useState(bootstrap.version);
  const [homeDir, setHomeDir] = useState("");
  const [configPath, setConfigPath] = useState("");
  const [adapters, setAdapters] = useState<UiAdapterSummary[]>([]);
  const [savedConfig, setSavedConfig] = useState<UiDraftConfig | null>(null);
  const [draftConfig, setDraftConfig] = useState<UiDraftConfig | null>(null);
  const [sseStatus, setSseStatus] = useState<SseStatus>("connecting");
  const [modelsByCli, setModelsByCli] = useState<Record<string, ModelCatalogState>>({});
  const [probeByCli, setProbeByCli] = useState<Record<string, SubagentProbeState>>({});

  const t = useMemo(() => createTranslator(lang), [lang]);
  const bannerTimerRef = useRef<number | null>(null);
  const modelsRef = useRef(modelsByCli);
  modelsRef.current = modelsByCli;
  const draftRef = useRef(draftConfig);
  draftRef.current = draftConfig;
  const savedRef = useRef(savedConfig);
  savedRef.current = savedConfig;
  const adaptersRef = useRef(adapters);
  adaptersRef.current = adapters;

  const clearBannerTimer = useCallback(() => {
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
    }
  }, []);

  const showBanner = useCallback(
    (type: BannerType, text: string) => {
      clearBannerTimer();
      setBannerState({ type, text });
      if (type === "success" || type === "info") {
        bannerTimerRef.current = window.setTimeout(() => {
          bannerTimerRef.current = null;
          setBannerState(null);
        }, BANNER_AUTO_DISMISS_MS);
      }
    },
    [clearBannerTimer],
  );

  const dismissBanner = useCallback(() => {
    clearBannerTimer();
    setBannerState(null);
  }, [clearBannerTimer]);

  useEffect(() => {
    document.documentElement.lang = lang;
    document.title = t("pageTitle", { version });
  }, [lang, version, t]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const sync = () => applyThemeToDom(theme, Boolean(mq?.matches));
    sync();
    if (!mq?.addEventListener) return;
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [theme]);

  const persistTab = useCallback(
    (nextTab: string) => {
      if (!nextTab) return;
      writeStorage(ACTIVE_TAB_STORAGE_KEY, nextTab);
      saveUiPrefs(token, { lastActiveTab: nextTab }).catch(() => {});
    },
    [token],
  );

  const ensureModelsLoaded = useCallback(
    (cliId: string, nextDraft?: UiDraftConfig, nextSaved?: UiDraftConfig, nextAdapters?: UiAdapterSummary[]) => {
      const adapterList = nextAdapters || adaptersRef.current;
      if (!cliId || !adapterList.some((a) => a.id === cliId)) return;
      const existing = modelsRef.current[cliId];
      if (existing && (existing.loading || existing.fetchedAt || existing.error)) return;

      const draft = nextDraft || draftRef.current;
      const saved = nextSaved || savedRef.current;
      const profile = draft?.cli[cliId];
      if (!draft || !profile) return;

      const { error: validationError, body } = prepareCliProxyRequest(cliId, profile, draft, saved, t);
      if (validationError || !body) {
        setModelsByCli((prev) => ({
          ...prev,
          [cliId]: {
            loading: false,
            version: prev[cliId]?.version ?? null,
            models: prev[cliId]?.models ?? [],
            error: validationError,
            fetchedAt: prev[cliId]?.fetchedAt ?? null,
          },
        }));
        return;
      }

      setModelsByCli((prev) => ({
        ...prev,
        [cliId]: {
          loading: true,
          version: prev[cliId]?.version ?? null,
          models: prev[cliId]?.models ?? [],
          error: null,
          fetchedAt: prev[cliId]?.fetchedAt ?? null,
        },
      }));

      discoverModels(token, cliId, body)
        .then((res) =>
          setModelsByCli((prev) => ({
            ...prev,
            [cliId]: {
              loading: false,
              version: res.version || null,
              models: Array.isArray(res.models) ? res.models : [],
              error: null,
              fetchedAt: res.fetchedAt || new Date().toISOString(),
            },
          })),
        )
        .catch((err) =>
          setModelsByCli((prev) => ({
            ...prev,
            [cliId]: {
              loading: false,
              version: prev[cliId]?.version ?? null,
              models: prev[cliId]?.models ?? [],
              error: err instanceof Error ? err.message : String(err),
              fetchedAt: prev[cliId]?.fetchedAt ?? null,
            },
          })),
        );
    },
    [token, t],
  );

  const applyServerState = useCallback(
    (payload: UiStatePayload) => {
      setInitialized(Boolean(payload.initialized));
      if (payload.uiPrefs?.lang === "zh-CN" || payload.uiPrefs?.lang === "en") setLangState(payload.uiPrefs.lang);
      if (payload.uiPrefs?.theme === "system" || payload.uiPrefs?.theme === "light" || payload.uiPrefs?.theme === "dark") {
        setThemeState(payload.uiPrefs.theme);
      }
      if (typeof payload.uiPrefs?.insightsRefreshSec === "number") setInsightsRefreshSec(payload.uiPrefs.insightsRefreshSec);
      if (typeof payload.uiPrefs?.insightsPageSize === "number") setInsightsPageSize(payload.uiPrefs.insightsPageSize);
      setVersion(payload.version || bootstrap.version);
      setHomeDir(payload.homeDir || "");
      setConfigPath(payload.configPath || "");
      const nextAdapters = Array.isArray(payload.adapters) ? payload.adapters : [];
      setAdapters(nextAdapters);

      if (payload.modelCatalogCache && typeof payload.modelCatalogCache === "object") {
        setModelsByCli((prev) => {
          const updated = { ...prev };
          for (const [cliId, entry] of Object.entries(payload.modelCatalogCache)) {
            if (!entry || !Array.isArray(entry.models) || !entry.fetchedAt) continue;
            const existing = updated[cliId];
            if (existing && (existing.loading || existing.fetchedAt)) continue;
            updated[cliId] = { loading: false, version: entry.version || null, models: entry.models, error: null, fetchedAt: entry.fetchedAt };
          }
          return updated;
        });
      }

      const normalized = normalizeConfigForUi(payload.config, nextAdapters);
      setSavedConfig(structuredClone(normalized));
      setDraftConfig(structuredClone(normalized));

      const prefTab = payload.uiPrefs?.lastActiveTab?.trim() || initialStoredTab;
      setMainTab(prefTab === "__insights__" ? "insights" : "workspace");
      const resolvedWsTab =
        prefTab === "__global_proxy__" || prefTab === "__settings__"
          ? "__global_proxy__"
          : nextAdapters.some((a) => a.id === prefTab)
            ? prefTab
            : nextAdapters[0]?.id || "__global_proxy__";
      setWorkspaceTab(resolvedWsTab);

      if (payload.initialized && prefTab !== "__insights__" && resolvedWsTab !== "__global_proxy__") {
        ensureModelsLoaded(resolvedWsTab, normalized, normalized, nextAdapters);
      }
    },
    [bootstrap.version, ensureModelsLoaded, initialStoredTab],
  );

  const loadInitialState = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      applyServerState(await fetchState(token));
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [token, applyServerState]);

  const handleSubagentEvent = useCallback(
    (raw: SubagentTestEventPayload) => {
      const cli = raw.cli || raw.adapter_id;
      if (!cli) return;
      const status = String(raw.status || raw.state || "running").toLowerCase();
      if (status === "completed" || status === "done" || status === "succeeded") {
        const capacity = typeof raw.capacity === "number" && Number.isInteger(raw.capacity) ? raw.capacity : undefined;
        const ceilingReached = Boolean(raw.ceiling_reached);
        if (capacity !== undefined && capacity >= 1 && capacity <= 20) {
          setDraftConfig((prev) =>
            prev?.cli[cli]
              ? { ...prev, cli: { ...prev.cli, [cli]: { ...prev.cli[cli], max_concurrent_subagents: capacity } } }
              : prev,
          );
        }
        setProbeByCli((prev) => ({
          ...prev,
          [cli]: {
            status: "completed",
            capacity,
            ceiling_reached: ceilingReached,
            message: raw.message || t(ceilingReached ? "probeCompletedCeiling" : "probeCompletedLimit", { capacity: capacity ?? "" }),
          },
        }));
      } else if (status === "cancelled" || status === "aborted") {
        setProbeByCli((prev) => ({ ...prev, [cli]: { status: "cancelled", message: raw.message || t("probeCancelled") } }));
      } else if (status === "failed" || status === "error") {
        setProbeByCli((prev) => ({ ...prev, [cli]: { status: "failed", message: raw.error || raw.message || t("probeFailed") } }));
      } else {
        setProbeByCli((prev) => ({
          ...prev,
          [cli]: {
            status: "running",
            message: raw.message || (typeof raw.current === "number" ? t("probeRunningCurrent", { current: raw.current }) : t("probeRunning")),
          },
        }));
      }
    },
    [t],
  );

  useEffect(() => {
    const closeSse = connectBatonEvents(token, { onStatusChange: setSseStatus, onSubagentTest: handleSubagentEvent });
    void loadInitialState();
    return () => {
      closeSse();
      clearBannerTimer();
    };
  }, [token, loadInitialState, handleSubagentEvent, clearBannerTimer]);

  const handleSaveConfig = useCallback(async () => {
    const currentDraft = draftRef.current;
    if (!currentDraft) return;
    const errors = validateDraftConfig(currentDraft, t);
    if (errors.length) {
      showBanner("error", errors[0]);
      return;
    }
    setSaving(true);
    dismissBanner();
    try {
      const payload = serializeConfigForSave(currentDraft);
      const res = await saveConfig(token, payload);
      const normalized = normalizeConfigForUi(res.config || payload, adaptersRef.current);
      setSavedConfig(structuredClone(normalized));
      setDraftConfig(structuredClone(normalized));
      if (res.configPath) setConfigPath(res.configPath);
      showBanner("success", t("savedBanner"));
    } catch (err) {
      showBanner("error", t("saveFailedBanner", { err: err instanceof Error ? err.message : String(err) }));
    } finally {
      setSaving(false);
    }
  }, [token, t, showBanner, dismissBanner]);

  const handleResetConfig = useCallback(() => {
    if (!savedRef.current) return;
    setDraftConfig(structuredClone(savedRef.current));
    showBanner("info", t("resetBanner"));
  }, [showBanner, t]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (!initialized) return;
        e.preventDefault();
        if (saving) return;
        const errors = validateDraftConfig(draftRef.current, t);
        if (errors.length) showBanner("error", errors[0]);
        else if (isDraftDirty(savedRef.current, draftRef.current)) void handleSaveConfig();
      }
    };
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (initialized && isDraftDirty(savedRef.current, draftRef.current) && !saving) {
        e.preventDefault();
        e.returnValue = "";
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("beforeunload", onBeforeUnload);
    };
  }, [initialized, saving, t, showBanner, handleSaveConfig]);

  const handleMainTabSwitch = (next: MainTab) => {
    setMainTab(next);
    if (next === "insights") persistTab("__insights__");
    else {
      const targetWs = workspaceTab || adapters[0]?.id || "__global_proxy__";
      setWorkspaceTab(targetWs);
      persistTab(targetWs);
      if (targetWs !== "__global_proxy__") ensureModelsLoaded(targetWs);
    }
  };

  const handleSelectWorkspaceTab = (tab: string) => {
    setMainTab("workspace");
    setWorkspaceTab(tab);
    persistTab(tab);
    if (tab !== "__global_proxy__") ensureModelsLoaded(tab);
  };

  if (loading) {
    return (
      <div class="center-screen">
        <div class="welcome-card">
          <p style={{ margin: 0, color: "var(--text-secondary)" }}>{t("loadingState")}</p>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div class="center-screen">
        <div class="welcome-card">
          <h2 class="welcome-title" style={{ marginTop: 0 }}>{t("connectFailed")}</h2>
          <div class="notice error" style={{ margin: "12px 0 18px" }}>{loadError}</div>
          <button type="button" class="btn btn-primary" onClick={() => void loadInitialState()}>{t("retryConnect")}</button>
        </div>
      </div>
    );
  }

  if (!initialized || !savedConfig || !draftConfig) {
    return (
      <div class="center-screen">
        <div class="welcome-card">
          <div class="brand-row">
            <div class="brand-title">
              <img class="brand-logo" src="/favicon.png" alt="OpenBaton" />
              <span>{t("brandCenter")}</span>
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
            type="button"
            class="btn btn-primary"
            disabled={initializing}
            onClick={async () => {
              setInitializing(true);
              setInitError(null);
              try {
                applyServerState(await initBaton(token));
                showBanner("success", t("initDoneBanner"));
              } catch (err) {
                setInitError(err instanceof Error ? err.message : String(err));
              } finally {
                setInitializing(false);
              }
            }}
          >
            {initializing ? t("initializing") : t("initBaton")}
          </button>
        </div>
      </div>
    );
  }

  const sseDot = sseStatus === "open" ? "on" : sseStatus === "error" ? "err" : sseStatus === "closed" ? "" : "warn";
  const sseLabel = t(
    sseStatus === "open" ? "sseOpen" : sseStatus === "error" ? "sseError" : sseStatus === "closed" ? "sseClosed" : "sseConnecting",
  );

  return (
    <div class="app-layout">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand-row">
            <div class="brand-title">
              <img class="brand-logo" src="/favicon.png" alt="OpenBaton" />
              <span>OpenBaton</span>
            </div>
            <span class="version-pill mono">v{version}</span>
            <span class="sse-status" id="sse-status"><span class={`dot ${sseDot}`} /><span>{sseLabel}</span></span>
          </div>
          <nav class="theme-segmented" aria-label={t("navOverviewSection")}>
            {(["workspace", "insights"] as const).map((tab) => (
              <button key={tab} type="button" class={`theme-seg-btn ${mainTab === tab ? "active" : ""}`} onClick={() => handleMainTabSwitch(tab)}>
                {t(tab === "workspace" ? "navWorkspace" : "navInsights")}
              </button>
            ))}
          </nav>
        </div>

        <div class="topbar-controls">
          <div class="theme-segmented" role="group" aria-label={t("themeLabel")}>
            {([["system", "themeSystem"], ["light", "themeLight"], ["dark", "themeDark"]] as const).map(([mode, labelKey]) => (
              <button
                key={mode}
                type="button"
                class={`theme-seg-btn ${theme === mode ? "active" : ""}`}
                title={t(labelKey)}
                onClick={() => {
                  setThemeState(mode);
                  writeStorage(THEME_STORAGE_KEY, mode);
                  saveUiPrefs(token, { theme: mode }).catch(() => {});
                }}
              >
                <ThemeIcon mode={mode} />
                <span>{t(labelKey)}</span>
              </button>
            ))}
          </div>
          <div class="theme-segmented" role="group" aria-label={t("languageLabel")}>
            {([["zh-CN", "langZh"], ["en", "langEn"]] as const).map(([code, labelKey]) => (
              <button
                key={code}
                type="button"
                class={`theme-seg-btn ${lang === code ? "active" : ""}`}
                onClick={() => {
                  setLangState(code);
                  writeStorage(LANG_STORAGE_KEY, code);
                  saveUiPrefs(token, { lang: code }).catch(() => {});
                }}
              >
                {t(labelKey)}
              </button>
            ))}
          </div>
        </div>
      </header>

      {banner && (
        <div style={{ padding: "12px 24px 0" }}>
          <div class={`notice ${banner.type}`}>
            <span>{banner.text}</span>
            <button type="button" class="btn btn-sm" onClick={dismissBanner}>{t("dismiss")}</button>
          </div>
        </div>
      )}

      <div class="app-body">
        {mainTab === "insights" ? (
          <main class="workspace-scroll">
            <InsightsView
              lang={lang}
              t={t}
              token={token}
              initialRefreshSec={insightsRefreshSec}
              initialPageSize={insightsPageSize}
              onPrefsChange={(patch) => {
                if (typeof patch.insightsRefreshSec === "number") setInsightsRefreshSec(patch.insightsRefreshSec);
                if (typeof patch.insightsPageSize === "number") setInsightsPageSize(patch.insightsPageSize);
                saveUiPrefs(token, patch).catch(() => {});
              }}
              onJumpToWorkspace={(host) => {
                const lower = host.toLowerCase();
                const match =
                  adapters.find((a) => a.id === host) ||
                  adapters.find((a) => a.id.toLowerCase() === lower) ||
                  adapters.find((a) => lower.includes(a.id.toLowerCase())) ||
                  adapters[0];
                handleSelectWorkspaceTab(match?.id || "__global_proxy__");
              }}
              onBanner={showBanner}
            />
          </main>
        ) : (
          <WorkspaceView
            token={token}
            lang={lang}
            t={t}
            homeDir={homeDir}
            configPath={configPath}
            adapters={adapters}
            savedConfig={savedConfig}
            draftConfig={draftConfig}
            activeTab={workspaceTab}
            modelsByCli={modelsByCli}
            probeByCli={probeByCli}
            saving={saving}
            onSelectTab={handleSelectWorkspaceTab}
            onDraftChange={(updater) => setDraftConfig((prev) => (prev ? updater(prev) : prev))}
            onModelsChange={(cliId, updater) => setModelsByCli((prev) => ({ ...prev, [cliId]: updater(prev[cliId]) }))}
            onProbeChange={(cliId, next) => setProbeByCli((prev) => ({ ...prev, [cliId]: next }))}
            onSave={handleSaveConfig}
            onReset={handleResetConfig}
            onBanner={showBanner}
          />
        )}
      </div>
    </div>
  );
}
