import { useState, useCallback, useEffect, useMemo, useRef } from "preact/hooks";
import { fetchState, saveConfig, saveUiPrefs } from "./api";
import { AboutView } from "./components/AboutView";
import { AppSidebar } from "./components/app/AppSidebar";
import { AppWelcomeScreen } from "./components/app/AppWelcomeScreen";
import { useBatonAppState } from "./components/app/useBatonAppState";
import { TraceView } from "./components/TraceView";
import InsightsView from "./components/InsightsView";
import { MrWorkspace } from "./components/mr/MrWorkspace";
import { writeMrViewPrefs } from "./components/mr/viewPrefs";
import { PluginsView } from "./components/PluginsView";
import { ProvidersView } from "./components/ProvidersView";
import { resolveTabSwitchAction, UnsavedChangesModal } from "./components/UnsavedChangesModal";
import WorkspaceView, {
  isDraftDirty,
  normalizeConfigForUi,
  serializeConfigForSave,
  validateDraftConfig,
} from "./components/WorkspaceView";

export default function App() {
  const state = useBatonAppState();
  const {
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
  } = state;

  const {
    updateInfo,
    updateChecking,
    updateCheckError,
    updateStarting,
    updateJob,
    updateBannerDismissed,
    restarting,
    restartError,
    refreshUpdateStatus,
    handleCheckUpdate,
    handleApplyUpdate,
    handleRestartToApply,
    dismissUpdateBanner,
  } = selfUpdate;

  const prevSseStatusRef = useRef(sseStatus);
  useEffect(() => {
    const prev = prevSseStatusRef.current;
    prevSseStatusRef.current = sseStatus;
    if (initialized && sseStatus === "open" && prev === "error") {
      void refreshUpdateStatus();
    }
  }, [initialized, sseStatus, refreshUpdateStatus]);

  const pendingCheckUpdatesRef = useRef(false);
  const workspaceScrollRef = useRef<HTMLElement | null>(null);
  const modalReturnFocusRef = useRef<HTMLElement | null>(null);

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
  }, [token, t, showBanner, dismissBanner, setSaving, setSavedConfig, setDraftConfig, setConfigPath, draftRef, savedRef, adaptersRef]);

  const revertDraftToSaved = useCallback((): boolean => {
    if (!savedRef.current) return false;
    const reverted = structuredClone(savedRef.current);
    draftRef.current = reverted;
    setDraftConfig(reverted);
    return true;
  }, [savedRef, draftRef, setDraftConfig]);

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
          activeTabRef.current === "__plugins__" ||
          activeTabRef.current === "__traces__"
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
  }, [initialized, saving, t, showBanner, handleSaveConfig, activeTabRef, draftRef, savedRef]);

  useEffect(() => {
    if (workspaceScrollRef.current) {
      workspaceScrollRef.current.scrollTop = 0;
    }
  }, [activeTab]);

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
    [pendingTab, saving, commitSelectTab, activeTabRef, savedRef, draftRef, setPendingTab],
  );

  const [traceTarget, setTraceTarget] = useState<string>();
  useEffect(() => {
    const openTrace = (event: Event) => {
      const id = (event as CustomEvent).detail;
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) return;
      setTraceTarget(id);
      handleSelectTab("__traces__");
    };
    window.addEventListener("baton:trace", openTrace);
    return () => window.removeEventListener("baton:trace", openTrace);
  }, [handleSelectTab]);
  useEffect(() => {
    if (activeTab !== "__traces__") setTraceTarget(undefined);
  }, [activeTab]);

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
  }, [pendingTab, saving, handleSaveConfig, commitSelectTab, setPendingTab]);

  const handleModalDiscard = useCallback(() => {
    if (saving) return;
    const targetTab = pendingTab;
    revertDraftToSaved();
    setPendingTab(null);
    if (targetTab) {
      commitSelectTab(targetTab);
    }
  }, [saving, pendingTab, revertDraftToSaved, commitSelectTab, setPendingTab]);

  const handleModalCancel = useCallback(() => {
    if (saving) return;
    setPendingTab(null);
  }, [saving, setPendingTab]);

  const dirty = useMemo(() => isDraftDirty(savedConfig, draftConfig), [savedConfig, draftConfig]);
  const validationErrors = useMemo(() => validateDraftConfig(draftConfig, t), [draftConfig, t]);

  if (loading || loadError || ((!initialized || !savedConfig || !draftConfig) && activeTab !== "__mr__")) {
    return (
      <AppWelcomeScreen
        mode={loading ? "loading" : loadError ? "error" : "init"}
        t={t}
        version={version}
        homeDir={homeDir}
        configPath={configPath}
        loadError={loadError}
        initError={initError}
        initializing={initializing}
        onRetryLoad={() => void loadInitialState()}
        onInit={() => void handleInitBaton()}
      />
    );
  }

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
        <AppSidebar
          t={t}
          version={version}
          homeDir={homeDir}
          activeTab={activeTab}
          sseStatus={sseStatus}
          adapters={adapters}
          draftConfig={draftConfig}
          providersList={providersList}
          hasUpdateAvailable={hasUpdateAvailable}
          restartPending={restartPending}
          updateInfo={updateInfo}
          codeRabbitActive={codeRabbitActive}
          pluginJobRunning={pluginJobRunning}
          onSelectTab={handleSelectTab}
        />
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
          ) : activeTab === "__traces__" ? (
            <TraceView initialTraceId={traceTarget} token={token} lang={lang} t={t} />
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
              onRefreshUpdateStatus={refreshUpdateStatus}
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

        {activeTab !== "__about__" && activeTab !== "__mr__" && activeTab !== "__providers__" && activeTab !== "__plugins__" && activeTab !== "__traces__" && (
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
