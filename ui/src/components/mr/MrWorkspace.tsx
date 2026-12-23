/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "preact/hooks";
import { DiffViewer } from "./DiffViewer";
import { RISK_WEIGHT } from "./diffUtils";
import { MrSettingsPanel } from "./MrSettingsPanel";
import { clampDiffFontSize, readMrViewPrefs, writeMrViewPrefs } from "./viewPrefs";
import { TokenSpeedPanel } from "./workspace/TokenSpeedPanel";
import { formatLoadStageLabel } from "./workspace/helpers";
import { MrFileSidebar } from "./workspace/MrFileSidebar";
import { MrHeaderBar } from "./workspace/MrHeaderBar";
import { createMrWorkspaceStore, MrWorkspaceStoreContext } from "./workspace/mrSignals";
import { MrAuthModal, MrTopBanners } from "./workspace/MrToolbarModals";
import type {
  MrFunnelProgress,
  MrReviewSessionState,
  MrSessionEngineProgress,
  MrSubView,
  MrWorkspaceProps,
  SynthesisPendingConfirmation,
} from "./workspace/types";
import { useExternalReview } from "./workspace/useExternalReview";
import { useMrLoader } from "./workspace/useMrLoader";
import { useMrPersistence } from "./workspace/useMrPersistence";
import { retryMrEngine } from "./workspace/retryMrEngine";
import { useMrReviewStream } from "./workspace/useMrReviewStream";
import { useMrShortcuts } from "./workspace/useMrShortcuts";

export type {
  MrFunnelProgress,
  MrReviewSessionState,
  MrSessionEngineProgress,
  MrSubView,
  MrWorkspaceProps,
};

