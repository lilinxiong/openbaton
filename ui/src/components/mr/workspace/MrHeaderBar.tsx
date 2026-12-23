/** @jsxImportSource preact */
import { RiskClock, riskCheckpointLabel, riskStage, showRiskWorkflow, supportsRiskReview } from "./RiskReview.js";
import { batch } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import type { TranslateFn } from "../../../types";
import type { MrViewPrefsLocal } from "../viewPrefs";
import {
  basenameOfPath,
  formatMrReviewDriftSummary,
  isSameMrUrl,
  shouldShowMrUpdateReview,
} from "./helpers";
import { checkpointLabel, externalReviewLabel } from "./useExternalReview";
import { MrFunnelPopover } from "./MrFunnelPopover";
import { MrReviewDocDrawer } from "./MrReviewDocDrawer";
import { MrSwitcherPopover } from "./MrSwitcherPopover";
import { canRunWholeMrReview, useMrStore } from "./mrSignals";

export interface MrHeaderBarProps {
  t: TranslateFn;
  mainSidebarCollapsed: boolean;
  onToggleMainSidebar: () => void;
  onExecuteLoadMr: (rawUrl: string, refresh: boolean) => Promise<void>;
  onLocalPullRebase: () => Promise<void>;
  onUpdateViewPref: (patch: Partial<MrViewPrefsLocal>) => void;
  onTogglePause: () => void;
  onCancelReview: () => void;
  onStartHolisticReview: (opts: {
    force?: boolean;
    resume?: boolean;
    incremental?: boolean;
    priorityPath?: string;
  }) => void;
  onStartSynthesisOnly?: () => void;
  onRetryPlanner?: () => void;
  onRetryEngine: (engineId: string) => void;
  onNextRiskJump: () => void;
  onCopyMarkdownPath: () => void;
  onCopyAgentPrompt: () => void;
}

