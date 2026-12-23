import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  connectBatonEvents,
  discoverModels,
  fetchPlugins,
  fetchProviders,
  fetchState,
  initBaton,
  saveUiPrefs,
} from "../../api";
import { useSelfUpdate } from "../../hooks/useSelfUpdate";
import { createTranslator } from "../../i18n";
import {
  ALLOWED_PAGE_SIZES,
  ALLOWED_REFRESH_SECS,
  type ApiProviderStatus,
  type BannerState,
  type BannerType,
  type BootstrapConfig,
  type CodeRabbitPluginStatus,
  type ModelCatalogState,
  type PluginJobSseEvent,
  type SseStatus,
  type SubagentProbeState,
  type SubagentTestEventPayload,
  type UiAdapterSummary,
  type UiDraftConfig,
  type UiLang,
  type UiStatePayload,
  type UiTheme,
} from "../../types";
import { readMrViewPrefs } from "../mr/viewPrefs";
import { normalizeProvidersCollection } from "../ProvidersView";
import {
  normalizeCliProfile,
  normalizeConfigForUi,
  prepareCliProxyRequest,
} from "../WorkspaceView";

const LANG_STORAGE_KEY = "openbaton_ui_lang";
const THEME_STORAGE_KEY = "openbaton.ui.theme";
const ACTIVE_TAB_STORAGE_KEY = "openbaton.ui.activeTab";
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

function normalizeTabAlias(raw: string): string {
  const trimmed = raw.trim();
  switch (trimmed.toLowerCase()) {
    case "mr":
      return "__mr__";
    case "providers":
      return "__providers__";
    case "plugins":
      return "__plugins__";
    case "traces":
    case "trace":
      return "__traces__";
    case "insights":
      return "__insights__";
    case "settings":
    case "__global_proxy__":
      return "__settings__";
    case "about":
      return "__about__";
    default:
      return trimmed;
  }
}

