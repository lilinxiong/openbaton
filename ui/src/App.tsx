import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  connectBatonEvents,
  discoverModels,
  fetchPlugins,
  fetchProviders,
  fetchState,
  initBaton,
  saveConfig,
  saveUiPrefs,
} from "./api";
import { AboutView } from "./components/AboutView";
import InsightsView from "./components/InsightsView";
import { MrWorkspace } from "./components/mr/MrWorkspace";
import { readMrViewPrefs, writeMrViewPrefs } from "./components/mr/viewPrefs";
import { PluginsView } from "./components/PluginsView";
import { normalizeProvidersCollection, ProvidersView } from "./components/ProvidersView";
import { resolveTabSwitchAction, UnsavedChangesModal } from "./components/UnsavedChangesModal";
import WorkspaceView, {
  isDraftDirty,
  normalizeCliProfile,
  normalizeConfigForUi,
  prepareCliProxyRequest,
  serializeConfigForSave,
  validateDraftConfig,
} from "./components/WorkspaceView";
import { useSelfUpdate } from "./hooks/useSelfUpdate";
import { createTranslator } from "./i18n";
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
} from "./types";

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

function renderAdapterIcon(adapterId: string) {
  const id = adapterId.toLowerCase();
  if (id === "agy" || id.includes("antigravity") || id.includes("gemini")) {
    return (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
        <path
          d="M8 1.5C8.55 5.1 10.9 7.45 14.5 8C10.9 8.55 8.55 10.9 8 14.5C7.45 10.9 5.1 8.55 1.5 8C5.1 7.45 7.45 5.1 8 1.5Z"
          stroke="currentColor"
          stroke-width="1.35"
          stroke-linejoin="round"
          opacity="0.9"
        />
      </svg>
    );
  }
  if (id === "codex" || id.includes("openai")) {
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
        <rect x="3" y="4" width="18" height="16" rx="3" stroke="currentColor" stroke-width="1.9" opacity="0.88" />
        <path d="M8 9.5L11 12L8 14.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" opacity="0.9" />
        <path d="M13 14.5H16.5" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" opacity="0.9" />
      </svg>
    );
  }
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="2" y="2.75" width="12" height="10.5" rx="2" stroke="currentColor" stroke-width="1.3" opacity="0.85" />
      <path d="M5 6.4L7.1 8L5 9.6" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" />
      <path d="M8.5 9.8H11" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
    </svg>
  );
}