export function MrHeaderBar({
  t,
  mainSidebarCollapsed,
  onToggleMainSidebar,
  onExecuteLoadMr,
  onLocalPullRebase,
  onUpdateViewPref,
  onTogglePause,
  onCancelReview,
  onStartHolisticReview,
  onStartSynthesisOnly,
  onRetryPlanner,
  onRetryEngine,
  onNextRiskJump,
  onCopyMarkdownPath,
  onCopyAgentPrompt,
}: MrHeaderBarProps) {
  const store = useMrStore();
  const topbarRef = useRef<HTMLElement | null>(null);

  const snapshot = store.snapshot.value;
  const subView = store.subView.value;
  const configData = store.configData.value;
  const urlInput = store.urlInput.value;
  const loadingMr = store.loadingMr.value;
  const refreshingMr = store.refreshingMr.value;
  const activePopover = store.activePopover.value;
  const mrReviewSession = store.mrReviewSession.value;
  const reviewProgress = store.reviewProgress.value;
  const canResumeReview = store.canResumeReview.value;
  const risk = showRiskWorkflow(configData, store.riskReviewEnabled.value, mrReviewSession, reviewProgress);
  const reviewPlan = risk ? null : store.reviewPlan.value;
  const plannerRunning = reviewPlan?.type === "planner_start";
  const plannerFailed = reviewPlan?.type === "planner_error";
  const funnelProgress = store.funnelProgress.value;
  const funnelStats = store.funnelStats.value;
  const reviewedCount = store.reviewedCount.value;
  const totalFindingsCount = store.totalFindingsCount.value;
  const sessionFindingsCount = store.sessionFindingsCount.value;
  const markdownPath = store.markdownPath.value;
  const comments = store.comments.value;
  const reviewDrift = store.reviewDrift.value;
  const lastReviewConfigSnapshot = store.lastReviewConfigSnapshot.value;

  useEffect(() => {
    if (!activePopover) return;
    const handlePointerDown = (e: MouseEvent) => {
      const topbarEl = topbarRef.current;
      if (topbarEl && e.target instanceof Node && !topbarEl.contains(e.target)) {
        store.activePopover.value = null;
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        store.activePopover.value = null;
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [activePopover, store]);

  const reviewableCount = funnelStats.deepCrFiles;
  const activeMrSession = mrReviewSession?.scope === "mr" ? mrReviewSession : null;
  const external = store.externalReview.value;
  const isAnyReviewRunning = Boolean(external || mrReviewSession?.running);
  const supported = supportsRiskReview(configData);
  const riskEvent = activeMrSession?.running && !external ? activeMrSession.riskProgress : undefined;
  const riskCheckpoint = !isAnyReviewRunning && riskCheckpointLabel(reviewProgress, t);
  const checkpoint = !activeMrSession && !isAnyReviewRunning ? checkpointLabel(reviewProgress, t) : null;
  const partial = (reviewProgress && reviewProgress.status !== "completed") ||
    (reviewedCount > 0 && reviewedCount < reviewableCount && !reviewProgress);
  const isSingleFileRunning = Boolean(
    mrReviewSession?.running && mrReviewSession.scope === "file",
  );
  const isFunnelL1Running =
    !risk && !plannerRunning && Boolean(activeMrSession?.running) &&
    (!funnelProgress ||
      funnelProgress.stage === "l0" ||
      funnelProgress.stage === "l1_start" ||
      funnelProgress.stage === "l1_progress");

  const statusPillVariant =
    riskCheckpoint ? "is-warn" : external ? "is-running" : checkpoint && reviewProgress?.status === "error" ? "is-error"
      : checkpoint ? "is-warn" : plannerFailed ? "is-error" : isFunnelL1Running || isAnyReviewRunning || activeMrSession?.synthesizing
      ? "is-running"
      : activeMrSession?.streamError
        ? "is-error"
        : activeMrSession?.synthesisPendingConfirmation
          ? "is-warn"
          : activeMrSession?.cancelled
            ? "is-cancelled"
            : activeMrSession?.paused
              ? "is-warn"
              : partial ? "is-warn"
              : configData?.config.enabled && (reviewedCount > 0 || activeMrSession)
                ? "is-done"
                : "";

  const statusPillLabel = riskCheckpoint ? riskCheckpoint
    : riskEvent ? riskStage(riskEvent, t)
    : risk && activeMrSession?.running && !external ? t(activeMrSession.synthesizing ? "mrRiskSynthesis" : "mrRiskInitial")
    : external ? externalReviewLabel(external, t) : checkpoint ? checkpoint
    : plannerFailed ? t(reviewPlan.error ? "plannerFailedStatus" : "plannerMissingPlanStatus")
    : plannerRunning ? t("plannerRunningStatus")
    : isFunnelL1Running
    ? funnelProgress?.stage === "l1_progress" &&
      funnelProgress.l1Total !== undefined &&
      funnelProgress.l1Total > 0
      ? t("mrTopbarStatusFunnelL1Progress", {
          done: funnelProgress.l1Done ?? 0,
          total: funnelProgress.l1Total,
          filtered: funnelStats.l1Filtered,
        })
      : funnelProgress?.stage === "l1_start" &&
          funnelProgress.l1InputCount !== undefined &&
          funnelProgress.l1InputCount > 0
        ? t("mrTopbarStatusFunnelL1Progress", {
            done: 0,
            total: funnelProgress.l1InputCount,
            filtered: funnelStats.l1Filtered,
          })
        : t("mrTopbarStatusFunnelL1")
    : isSingleFileRunning
      ? t("mrTopbarStatusFileReview", {
          file: basenameOfPath(mrReviewSession?.currentFilePath || ""),
        })
      : activeMrSession?.synthesizing
        ? activeMrSession.synthesizing.totalFiles !== undefined &&
          activeMrSession.synthesizing.totalFiles > 0
          ? t("mrSynthesisProgress", {
              done: activeMrSession.synthesizing.doneFiles ?? 0,
              total: activeMrSession.synthesizing.totalFiles,
            })
          : t("mrTopbarStatusSynth")
        : activeMrSession?.running
          ? t("mrTopbarStatusDeepCr", {
              done: reviewedCount,
              total: reviewableCount,
              findings: sessionFindingsCount,
            })
          : activeMrSession?.cancelled
            ? t("mrTopbarStatusCancelled", { findings: sessionFindingsCount })
            : activeMrSession?.paused
              ? `⏸ ${t("mrTopbarStatusPaused", { findings: sessionFindingsCount })}`
              : activeMrSession?.streamError
                ? `⚠ ${t("mrTopbarStatusError")}`
                : activeMrSession?.synthesisPendingConfirmation
                  ? `⚠ ${t("mrTopbarStatusSynthPendingConfirm")}`
                  : !configData?.config.enabled
                  ? t("mrTopbarStatusDisabled")
                  : !partial && ((activeMrSession && !activeMrSession.running) || reviewedCount > 0)
                    ? `✓ ${t("mrTopbarStatusDone", {
                        done: reviewedCount,
                        total: reviewableCount,
                        findings: totalFindingsCount,
                      })}`
                    : t("mrTopbarStatusIdle", {
                        done: reviewedCount,
                        total: reviewableCount,
                      });

  const showCancelledResume = Boolean(
    !isAnyReviewRunning &&
      ((canResumeReview && reviewProgress) ||
        (activeMrSession?.cancelled && canRunWholeMrReview(configData))),
  );
  const hasReviewedFiles = (reviewProgress?.reviewedPaths.length ?? 0) > 0;
  const resumeRemaining =
    reviewProgress && reviewProgress.remainingCount > 0
      ? reviewProgress.remainingCount
      : reviewableCount;
  const showUpdateReview = !external && shouldShowMrUpdateReview({
    snapshot,
    configData,
    reviewDrift,
    lastReviewConfigSnapshot,
    mrReviewSession,
    reviewedCount,
    canRunWholeMr: canRunWholeMrReview(configData),
  });
  const driftSummaryText =
    showUpdateReview && reviewDrift ? formatMrReviewDriftSummary(reviewDrift, t) : "";

  return (
    <header
      class={`mr-topbar ${snapshot ? "mr-topbar-compact" : ""}`}
      ref={topbarRef}
    >
      <div class="mr-topbar-left">
        <button
          type="button"
          class="btn btn-sm mr-sidebar-toggle-btn"
          onClick={onToggleMainSidebar}
          title={
            mainSidebarCollapsed
              ? t("mrExpandMainSidebar")
              : t("mrCollapseMainSidebar")
          }
        >
          {mainSidebarCollapsed ? "☰" : "◧"}
        </button>

        {!snapshot ? (
          <form
            class="mr-url-form"
            onSubmit={(e) => {
              e.preventDefault();
              void onExecuteLoadMr(urlInput, false);
            }}
          >
            <input
              type="url"
              class="input mr-url-input mono"
              value={urlInput}
              placeholder={t("mrUrlPlaceholder")}
              onInput={(e) => {
                store.urlInput.value = (e.currentTarget as HTMLInputElement).value;
              }}
            />
            <select
              class="select mr-history-select"
              value=""
              aria-label={t("mrHistoryPlaceholder")}
              onChange={(e) => {
                const chosen = (e.currentTarget as HTMLSelectElement).value;
                if (chosen) {
                  store.urlInput.value = chosen;
                  void onExecuteLoadMr(chosen, false);
                }
              }}
            >
              <option value="">
                {configData?.history?.length
                  ? t("mrHistoryPlaceholder")
                  : t("mrHistoryEmpty")}
              </option>
              {(configData?.history ?? []).map((item) => (
                <option key={item.canonicalUrl} value={item.canonicalUrl}>
                  [{item.platform === "github" ? "PR" : "MR"} !{item.iid}] {item.projectPath} —{" "}
                  {item.title}
                </option>
              ))}
            </select>
            <button
              type="submit"
              class="btn btn-primary"
              disabled={
                !urlInput.trim() ||
                ((loadingMr || refreshingMr) &&
                  isSameMrUrl(store.refs.activeLoadTargetUrl ?? undefined, urlInput))
              }
            >
              {loadingMr ? t("mrLoadingBtn") : t("mrLoadBtn")}
            </button>
          </form>
        ) : (
          <div class="mr-compact-left-group">
            <div class="mr-popover-anchor">
              <button
                type="button"
                id="btn-mr-switcher-pill"
                class={`mr-topbar-pill mr-pill-mr ${activePopover === "mr" ? "active" : ""}`}
                aria-expanded={activePopover === "mr"}
                title={`${snapshot.title} (${snapshot.canonicalUrl})`}
                onClick={() => {
                  store.activePopover.value = activePopover === "mr" ? null : "mr";
                }}
              >
                <span class="mr-pill-tag mono">
                  {snapshot.platform === "github" ? "PR" : "MR"} #{snapshot.iid}
                </span>
                <span class="mr-pill-title">{snapshot.title}</span>
                <span class="mr-pill-caret">{activePopover === "mr" ? "▴" : "▾"}</span>
              </button>

              {activePopover === "mr" && (
                <MrSwitcherPopover
                  t={t}
                  snapshot={snapshot}
                  onExecuteLoadMr={onExecuteLoadMr}
                  onLocalPullRebase={onLocalPullRebase}
                />
              )}
            </div>

            <button
              type="button"
              id="btn-mr-refresh-compact"
              class="btn btn-sm btn-icon mr-compact-icon-btn"
              title={t("mrRefreshBtn")}
              aria-label={t("mrRefreshBtn")}
              disabled={loadingMr || refreshingMr}
              onClick={() => void onExecuteLoadMr(snapshot.canonicalUrl, true)}
            >
              {refreshingMr ? <span class="mr-mini-spinner" aria-hidden="true" /> : "↻"}
            </button>
          </div>
        )}
      </div>

      <div class="mr-topbar-right">
        <label class="mr-topbar-pill" title={t(supported ? "mrRiskHint" : "mrRiskUnsupported")}>
          <input type="checkbox" role="switch" style={{ margin: 0, accentColor: "var(--accent)" }}
            checked={activeMrSession?.running ? Boolean(activeMrSession.riskReview) : supported && store.riskReviewEnabled.value}
            disabled={!supported || isAnyReviewRunning}
            onChange={e => onUpdateViewPref({ riskReview: e.currentTarget.checked })} />
          {t("mrRiskMode")}
        </label>
        {snapshot && (
          <>
            <div class="mr-popover-anchor">
              <button
                type="button"
                id="btn-mr-status-pill"
                class={`mr-topbar-pill mr-pill-status ${statusPillVariant} ${
                  activePopover === "status" ? "active" : ""
                }`}
                aria-expanded={activePopover === "status"}
                onClick={() => {
                  store.activePopover.value = activePopover === "status" ? null : "status";
                }}
              >
                {(isFunnelL1Running ||
                  activeMrSession?.synthesizing ||
                  isAnyReviewRunning) && (
                  <span class="mr-mini-spinner" aria-hidden="true" />
                )}
                <span>{statusPillLabel}</span>
                {riskEvent && <RiskClock event={riskEvent} t={t} />}
                <span class="mr-pill-caret">{activePopover === "status" ? "▴" : "▾"}</span>
              </button>

              {activePopover === "status" && (
                <MrFunnelPopover
                  t={t}
                  snapshot={snapshot}
                  isFunnelL1Running={isFunnelL1Running}
                  onUpdateViewPref={onUpdateViewPref}
                  onTogglePause={onTogglePause}
                  onCancelReview={onCancelReview}
                  onStartHolisticReview={onStartHolisticReview}
                  onRetryPlanner={onRetryPlanner}
                  onRetryEngine={onRetryEngine}
                  onStartSynthesisOnly={onStartSynthesisOnly}
                  onNextRiskJump={onNextRiskJump}
                />
              )}
            </div>

            {showUpdateReview && (
              <button
                type="button"
                id="btn-mr-update-review"
                class="btn btn-sm btn-primary mr-update-review-btn"
                title={driftSummaryText}
                onClick={() => {
                  store.activePopover.value = null;
                  onStartHolisticReview({
                    force: false,
                    resume: false,
                    incremental: true,
                    priorityPath: store.selectedPath.peek() ?? undefined,
                  });
                }}
              >
                {t("mrUpdateReviewBtn")}
              </button>
            )}

            {!external && isAnyReviewRunning && (
              <button
                type="button"
                id="btn-mr-cancel-review"
                class="btn btn-sm mr-cancel-review-btn"
                onClick={onCancelReview}
              >
                {t("mrCancelReviewBtn")}
              </button>
            )}

            {showCancelledResume && (
              <>
                <button
                  type="button"
                  id="btn-mr-resume-review"
                  class={`btn btn-sm ${showUpdateReview ? "" : "btn-primary "}mr-resume-review-btn`}
                  onClick={() => {
                    store.activePopover.value = null;
                    onStartHolisticReview({
                      force: false,
                      resume: true,
                      priorityPath: store.selectedPath.peek() ?? undefined,
                    });
                  }}
                >
                  {t("mrResumeReviewBtn", { remaining: reviewProgress?.reason === "deadline" ? reviewProgress.remainingCount : resumeRemaining })}
                </button>
                {(hasReviewedFiles || reviewProgress?.riskReview) && (
                  <button
                    type="button"
                    id="btn-mr-full-rereview"
                    class="btn btn-sm mr-full-rereview-btn"
                    onClick={() => {
                      store.activePopover.value = null;
                      onStartHolisticReview({
                        force: true,
                        resume: false,
                        priorityPath: store.selectedPath.peek() ?? undefined,
                      });
                    }}
                  >
                    {t("mrFullRereviewBtn")}
                  </button>
                )}
              </>
            )}

            {markdownPath && (
              <div class="mr-popover-anchor">
                <button
                  type="button"
                  id="btn-mr-doc-pill"
                  class={`mr-topbar-pill mr-pill-doc ${activePopover === "doc" ? "active" : ""}`}
                  aria-expanded={activePopover === "doc"}
                  onClick={() => {
                    store.activePopover.value = activePopover === "doc" ? null : "doc";
                  }}
                >
                  <span aria-hidden="true">📝</span>
                  <span>{t("mrTopbarDocPill", { count: comments.length })}</span>
                  <span class="mr-pill-caret">{activePopover === "doc" ? "▴" : "▾"}</span>
                </button>

                {activePopover === "doc" && (
                  <MrReviewDocDrawer
                    t={t}
                    markdownPath={markdownPath}
                    onCopyMarkdownPath={onCopyMarkdownPath}
                    onCopyAgentPrompt={onCopyAgentPrompt}
                  />
                )}
              </div>
            )}
          </>
        )}

        <button
          type="button"
          id="btn-mr-settings-toggle"
          class={`btn btn-sm mr-settings-toggle-btn ${subView === "settings" ? "btn-primary" : ""}`}
          onClick={() => {
            batch(() => {
              store.activePopover.value = null;
              store.subView.value = subView === "settings" ? "review" : "settings";
            });
          }}
        >
          <span aria-hidden="true">⚙</span>{" "}
          <span>{subView === "settings" ? t("mrSubViewReview") : t("mrSubViewSettings")}</span>
        </button>
      </div>
    </header>
  );
}