function readBootstrap(): BootstrapConfig {
  const raw = window.__BATON_BOOTSTRAP__ || {};
  const rawInitialTab =
    typeof raw.initialTab === "string" && raw.initialTab.trim()
      ? raw.initialTab
      : typeof raw.activeTab === "string"
        ? raw.activeTab
        : "";
  const initialTab = rawInitialTab ? normalizeTabAlias(rawInitialTab) : "";
  return {
    token: typeof raw.token === "string" ? raw.token : "",
    version: typeof raw.version === "string" ? raw.version : "",
    lang: raw.lang === "zh-CN" || raw.lang === "en" ? raw.lang : "",
    theme: raw.theme === "light" || raw.theme === "dark" || raw.theme === "system" ? raw.theme : "system",
    insightsRefreshSec: typeof raw.insightsRefreshSec === "number" ? raw.insightsRefreshSec : 0,
    insightsPageSize: typeof raw.insightsPageSize === "number" ? raw.insightsPageSize : 10,
    activeTab: initialTab,
    initialTab,
    webInspector: Boolean(raw.webInspector),
    initialMrUrl: typeof raw.initialMrUrl === "string" ? raw.initialMrUrl.trim() : "",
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

function syncWebInspector(enabled: boolean): void {
  try {
    window.webkit?.messageHandlers?.openbatonInspector?.postMessage(Boolean(enabled));
  } catch {
    // ignore outside macOS WKWebView
  }
}

export function useBatonAppState() {
  const bootstrap = useMemo(() => readBootstrap(), []);
  const token = bootstrap.token;
  const initialStoredTab = useMemo(
    () => normalizeTabAlias(bootstrap.initialTab || bootstrap.activeTab || readStorage(ACTIVE_TAB_STORAGE_KEY)),
    [bootstrap],
  );

  const [lang, setLangState] = useState<UiLang>(() => detectInitialLang(bootstrap));
  const [theme, setThemeState] = useState<UiTheme>(() => detectInitialTheme(bootstrap));
  const [insightsRefreshSec, setInsightsRefreshSec] = useState<number>(() =>
    (ALLOWED_REFRESH_SECS as readonly number[]).includes(Number(bootstrap.insightsRefreshSec))
      ? Number(bootstrap.insightsRefreshSec)
      : 0,
  );
  const [insightsPageSize, setInsightsPageSize] = useState<number>(() =>
    (ALLOWED_PAGE_SIZES as readonly number[]).includes(Number(bootstrap.insightsPageSize))
      ? Number(bootstrap.insightsPageSize)
      : 10,
  );
  const [webInspector, setWebInspector] = useState<boolean>(() => Boolean(bootstrap.webInspector));
  const [activeTab, setActiveTab] = useState<string>(() =>
    initialStoredTab === "__global_proxy__" ? "__settings__" : initialStoredTab,
  );
  const [hasOpenedMrTab, setHasOpenedMrTab] = useState<boolean>(() => activeTab === "__mr__");
  useEffect(() => {
    if (activeTab === "__mr__") {
      setHasOpenedMrTab(true);
    }
  }, [activeTab]);
  const [mrSidebarCollapsed, setMrSidebarCollapsed] = useState<boolean>(
    () => readMrViewPrefs().mainSidebarCollapsed,
  );
  const [pendingTab, setPendingTab] = useState<string | null>(null);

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
  const [codeRabbitStatus, setCodeRabbitStatus] = useState<CodeRabbitPluginStatus | null>(null);
  const [pluginJobEvent, setPluginJobEvent] = useState<PluginJobSseEvent | null>(null);
  const [providersList, setProvidersList] = useState<ApiProviderStatus[]>([]);
  const [mrSettingsOpenSeq] = useState<number>(0);

  const selfUpdate = useSelfUpdate(token, initialized);
  const { handleUpdateSseEvent } = selfUpdate;

  const t = useMemo(() => createTranslator(lang), [lang]);
  const tRef = useRef(t);
  tRef.current = t;
  const bannerTimerRef = useRef<number | null>(null);
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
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
    document.title = "OpenBaton";
  }, [lang]);

  useEffect(() => {
    const mq = window.matchMedia?.("(prefers-color-scheme: dark)");
    const sync = () => applyThemeToDom(theme, Boolean(mq?.matches));
    sync();
    if (!mq?.addEventListener) return;
    mq.addEventListener("change", sync);
    return () => mq.removeEventListener("change", sync);
  }, [theme]);

  useEffect(() => {
    syncWebInspector(webInspector);
  }, [webInspector]);

  const persistTab = useCallback(
    (nextTab: string) => {
      if (!nextTab) return;
      writeStorage(ACTIVE_TAB_STORAGE_KEY, nextTab);
      saveUiPrefs(token, { lastActiveTab: nextTab }).catch(() => {});
    },
    [token],
  );

  const loadCliModels = useCallback(
    (
      cliId: string,
      opts: {
        force?: boolean;
        nextDraft?: UiDraftConfig;
        nextSaved?: UiDraftConfig;
        nextAdapters?: UiAdapterSummary[];
      } = {},
    ) => {
      const adapterList = opts.nextAdapters || adaptersRef.current;
      if (!cliId || !adapterList.some((a) => a.id === cliId)) return;
      const existing = modelsRef.current[cliId];
      if (existing?.loading) return;
      if (!opts.force && existing && (existing.fetchedAt || existing.error)) return;

      const draft = opts.nextDraft || draftRef.current;
      const saved = opts.nextSaved || savedRef.current;
      const profile = draft?.cli[cliId] || (opts.force ? normalizeCliProfile({}) : undefined);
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
      if (typeof payload.uiPrefs?.webInspector === "boolean") setWebInspector(payload.uiPrefs.webInspector);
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

      const rawTab = activeTabRef.current || payload.uiPrefs?.lastActiveTab?.trim() || "";
      const candidate = normalizeTabAlias(rawTab);
      const resolvedTab =
        candidate === "__insights__" ||
        candidate === "__traces__" ||
        candidate === "__mr__" ||
        candidate === "__providers__" ||
        candidate === "__plugins__" ||
        candidate === "__settings__" ||
        candidate === "__about__" ||
        nextAdapters.some((a) => a.id === candidate)
          ? candidate
          : nextAdapters[0]?.id || "__settings__";
      setActiveTab(resolvedTab);

      if (
        payload.initialized &&
        resolvedTab !== "__insights__" &&
        resolvedTab !== "__traces__" &&
        resolvedTab !== "__mr__" &&
        resolvedTab !== "__providers__" &&
        resolvedTab !== "__plugins__" &&
        resolvedTab !== "__settings__" &&
        resolvedTab !== "__about__"
      ) {
        loadCliModels(resolvedTab, { nextDraft: normalized, nextSaved: normalized, nextAdapters });
      }
      if (payload.initialized) {
        void fetchPlugins(token)
          .then((res) => setCodeRabbitStatus(res.plugins.coderabbit))
          .catch(() => {});
        void fetchProviders(token)
          .then((res) => setProvidersList(normalizeProvidersCollection(res.providers)))
          .catch(() => {});
      }
    },
    [bootstrap.version, loadCliModels, token],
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
            message: raw.message || tRef.current(ceilingReached ? "probeCompletedCeiling" : "probeCompletedLimit", { capacity: capacity ?? "" }),
          },
        }));
      } else if (status === "cancelled" || status === "aborted") {
        setProbeByCli((prev) => ({ ...prev, [cli]: { status: "cancelled", message: raw.message || tRef.current("probeCancelled") } }));
      } else if (status === "failed" || status === "error") {
        setProbeByCli((prev) => ({ ...prev, [cli]: { status: "failed", message: raw.error || raw.message || tRef.current("probeFailed") } }));
      } else {
        setProbeByCli((prev) => ({
          ...prev,
          [cli]: {
            status: "running",
            message: raw.message || (typeof raw.current === "number" ? tRef.current("probeRunningCurrent", { current: raw.current }) : tRef.current("probeRunning")),
          },
        }));
      }
    },
    [],
  );

  const handlePluginJobEvent = useCallback(
    (event: PluginJobSseEvent) => {
      setPluginJobEvent(event);
      if (event.plugin) {
        setCodeRabbitStatus(event.plugin);
      } else if (event.type === "done") {
        void fetchPlugins(token)
          .then((res) => setCodeRabbitStatus(res.plugins.coderabbit))
          .catch(() => {});
      }
    },
    [token],
  );

  const loadInitialStateRef = useRef(loadInitialState);
  loadInitialStateRef.current = loadInitialState;

  useEffect(() => {
    const closeSse = connectBatonEvents(token, {
      onStatusChange: setSseStatus,
      onSubagentTest: handleSubagentEvent,
      onUpdate: handleUpdateSseEvent,
      onPluginJob: handlePluginJobEvent,
    });
    void loadInitialStateRef.current();
    return () => {
      closeSse();
      clearBannerTimer();
    };
  }, [token, handleSubagentEvent, handleUpdateSseEvent, handlePluginJobEvent, clearBannerTimer]);

  const handleInitBaton = useCallback(async () => {
    setInitializing(true);
    setInitError(null);
    try {
      applyServerState(await initBaton(token));
      showBanner("success", tRef.current("initDoneBanner"));
    } catch (err) {
      setInitError(err instanceof Error ? err.message : String(err));
    } finally {
      setInitializing(false);
    }
  }, [token, applyServerState, showBanner]);

  const handleThemeChange = (nextTheme: UiTheme) => {
    setThemeState(nextTheme);
    writeStorage(THEME_STORAGE_KEY, nextTheme);
    saveUiPrefs(token, { theme: nextTheme }).catch(() => {});
  };

  const handleLangChange = (nextLang: UiLang) => {
    setLangState(nextLang);
    writeStorage(LANG_STORAGE_KEY, nextLang);
    saveUiPrefs(token, { lang: nextLang }).catch(() => {});
  };

  const handleWebInspectorChange = (enabled: boolean) => {
    setWebInspector(enabled);
    saveUiPrefs(token, { webInspector: enabled }).catch(() => {});
  };

  const commitSelectTab = useCallback(
    (tab: string) => {
      setActiveTab(tab);
      persistTab(tab);
      if (
        tab !== "__insights__" &&
        tab !== "__traces__" &&
        tab !== "__mr__" &&
        tab !== "__providers__" &&
        tab !== "__plugins__" &&
        tab !== "__settings__" &&
        tab !== "__about__"
      ) {
        loadCliModels(tab);
      }
    },
    [persistTab, loadCliModels],
  );

  return {
    bootstrap,
    token,
    lang,
    theme,
    insightsRefreshSec,
    setInsightsRefreshSec,
    insightsPageSize,
    setInsightsPageSize,
    webInspector,
    activeTab,
    hasOpenedMrTab,
    mrSidebarCollapsed,
    setMrSidebarCollapsed,
    pendingTab,
    setPendingTab,
    loading,
    initializing,
    saving,
    setSaving,
    loadError,
    initError,
    banner,
    initialized,
    version,
    homeDir,
    configPath,
    setConfigPath,
    adapters,
    savedConfig,
    setSavedConfig,
    draftConfig,
    setDraftConfig,
    sseStatus,
    modelsByCli,
    probeByCli,
    setProbeByCli,
    codeRabbitStatus,
    setCodeRabbitStatus,
    pluginJobEvent,
    providersList,
    setProvidersList,
    mrSettingsOpenSeq,
    selfUpdate,
    t,
    activeTabRef,
    draftRef,
    savedRef,
    adaptersRef,
    showBanner,
    dismissBanner,
    loadCliModels,
    applyServerState,
    loadInitialState,
    handleInitBaton,
    handleThemeChange,
    handleLangChange,
    handleWebInspectorChange,
    commitSelectTab,
  };
}