export function MrWorkspace({
  token,
  initialMrUrl,
  mainSidebarCollapsed,
  isTabActive = true,
  t,
  onToggleMainSidebar,
  onHydrateMainSidebarCollapsed,
  onConfigInitialized,
  onOpenPlugins,
  onOpenProviders,
  openSettingsSignal,
}: MrWorkspaceProps) {
  const initialViewPrefs = useMemo(() => readMrViewPrefs(), []);
  const store = useMemo(
    () => createMrWorkspaceStore(initialViewPrefs, mainSidebarCollapsed, initialMrUrl),
    // Store is intentionally created once per MrWorkspace mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const workspaceElRef = useRef<HTMLDivElement>(null);
  const isTabActiveRef = useRef(isTabActive);
  isTabActiveRef.current = isTabActive;
  const prevTabActiveRef = useRef(isTabActive);
  const scrollSnapshotRef = useRef({ diffTop: 0, diffLeft: 0, treeTop: 0 });

  const persistence = useMrPersistence({
    store,
    token,
    mainSidebarCollapsed,
    t,
    onHydrateMainSidebarCollapsed,
  });

  const reviewStream = useMrReviewStream(store, token);
  useExternalReview(store, token, isTabActive);

  const loader = useMrLoader({
    store,
    token,
    initialMrUrl,
    t,
    refreshConfig: persistence.refreshConfig,
    stopActiveReviewStream: reviewStream.stopActiveReviewStream,
    startHolisticMrReview: reviewStream.startHolisticMrReview,
    hasUncachedReviewableFiles: reviewStream.hasUncachedReviewableFiles,
  });

  useMrShortcuts({
    store,
    searchInputRef,
    handleToggleRead: persistence.handleToggleRead,
    handleDiffFontSizeChange: persistence.handleDiffFontSizeChange,
    updateViewPref: persistence.updateViewPref,
  });

  useEffect(() => {
    if (openSettingsSignal && openSettingsSignal > 0) {
      batch(() => {
        store.subView.value = "settings";
        store.activePopover.value = null;
      });
    }
  }, [openSettingsSignal, store]);

  const { stopActiveReviewStream } = reviewStream;
  const { refreshConfig } = persistence;

  useEffect(() => {
    return () => {
      if (store.refs.loadAbort) {
        store.refs.loadAbort.abort();
        store.refs.loadAbort = null;
      }
      stopActiveReviewStream();
      if (store.refs.viewPrefsSyncTimer !== null) {
        window.clearTimeout(store.refs.viewPrefsSyncTimer);
      }
      if (store.refs.copyFeedbackTimer !== null) {
        window.clearTimeout(store.refs.copyFeedbackTimer);
      }
    };
  }, [store, stopActiveReviewStream]);

  useEffect(() => {
    const root = workspaceElRef.current;
    if (!root) return;
    const onScrollCapture = (e: Event) => {
      if (!isTabActiveRef.current) return;
      const target = e.target;
      if (!(target instanceof HTMLElement)) return;
      if (target.classList.contains("mr-diff-body")) {
        scrollSnapshotRef.current.diffTop = target.scrollTop;
        scrollSnapshotRef.current.diffLeft = target.scrollLeft;
      } else if (target.classList.contains("mr-file-tree")) {
        scrollSnapshotRef.current.treeTop = target.scrollTop;
      }
    };
    root.addEventListener("scroll", onScrollCapture, true);
    return () => {
      root.removeEventListener("scroll", onScrollCapture, true);
    };
  }, []);

  const selectedPathValue = store.selectedPath.value;
  useEffect(() => {
    scrollSnapshotRef.current.diffTop = 0;
    scrollSnapshotRef.current.diffLeft = 0;
  }, [selectedPathValue]);

  useLayoutEffect(() => {
    const wasActive = prevTabActiveRef.current;
    prevTabActiveRef.current = isTabActive;
    if (wasActive || !isTabActive) return;
    void refreshConfig();
    const root = workspaceElRef.current;
    if (!root) return;
    const restore = () => {
      const diffBody = root.querySelector<HTMLElement>(".mr-diff-body");
      if (diffBody) {
        if (scrollSnapshotRef.current.diffTop > 0) {
          diffBody.scrollTop = scrollSnapshotRef.current.diffTop;
        }
        if (scrollSnapshotRef.current.diffLeft > 0) {
          diffBody.scrollLeft = scrollSnapshotRef.current.diffLeft;
        }
      }
      const fileTree = root.querySelector<HTMLElement>(".mr-file-tree");
      if (fileTree && scrollSnapshotRef.current.treeTop > 0) {
        fileTree.scrollTop = scrollSnapshotRef.current.treeTop;
      }
    };
    restore();
    const raf = window.requestAnimationFrame(restore);
    return () => window.cancelAnimationFrame(raf);
  }, [isTabActive, refreshConfig]);

  const handleNextRiskJump = useCallback(() => {
    const orderedPaths = store.orderedPaths.peek();
    if (!orderedPaths.length) return;
    const riskByPath = store.riskByPath.peek();
    const isRisky = (p: string): boolean => {
      const r = riskByPath.get(p);
      return r !== undefined && RISK_WEIGHT[r] >= RISK_WEIGHT.unknown;
    };
    const currentSelected = store.selectedPath.peek();
    const startIdx = currentSelected ? orderedPaths.indexOf(currentSelected) : -1;
    for (let offset = 1; offset <= orderedPaths.length; offset += 1) {
      const candidate = orderedPaths[(startIdx + offset) % orderedPaths.length];
      if (isRisky(candidate)) {
        batch(() => {
          store.selectedPath.value = candidate;
          store.infoNotice.value = null;
        });
        return;
      }
    }
    store.infoNotice.value = t("mrNoNextRisk");
  }, [store, t]);

  const onSearchTargetConsumed = useCallback((target: NonNullable<typeof store.searchTarget.value>) => {
    if (store.searchTarget.peek() === target) store.searchTarget.value = null;
  }, [store]);

  const subView = store.subView.value;
  const configData = store.configData.value;
  const snapshot = store.snapshot.value;
  const loadingMr = store.loadingMr.value;
  const loadingProgress = store.loadingProgress.value;
  const selectedFile = store.selectedFile.value;
  const preparation = store.preparation.value;
  const contextReady = preparation?.state === "ready" ||
    (!preparation && store.repoFound.value && snapshot?.source !== "remote-api");
  const pointerFilesByPath = store.pointerFilesByPath.value;
  const readPaths = store.readPaths.value;
  const lfsStates = store.lfsStates.value;
  const reviewsByPath = store.reviewsByPath.value;
  const triageByPath = store.triageByPath.value;
  const enabledEngines = store.enabledEngines.value;
  const mrReviewSession = store.mrReviewSession.value;
  const pendingSynthConfirm = mrReviewSession?.synthesisPendingConfirmation ?? null;
  const showSynthConfirmModal = Boolean(
    !store.externalReview.value && pendingSynthConfirm && !pendingSynthConfirm.modalDismissed,
  );

  useEffect(() => {
    if (!showSynthConfirmModal) return;
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        reviewStream.dismissSynthesisConfirmation();
      }
    };
    window.addEventListener("keydown", handleEsc);
    return () => window.removeEventListener("keydown", handleEsc);
  }, [showSynthConfirmModal, reviewStream]);

  return (
    <MrWorkspaceStoreContext.Provider value={store}>
      <div class="mr-workspace" ref={workspaceElRef}>
        <MrHeaderBar
          t={t}
          mainSidebarCollapsed={mainSidebarCollapsed}
          onToggleMainSidebar={onToggleMainSidebar}
          onExecuteLoadMr={loader.executeLoadMr}
          onLocalPullRebase={loader.handleLocalPullRebase}
          onUpdateViewPref={persistence.updateViewPref}
          onTogglePause={reviewStream.handleTogglePause}
          onCancelReview={() => reviewStream.cancelActiveReview(t("mrReviewCancelledNotice"))}
          onStartHolisticReview={reviewStream.startHolisticMrReview}
          onRetryPlanner={() => {
            if (!store.mrReviewSession.peek()?.running && store.reviewPlan.peek()?.type === "planner_error") {
              reviewStream.startHolisticMrReview({ retryPlanner: true, incremental: true });
            }
          }}
          onRetryEngine={(engineId) => void retryMrEngine(store, token, engineId, reviewStream.runReviewStream)}
          onStartSynthesisOnly={reviewStream.startSynthesisOnly}
          onNextRiskJump={handleNextRiskJump}
          onCopyMarkdownPath={persistence.handleCopyMarkdownPath}
          onCopyAgentPrompt={persistence.handleCopyAgentPrompt}
        />

        {subView === "settings" ? (
          <MrSettingsPanel
            token={token}
            configData={configData}
            t={t}
            onConfigUpdated={(next) => {
              const nextSize = clampDiffFontSize(next.config.diff_font_size);
              batch(() => {
                store.configData.value = next;
                store.diffFontSize.value = nextSize;
              });
              store.refs.viewPrefs = { ...store.refs.viewPrefs, diffFontSize: nextSize };
              writeMrViewPrefs({ diffFontSize: nextSize });
            }}
            onConfigSaved={onConfigInitialized}
            onOpenPlugins={onOpenPlugins}
            onOpenProviders={onOpenProviders}
          />
        ) : (
          <div class="mr-review-shell">
            <MrTopBanners t={t} onLocalPullRebase={loader.handleLocalPullRebase} />

            {!snapshot ? (
              <div class="mr-empty-workspace">
                {loadingMr ? (
                  <div class="card mr-empty-card mr-loading-card" role="status" aria-live="polite">
                    <span class="mr-loading-spinner" aria-hidden="true" />
                    <h2 class="card-title">{t("mrLoadingCardTitle")}</h2>
                    <p class="mr-loading-stage">{formatLoadStageLabel(loadingProgress, t)}</p>
                    <TokenSpeedPanel t={t} samples={store.tokenSpeeds.value.filter(sample => sample.stage === "reconcile")} />
                  </div>
                ) : (
                  <div class="card mr-empty-card">
                    <h2 class="card-title">{t("mrLoadPromptTitle")}</h2>
                    <p class="card-subtitle" style={{ marginTop: "6px" }}>
                      {t("mrLoadPromptDesc")}
                    </p>
                  </div>
                )}
              </div>
            ) : (
              <div class="mr-split-pane">
                <MrFileSidebar
                  snapshot={snapshot}
                  searchInputRef={searchInputRef}
                  t={t}
                  onToggleRead={(p) => void persistence.handleToggleRead(p)}
                  onUpdateViewPref={persistence.updateViewPref}
                />

                <div class="mr-diff-pane">
                  <DiffViewer
                    file={selectedFile}
                    fileContextRequest={contextReady && snapshot ? {
                      token,
                      canonicalUrl: snapshot.canonicalUrl,
                      baseSha: snapshot.base.sha,
                      headSha: snapshot.head.sha,
                    } : null}
                    pointerFile={
                      selectedFile ? (pointerFilesByPath[selectedFile.path] ?? null) : null
                    }
                    isRead={selectedFile ? readPaths.has(selectedFile.path) : false}
                    lfsState={
                      selectedFile
                        ? (lfsStates[selectedFile.path] ?? { expanding: false, error: null })
                        : { expanding: false, error: null }
                    }
                    reviewState={selectedFile ? (reviewsByPath[selectedFile.path] ?? null) : null}
                    fileTriage={
                      selectedFile ? (triageByPath.get(selectedFile.path) ?? null) : null
                    }
                    enginePresetsById={store.enginePresetsById.value}
                    fileComments={store.selectedFileComments.value}
                    focusedCommentId={store.focusedCommentId.value}
                    searchTarget={store.searchTarget.value}
                    onSearchTargetConsumed={onSearchTargetConsumed}
                    aiEnabled={Boolean(!store.externalReview.value && configData?.config.enabled && enabledEngines.length > 0)}
                    synthesizerEnabled={Boolean(configData?.config.synthesizer_enabled)}
                    diffMode={store.diffMode.value}
                    wrapLines={store.wrapLines.value}
                    diffFontSize={store.diffFontSize.value}
                    showNoneFindings={store.showNoneFindings.value}
                    shortcuts={store.activeShortcuts.value}
                    fileCommentSignal={store.fileCommentSignal.value}
                    t={t}
                    onDiffModeChange={(mode) => persistence.updateViewPref({ diffMode: mode })}
                    onWrapLinesChange={(wrap) => persistence.updateViewPref({ wrapLines: wrap })}
                    onDiffFontSizeChange={persistence.handleDiffFontSizeChange}
                    onShowNoneFindingsChange={(show) =>
                      persistence.updateViewPref({ showNoneFindings: show })
                    }
                    onToggleRead={(p) => void persistence.handleToggleRead(p)}
                    onReviewFile={reviewStream.handleReviewFile}
                    onRetryLfsExpand={(p) => void loader.expandLfs(p)}
                    onSaveComment={persistence.handleSaveComment}
                    onDeleteComment={persistence.handleDeleteComment}
                  />
                </div>
              </div>
            )}
          </div>
        )}

        <MrAuthModal
          t={t}
          onPatSubmit={loader.handlePatSubmit}
          onRetryNativeAuth={loader.handleAuthRequired}
        />

        {showSynthConfirmModal && pendingSynthConfirm && (
          <SynthesisConfirmModal
            t={t}
            confirmation={pendingSynthConfirm}
            running={Boolean(mrReviewSession?.running)}
            onProceed={reviewStream.startSynthesisOnly}
            onDismiss={reviewStream.dismissSynthesisConfirmation}
          />
        )}
      </div>
    </MrWorkspaceStoreContext.Provider>
  );
}