export default function App() {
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
  const [mrSettingsOpenSeq, setMrSettingsOpenSeq] = useState<number>(0);
  const pendingCheckUpdatesRef = useRef(false);
  const {
    updateInfo,
    updateChecking,
    updateCheckError,
    updateStarting,
    updateJob,
    updateBannerDismissed,
    restarting,
    restartError,
    handleUpdateSseEvent,
    handleCheckUpdate,
    handleApplyUpdate,
    handleRestartToApply,
    dismissUpdateBanner,
  } = useSelfUpdate(token, initialized);

  const t = useMemo(() => createTranslator(lang), [lang]);
  const tRef = useRef(t);
  tRef.current = t;
  const bannerTimerRef = useRef<number | null>(null);
  const workspaceScrollRef = useRef<HTMLElement | null>(null);
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);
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

  const handleSaveConfig = useCallback(async (): Promise<boolean> => {
    const currentDraft = draftRef.current;
    if (!currentDraft) return false;
    const errors = validateDraftConfig(currentDraft, t);
    if (errors.length) {
      showBanner("error", errors[0]);
      return false;
    }
    setSaving(true);
    dismissBanner();
    try {
      const payload = serializeConfigForSave(currentDraft);
      const res = await saveConfig(token, payload);
      const normalized = normalizeConfigForUi(res.config || payload, adaptersRef.current);
      const nextSaved = structuredClone(normalized);
      const nextDraft = structuredClone(normalized);
      savedRef.current = nextSaved;
      draftRef.current = nextDraft;
      setSavedConfig(nextSaved);
      setDraftConfig(nextDraft);
      if (res.configPath) setConfigPath(res.configPath);
      showBanner("success", t("savedBanner"));
      return true;
    } catch (err) {
      showBanner("error", t("saveFailedBanner", { err: err instanceof Error ? err.message : String(err) }));
      return false;
    } finally {
      setSaving(false);
    }
  }, [token, t, showBanner, dismissBanner]);

  const revertDraftToSaved = useCallback((): boolean => {
    if (!savedRef.current) return false;
    const reverted = structuredClone(savedRef.current);
    draftRef.current = reverted;
    setDraftConfig(reverted);
    return true;
  }, []);

  const handleResetConfig = useCallback(() => {
    if (!revertDraftToSaved()) return;
    showBanner("info", t("resetBanner"));
  }, [revertDraftToSaved, showBanner, t]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        if (
          !initialized ||
          activeTabRef.current === "__mr__" ||
          activeTabRef.current === "__providers__" ||
          activeTabRef.current === "__plugins__"
        ) {
          return;
        }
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

  useEffect(() => {
    if (workspaceScrollRef.current) {
      workspaceScrollRef.current.scrollTop = 0;
    }
  }, [activeTab]);

  const commitSelectTab = useCallback(
    (tab: string) => {
      setActiveTab(tab);
      persistTab(tab);
      if (
        tab !== "__insights__" &&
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

  const handleSelectTab = useCallback(
    (tab: string) => {
      if (pendingTab !== null) return;
      const action = resolveTabSwitchAction({
        activeTab: activeTabRef.current,
        nextTab: tab,
        dirty: isDraftDirty(savedRef.current, draftRef.current),
        saving,
      });
      if (action === "noop") return;
      if (action === "prompt") {
        modalReturnFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setPendingTab(tab);
        return;
      }
      commitSelectTab(tab);
    },
    [pendingTab, saving, commitSelectTab],
  );

  useEffect(() => {
    const onCheckUpdates = () => {
      if (initialized) {
        handleSelectTab("__about__");
        void handleCheckUpdate(true);
      } else if (loading) {
        pendingCheckUpdatesRef.current = true;
      }
    };
    window.addEventListener("openbaton:check-updates", onCheckUpdates);
    return () => {
      window.removeEventListener("openbaton:check-updates", onCheckUpdates);
    };
  }, [initialized, loading, handleSelectTab, handleCheckUpdate]);

  useEffect(() => {
    if (!pendingCheckUpdatesRef.current) return;
    if (initialized) {
      pendingCheckUpdatesRef.current = false;
      handleSelectTab("__about__");
      void handleCheckUpdate(true);
    } else if (!loading) {
      pendingCheckUpdatesRef.current = false;
    }
  }, [initialized, loading, handleSelectTab, handleCheckUpdate]);

  const handleModalSaveAndSwitch = useCallback(async () => {
    const targetTab = pendingTab;
    if (!targetTab || saving) return;
    const ok = await handleSaveConfig();
    setPendingTab(null);
    if (ok) {
      commitSelectTab(targetTab);
    }
  }, [pendingTab, saving, handleSaveConfig, commitSelectTab]);

  const handleModalDiscard = useCallback(() => {
    if (saving) return;
    const targetTab = pendingTab;
    revertDraftToSaved();
    setPendingTab(null);
    if (targetTab) {
      commitSelectTab(targetTab);
    }
  }, [saving, pendingTab, revertDraftToSaved, commitSelectTab]);

  const handleModalCancel = useCallback(() => {
    if (saving) return;
    setPendingTab(null);
  }, [saving]);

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

  const dirty = useMemo(() => isDraftDirty(savedConfig, draftConfig), [savedConfig, draftConfig]);
  const validationErrors = useMemo(() => validateDraftConfig(draftConfig, t), [draftConfig, t]);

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
          <button type="button" id="btn-retry-load" class="btn btn-primary" onClick={() => void loadInitialState()}>{t("retryConnect")}</button>
        </div>
      </div>
    );
  }

  if ((!initialized || !savedConfig || !draftConfig) && activeTab !== "__mr__") {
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
  const restartPending =
    updateJob?.status === "completed" && updateJob.result?.status === "updated";
  const hasUpdateAvailable = Boolean(updateInfo?.updateAvailable && !restartPending);

  const isMainSidebarCollapsed = activeTab === "__mr__" && mrSidebarCollapsed;
  const codeRabbitActive = Boolean(
    codeRabbitStatus?.installed && codeRabbitStatus?.config.enabled,
  );
  const pluginJobRunning =
    pluginJobEvent?.job?.status === "running" ||
    (pluginJobEvent === null && codeRabbitStatus?.job?.status === "running");

  return (
    <div class={`app-shell ${isMainSidebarCollapsed ? "sidebar-collapsed" : ""}`}>
      <aside class="sidebar" inert={pendingTab !== null} aria-hidden={pendingTab !== null ? "true" : undefined}>
        <div class="sidebar-brand">
          <div class="brand-row">
            <div class="brand-title">
              <img class="brand-logo" src="/favicon.png" alt="OpenBaton" />
              OpenBaton
            </div>
            <button
              type="button"
              class={`version-pill mono ${hasUpdateAvailable || restartPending ? "has-update" : ""}`}
              title={
                hasUpdateAvailable
                  ? t("updateVersionPillTitle", {
                      version: updateInfo?.targetVersion || updateInfo?.latestVersion || "",
                    })
                  : undefined
              }
              onClick={() => handleSelectTab("__about__")}
            >
              v{version}
              {(hasUpdateAvailable || restartPending) && (
                <span class={`dot ${restartPending ? "on" : "warn"} version-pill-dot`} />
              )}
            </button>
          </div>
          <div class="brand-meta">
            <span class="sse-status" id="sse-status">
              <span class={`dot ${sseDot}`} />
              {sseLabel}
            </span>
          </div>
        </div>

        <div class="sidebar-scroll">
          <div class="nav-section-label">{t("navOverviewSection")}</div>
          <button
            type="button"
            class={`nav-item ${activeTab === "__insights__" ? "active" : ""}`}
            data-nav="__insights__"
            onClick={() => handleSelectTab("__insights__")}
          >
            <span class="nav-item-main">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                <rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor" opacity="0.65" />
                <rect x="6.5" y="5" width="3" height="9" rx="1" fill="currentColor" opacity="0.85" />
                <rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor" />
              </svg>
              <span class="nav-item-label">{t("navInsights")}</span>
            </span>
          </button>
          <button
            type="button"
            class={`nav-item ${activeTab === "__mr__" ? "active" : ""}`}
            data-nav="__mr__"
            onClick={() => handleSelectTab("__mr__")}
          >
            <span class="nav-item-main">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                <circle cx="4" cy="4" r="1.75" stroke="currentColor" stroke-width="1.3" />
                <circle cx="4" cy="12" r="1.75" stroke="currentColor" stroke-width="1.3" />
                <circle cx="12" cy="12" r="1.75" stroke="currentColor" stroke-width="1.3" />
                <path d="M4 5.8V10.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
                <path d="M7.5 4H10C11.1 4 12 4.9 12 6V10.2" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" />
              </svg>
              <span class="nav-item-label">{t("navCodeReview")}</span>
            </span>
          </button>

          <div class="nav-section-label" style={{ marginTop: "12px" }}>{t("navCliSection")}</div>
          {adapters.length > 0 ? (
            adapters.map((adapter) => {
              const profile = draftConfig?.cli[adapter.id] || normalizeCliProfile({});
              const isActive = activeTab === adapter.id;
              const proxyMode = profile.proxy?.mode || "inherit";
              const label = adapter.display_name || adapter.id;
              return (
                <button
                  key={adapter.id}
                  type="button"
                  class={`nav-item ${isActive ? "active" : ""}`}
                  data-nav={adapter.id}
                  onClick={() => handleSelectTab(adapter.id)}
                >
                  <span class="nav-item-main">
                    {renderAdapterIcon(adapter.id)}
                    <span class="nav-item-label">{label}</span>
                  </span>
                  <span class="nav-badges">
                    {proxyMode === "custom" && <span class="badge custom">{t("badgeCustomProxy")}</span>}
                    {proxyMode === "direct" && <span class="badge direct">{t("badgeDirect")}</span>}
                    <span
                      class={`dot ${profile.enabled ? "on" : ""}`}
                      title={profile.enabled ? t("enabled") : t("disabled")}
                    />
                  </span>
                </button>
              );
            })
          ) : (
            <div class="field-hint" style={{ padding: "6px 8px" }}>{t("navNoCli")}</div>
          )}

          <div class="nav-section-label" style={{ marginTop: "12px" }}>{t("navSystemSection")}</div>
          <button
            type="button"
            class={`nav-item ${activeTab === "__settings__" ? "active" : ""}`}
            data-nav="__settings__"
            onClick={() => handleSelectTab("__settings__")}
          >
            <span class="nav-item-main">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                <path
                  d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"
                  stroke="currentColor"
                  stroke-width="1.9"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  opacity="0.88"
                />
                <circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.9" opacity="0.9" />
              </svg>
              <span class="nav-item-label">{t("navSettings")}</span>
            </span>
            <span class="nav-badges">
              {draftConfig?.proxy?.enabled && <span class="badge enabled">Proxy</span>}
            </span>
          </button>
          <button
            type="button"
            class={`nav-item ${activeTab === "__providers__" ? "active" : ""}`}
            data-nav="__providers__"
            onClick={() => handleSelectTab("__providers__")}
          >
            <span class="nav-item-main">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                <rect x="2" y="2.5" width="12" height="4" rx="1.2" stroke="currentColor" stroke-width="1.3" opacity="0.88" />
                <rect x="2" y="9.5" width="12" height="4" rx="1.2" stroke="currentColor" stroke-width="1.3" opacity="0.88" />
                <circle cx="4.5" cy="4.5" r="0.8" fill="currentColor" />
                <circle cx="4.5" cy="11.5" r="0.8" fill="currentColor" />
              </svg>
              <span class="nav-item-label">{t("navProviders")}</span>
            </span>
            <span class="nav-badges">
              {providersList.length > 0 && (
                <span class="badge mono">{providersList.length}</span>
              )}
            </span>
          </button>
          <button
            type="button"
            class={`nav-item ${activeTab === "__plugins__" ? "active" : ""}`}
            data-nav="__plugins__"
            onClick={() => handleSelectTab("__plugins__")}
          >
            <span class="nav-item-main">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                <path
                  d="M6.2 2.5C6.2 1.95 6.65 1.5 7.2 1.5C7.75 1.5 8.2 1.95 8.2 2.5V3.5H11C11.83 3.5 12.5 4.17 12.5 5V7.8H13.5C14.05 7.8 14.5 8.25 14.5 8.8C14.5 9.35 14.05 9.8 13.5 9.8H12.5V12.5C12.5 13.33 11.83 14 11 14H8.2V13C8.2 12.45 7.75 12 7.2 12C6.65 12 6.2 12.45 6.2 13V14H3.5C2.67 14 2 13.33 2 12.5V9.8H3C3.55 9.8 4 9.35 4 8.8C4 8.25 3.55 7.8 3 7.8H2V5C2 4.17 2.67 3.5 3.5 3.5H6.2V2.5Z"
                  stroke="currentColor"
                  stroke-width="1.3"
                  stroke-linejoin="round"
                  opacity="0.88"
                />
              </svg>
              <span class="nav-item-label">{t("navPlugins")}</span>
            </span>
            <span class="nav-badges">
              {codeRabbitActive && (
                <span class="dot on" title={t("enabled")} />
              )}
              {pluginJobRunning && (
                <span class="badge custom">{t("pluginJobRunningBadge")}</span>
              )}
            </span>
          </button>
          <button
            type="button"
            class={`nav-item ${activeTab === "__about__" ? "active" : ""}`}
            data-nav="__about__"
            onClick={() => handleSelectTab("__about__")}
          >
            <span class="nav-item-main">
              <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ flexShrink: 0 }}>
                <circle cx="8" cy="8" r="6.25" stroke="currentColor" stroke-width="1.35" opacity="0.85" />
                <path d="M8 7.2V11.2" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
                <circle cx="8" cy="4.9" r="0.9" fill="currentColor" />
              </svg>
              <span class="nav-item-label">{t("navAbout")}</span>
            </span>
            <span class="nav-badges">
              {restartPending ? (
                <span class="badge enabled">{t("updateRestartBadge")}</span>
              ) : hasUpdateAvailable ? (
                <span class="badge warn">{t("updateAvailableBadge")}</span>
              ) : null}
            </span>
          </button>
        </div>

        <div class="sidebar-footer-info mono" title={homeDir}>
          {homeDir || "~/.baton"}
        </div>
      </aside>

      <div class="workspace" inert={pendingTab !== null} aria-hidden={pendingTab !== null ? "true" : undefined}>
        <main class={`workspace-scroll ${activeTab === "__mr__" ? "workspace-scroll-mr" : ""}`} ref={workspaceScrollRef}>
          {(hasUpdateAvailable || restartPending) && !updateBannerDismissed && activeTab !== "__about__" && (
            <div class="content-container" id="update-banner" style={{ marginBottom: "14px" }}>
              <div class={`notice ${restartPending ? "success" : "info"} update-top-banner`}>
                <span>
                  {restartPending
                    ? t("updateBannerRestartReady", {
                        version:
                          updateJob?.result?.installedVersion ||
                          updateJob?.targetVersion ||
                          version,
                      })
                    : t("updateBannerAvailable", {
                        latest: updateInfo?.targetVersion || updateInfo?.latestVersion || "",
                        current: updateInfo?.currentVersion || version,
                      })}
                </span>
                <div class="update-banner-actions">
                  {restartPending ? (
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      id="btn-banner-restart"
                      disabled={restarting}
                      onClick={() => void handleRestartToApply()}
                    >
                      {restarting ? t("updateRestartingBtn") : t("updateRestartBtn")}
                    </button>
                  ) : (
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      id="btn-banner-view-update"
                      onClick={() => handleSelectTab("__about__")}
                    >
                      {t("updateViewAction")}
                    </button>
                  )}
                  <button
                    type="button"
                    class="btn btn-sm"
                    id="btn-dismiss-update-banner"
                    onClick={dismissUpdateBanner}
                  >
                    {t("dismiss")}
                  </button>
                </div>
              </div>
            </div>
          )}

          {banner && (
            <div class="content-container" id="workspace-banner" style={{ marginBottom: "14px" }}>
              <div class={`notice ${banner.type || "info"}`}>
                <span>{banner.text}</span>
                <button type="button" class="btn btn-sm" id="btn-dismiss-banner" onClick={dismissBanner}>{t("dismiss")}</button>
              </div>
            </div>
          )}

          {hasOpenedMrTab && (
            <div
              class="mr-keepalive-host"
              style={{ display: activeTab === "__mr__" ? "contents" : "none" }}
              aria-hidden={activeTab !== "__mr__" ? "true" : undefined}
            >
              <MrWorkspace
                token={token}
                initialMrUrl={bootstrap.initialMrUrl}
                mainSidebarCollapsed={mrSidebarCollapsed}
                isTabActive={activeTab === "__mr__"}
                t={t}
                onToggleMainSidebar={() =>
                  setMrSidebarCollapsed((prev) => {
                    const next = !prev;
                    writeMrViewPrefs({ mainSidebarCollapsed: next });
                    return next;
                  })
                }
                onHydrateMainSidebarCollapsed={(collapsed) => {
                  setMrSidebarCollapsed(collapsed);
                  writeMrViewPrefs({ mainSidebarCollapsed: collapsed });
                }}
                onConfigInitialized={() => {
                  if (!initialized) {
                    void fetchState(token).then(applyServerState).catch(() => {});
                  }
                }}
                onOpenPlugins={() => handleSelectTab("__plugins__")}
                onOpenProviders={() => handleSelectTab("__providers__")}
                openSettingsSignal={mrSettingsOpenSeq}
              />
            </div>
          )}

          {activeTab === "__insights__" ? (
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
                if (match) handleSelectTab(match.id);
              }}
              onBanner={showBanner}
            />
          ) : activeTab === "__providers__" ? (
            <ProvidersView
              token={token}
              lang={lang}
              t={t}
              onProvidersChanged={setProvidersList}
              onBanner={showBanner}
            />
          ) : activeTab === "__plugins__" ? (
            <PluginsView
              token={token}
              lang={lang}
              t={t}
              initialStatus={codeRabbitStatus}
              pluginJobEvent={pluginJobEvent}
              onStatusChange={setCodeRabbitStatus}
              onOpenMr={() => handleSelectTab("__mr__")}
              onBanner={showBanner}
            />
          ) : activeTab === "__about__" ? (
            <AboutView
              token={token}
              lang={lang}
              version={version}
              t={t}
              onBanner={showBanner}
              updateInfo={updateInfo}
              updateChecking={updateChecking}
              updateCheckError={updateCheckError}
              updateStarting={updateStarting}
              updateJob={updateJob}
              restarting={restarting}
              restartError={restartError}
              onCheckUpdate={handleCheckUpdate}
              onApplyUpdate={handleApplyUpdate}
              onRestartToApply={handleRestartToApply}
            />
          ) : activeTab !== "__mr__" && savedConfig && draftConfig ? (
            <WorkspaceView
              token={token}
              lang={lang}
              theme={theme}
              webInspector={webInspector}
              t={t}
              adapters={adapters}
              savedConfig={savedConfig}
              draftConfig={draftConfig}
              activeTab={activeTab}
              modelsByCli={modelsByCli}
              probeByCli={probeByCli}
              onLangChange={handleLangChange}
              onThemeChange={handleThemeChange}
              onWebInspectorChange={handleWebInspectorChange}
              onDraftChange={(updater) => setDraftConfig((prev) => (prev ? updater(prev) : prev))}
              onRefreshModels={(cliId) => loadCliModels(cliId, { force: true })}
              onProbeChange={(cliId, next) => setProbeByCli((prev) => ({ ...prev, [cliId]: next }))}
            />
          ) : null}
        </main>

        {activeTab !== "__about__" && activeTab !== "__mr__" && activeTab !== "__providers__" && activeTab !== "__plugins__" && (
        <footer class="sticky-footer">
          <div class="footer-status">
            {dirty ? (
              <><span class="dot warn" /><strong style={{ color: "var(--warning)" }}>{t("dirtyWarning")}</strong></>
            ) : (
              <><span class="dot on" /><span style={{ color: "var(--text-secondary)" }}>{t("allSaved")}</span></>
            )}
            {configPath && <span class="footer-path mono" title={configPath}>{configPath}</span>}
          </div>
          <div class="footer-actions">
            <button type="button" class="btn" id="btn-reset" disabled={!dirty || saving} onClick={handleResetConfig}>
              {t("reset")}
            </button>
            <button
              type="button"
              class="btn btn-primary"
              id="btn-save"
              disabled={!dirty || saving || validationErrors.length > 0}
              onClick={() => void handleSaveConfig()}
            >
              {saving ? t("saving") : t("saveConfig")}
            </button>
          </div>
        </footer>
        )}
      </div>

      <UnsavedChangesModal
        open={pendingTab !== null}
        saving={saving}
        validationErrors={validationErrors}
        t={t}
        returnFocusRef={modalReturnFocusRef}
        onSaveAndSwitch={handleModalSaveAndSwitch}
        onDiscard={handleModalDiscard}
        onCancel={handleModalCancel}
      />
    </div>
  );
}