function SynthesisConfirmModal({
  t,
  confirmation,
  running,
  onProceed,
  onDismiss,
}: {
  t: MrWorkspaceProps["t"];
  confirmation: SynthesisPendingConfirmation;
  running: boolean;
  onProceed: () => void;
  onDismiss: () => void;
}) {
  return (
    <div
      class="modal-backdrop"
      id="mr-synth-confirm-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !running) {
          onDismiss();
        }
      }}
    >
      <div
        class="modal-dialog mr-synth-confirm-modal"
        id="mr-synth-confirm-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="mr-synth-confirm-title"
      >
        <div class="modal-header">
          <span class="dot warn" aria-hidden="true" />
          <h3 class="modal-title" id="mr-synth-confirm-title">
            {t("mrSynthConfirmModalTitle")}
          </h3>
        </div>

        <p class="modal-body">
          {t("mrSynthConfirmModalDesc", {
            candidates: confirmation.candidateFiles,
            synthesizer: confirmation.synthesizerName || t("mrFunnelSynthesisTitle"),
          })}
        </p>

        {confirmation.succeededEngines.length > 0 && (
          <div class="mr-synth-confirm-section">
            <div class="mr-synth-confirm-section-label">
              {t("mrSynthConfirmSucceededLabel", {
                count: confirmation.succeededEngines.length,
              })}
            </div>
            <div class="mr-synth-confirm-chips">
              {confirmation.succeededEngines.map((eng) => (
                <span key={eng.engineId} class="badge enabled mono">
                  {eng.engineName} ({eng.doneFiles}/{eng.totalFiles})
                </span>
              ))}
            </div>
          </div>
        )}

        {confirmation.failedEngines.length > 0 && (
          <div class="mr-synth-confirm-section">
            <div class="mr-synth-confirm-section-label">
              {t("mrSynthConfirmFailedLabel", {
                count: confirmation.failedEngines.length,
              })}
            </div>
            <div class="mr-synth-confirm-failed-list">
              {confirmation.failedEngines.map((eng) => (
                <div key={eng.engineId} class="mr-synth-confirm-failed-item">
                  <div class="mr-synth-confirm-failed-head">
                    <strong>{eng.engineName}</strong>
                    <span class="badge danger mono">
                      {eng.doneFiles}/{eng.totalFiles}
                    </span>
                  </div>
                  <div class="mr-synth-confirm-failed-error">{eng.error}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div class="modal-actions">
          <button
            type="button"
            id="btn-mr-synth-confirm-defer"
            class="btn"
            disabled={running}
            onClick={onDismiss}
          >
            {t("mrSynthDeferBtn")}
          </button>
          <div class="modal-actions-right">
            <button
              type="button"
              id="btn-mr-synth-confirm-proceed"
              class="btn btn-primary"
              disabled={running}
              onClick={onProceed}
            >
              {t("mrSynthProceedBtn")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
