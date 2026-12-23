/** @jsxImportSource preact */
import { RiskReviewPanel, engineSpeedSamples, riskTranslator, showRiskWorkflow } from "./RiskReview.js";
import { openTraceModal } from "../../TraceModalRouting";
import { externalReviewLabel } from "./useExternalReview";
import { TokenSpeedPanel } from "./TokenSpeedPanel";
import { ReviewPlanPanel, type ReviewPlanState } from "./ReviewPlanPanel";
import { useState } from "preact/hooks";
import type { FunnelInspectorTab } from "./types";
import { batch } from "@preact/signals";
import type { MrSnapshot, TranslateFn } from "../../../types";
import type { MrViewPrefsLocal } from "../viewPrefs";
import { FunnelDeepReviewTab } from "./FunnelDeepReviewTab";
import { FunnelPrefilterTab } from "./FunnelPrefilterTab";
import { FunnelSynthesisTab } from "./FunnelSynthesisTab";
import { basenameOfPath, isFileReviewCovered } from "./helpers";
import { canRetryMrEngine } from "./retryMrEngine";
import { canRunWholeMrReview, useMrStore } from "./mrSignals";
import { formatEngineStatusLabel, useFunnelPopoverStats, type SynthStatus } from "./useFunnelPopoverStats";

export interface MrFunnelPopoverProps {
  t: TranslateFn;
  snapshot: MrSnapshot;
  isFunnelL1Running: boolean;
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
}

export function resolveFunnelTabs({
  manualTab, showPlannerStage, showSynthesisStage, synthStatus, planner, prefilterRunning,
}: {
  manualTab: FunnelInspectorTab | null;
  showPlannerStage: boolean;
  showSynthesisStage: boolean;
  synthStatus: SynthStatus;
  planner: ReviewPlanState;
  prefilterRunning: boolean;
}): { liveTab: FunnelInspectorTab; activeTab: FunnelInspectorTab } {
  const liveTab = synthStatus === "running" || synthStatus === "awaiting_confirmation" || synthStatus === "error"
    ? "synthesis"
    : planner?.type === "planner_start" || planner?.type === "planner_error"
      ? "planner"
      : prefilterRunning ? "prefilter" : "deep";
  const activeTab = manualTab &&
    (manualTab !== "planner" || showPlannerStage) &&
    (manualTab !== "synthesis" || showSynthesisStage) ? manualTab : liveTab;
  return { liveTab, activeTab };
}

export function MrFunnelPopover({
  t: translate,
  snapshot,
  isFunnelL1Running,
  onUpdateViewPref,
  onTogglePause: _onTogglePause,
  onCancelReview,
  onStartHolisticReview,
  onStartSynthesisOnly,
  onRetryPlanner,
  onRetryEngine,
  onNextRiskJump,
}: MrFunnelPopoverProps) {
  const store = useMrStore();
  const risk = showRiskWorkflow(store.configData.value, store.riskReviewEnabled.value,
    store.mrReviewSession.value, store.reviewProgress.value);
  const t = risk ? riskTranslator(translate) : translate;
  const planner = risk ? null : store.reviewPlan.value;
  const taskTitles = new Map(planner?.type === "planner_done" ? planner.plan.tasks.map(task => [task.id, task.title] as const) : []);
  const speeds = store.tokenSpeeds.value;
  const {
    configData,
    readPaths,
    funnelStats,
    funnelProgress,
    mrReviewSession,
    reviewProgress,
    canResumeReview,
    reviewedCount,
    enabledEngines,
    activeFocusFile,
    engineEntries,
    synthStats,
    showSynthesisStage,
    synthEngineName,
    synthModel,
    synthStatus,
    synthesisPillLabel,
    synthRunningTotal,
    synthRunningDone,
    synthPct,
    fileRiskCounts,
    funnelInspection,
    scopedReadCount,
    resolvedL1Diagnostics,
    applySidebarStageFilter,
    reviewableCount,
    showCancelledResume,
    hasReviewedFiles,
    resumeRemaining,
    showUpdateReview,
    driftSummaryText,
  } = useFunnelPopoverStats({ store, snapshot, t, onUpdateViewPref });

  const showPlannerStage = !risk && Boolean(planner || configData?.config.funnel?.planner_enabled);
  const [manualTab, selectTab] = useState<FunnelInspectorTab | null>(null);
  const { liveTab, activeTab: activeFunnelStageTab } = resolveFunnelTabs({
    manualTab, showPlannerStage, showSynthesisStage, synthStatus, planner,
    prefilterRunning: !risk && (isFunnelL1Running ||
      Boolean(mrReviewSession?.streamError && resolvedL1Diagnostics.status === "running")),
  });

  const external = store.externalReview.value;
  const interruptedTrace = store.interruptedTraceId.value;
  if (external) {
    const traceId = external.traceId;
    return <div class="mr-popover mr-popover-status mr-popover-right" role="dialog" aria-label={t("mrPopoverFunnelTitle")}>
      <div class="mr-popover-body" role="status">
        <strong>{externalReviewLabel(external, t)}</strong>
        <progress style={{ width: "100%" }} aria-label={t("mrPopoverFunnelTitle")}
          max={external.total || 1} value={external.stage === "planner" || !external.total ? undefined : external.done} />
        {traceId && <button type="button" class="btn btn-sm" aria-haspopup="dialog"
          onClick={() => openTraceModal(traceId)}>Trace</button>}
      </div>
    </div>;
  }

  const enabledIds = enabledEngines.map(e => e.id);
  const allReused = !mrReviewSession && store.refreshSummary.value && !showUpdateReview &&
    enabledIds.length > 0 && reviewableCount > 0 && funnelInspection.l2Files.every(file =>
      isFileReviewCovered(store.reviewsByPath.value[file.path], enabledIds,
        configData?.config.mode === "load_balance", false));
  const plan = mrReviewSession?.l2Plan ?? (allReused
    ? { totalFiles: reviewableCount, reviewFiles: 0, reusedFiles: reviewableCount }
    : null);

  const selectFileFromPopover = (filePath: string) => {
    batch(() => {
      store.selectedPath.value = filePath;
      store.focusedCommentId.value = null;
      store.activePopover.value = null;
      store.subView.value = "review";
    });
  };

  return (
    <div
      class="mr-popover mr-popover-status mr-popover-right"
      role="dialog"
      aria-label={t("mrPopoverFunnelTitle")}
    >
      <div class="mr-popover-header">
        <span class="mr-popover-title">{t("mrPopoverFunnelTitle")}</span>
        <div class="mr-popover-header-meta">
          <span
            class="badge"
            title={t("mrReadProgressAllHint", {
              read: readPaths.size,
              total: snapshot.files.length,
            })}
          >
            {t("mrReadProgressScoped", {
              read: scopedReadCount,
              total: reviewableCount,
            })}
          </span>
          {reviewableCount !== snapshot.files.length && (
            <span class="field-hint mono mr-read-all-hint">
              {t("mrReadProgressAllHint", {
                read: readPaths.size,
                total: snapshot.files.length,
              })}
            </span>
          )}
        </div>
      </div>

      <div class="mr-popover-body">
        <RiskReviewPanel session={mrReviewSession} progress={reviewProgress} t={t} onSelect={selectFileFromPopover} />
        <div class="mr-funnel-breakdown" role="tablist" aria-label={t("mrPopoverFunnelTitle")}>
          <button
            type="button"
            id="btn-funnel-stage-all"
            role="tab"
            aria-selected={activeFunnelStageTab === "all"}
            class={`mr-funnel-stage-pill ${activeFunnelStageTab === "all" ? "active" : ""}`}
            onClick={() => {
              selectTab("all");
            }}
          >
            <span class="mono">{t("mrFunnelStatTotal", { count: funnelStats.total })}</span>
          </button>
          <span class="mr-funnel-arrow">→</span>
          <button
            type="button"
            id="btn-funnel-stage-prefilter"
            role="tab"
            aria-selected={activeFunnelStageTab === "prefilter"}
            class={`mr-funnel-stage-pill ${
              activeFunnelStageTab === "prefilter" ? "active" : ""
            } ${
              risk ? "" : resolvedL1Diagnostics.status === "error"
                ? "is-error"
                : resolvedL1Diagnostics.status === "skipped"
                  ? "is-warn"
                  : ""
            }`}
            onClick={() => {
              selectTab("prefilter");
            }}
          >
            {risk ? null : isFunnelL1Running ? (
              <span class="mr-mini-spinner" aria-hidden="true" />
            ) : (resolvedL1Diagnostics.status === "error" ||
                resolvedL1Diagnostics.status === "skipped") ? (
              <span
                class={`mr-funnel-status-dot ${
                  resolvedL1Diagnostics.status === "error" ? "is-error" : "is-warn"
                }`}
                aria-hidden="true"
              />
            ) : null}
            <span class="mono">
              {t("mrFunnelStatPrefilter", {
                count: risk ? funnelStats.l0Filtered : funnelStats.l0Filtered + funnelStats.l1Filtered,
              })}
            </span>
          </button>
          <span class="mr-funnel-arrow">→</span>
          {showPlannerStage && <>
            <button type="button" id="btn-funnel-stage-planner"
              role="tab"
              aria-selected={activeFunnelStageTab === "planner"}
              class={`mr-funnel-stage-pill ${activeFunnelStageTab === "planner" ? "active" : ""}`}
              onClick={() => selectTab("planner")}>
              {planner?.type === "planner_start" && <span class="mr-mini-spinner" aria-hidden="true" />}
              {planner?.type === "planner_done" ? t("plannerBatches", { count: planner.plan.tasks.length })
                : planner?.type === "planner_error" && planner.error ? t("plannerFailedStatus") : t("plannerLabel")}
            </button>
            <span class="mr-funnel-arrow">→</span>
          </>}
          <button
            type="button"
            id="btn-funnel-stage-deep"
            role="tab"
            aria-selected={activeFunnelStageTab === "deep"}
            class={`mr-funnel-stage-pill ${activeFunnelStageTab === "deep" ? "active" : ""}`}
            onClick={() => {
              selectTab("deep");
            }}
          >
            {liveTab === "deep" && mrReviewSession?.running && <span class="mr-mini-spinner" aria-hidden="true" />}
            <span class="mono">
              {t("mrFunnelStatDeep", {
                done: reviewedCount,
                total: funnelStats.deepCrFiles,
              })}
            </span>
          </button>
          {showSynthesisStage && (
            <>
              <span class="mr-funnel-arrow">→</span>
              <button
                type="button"
                id="btn-funnel-stage-synthesis"
                role="tab"
                aria-selected={activeFunnelStageTab === "synthesis"}
                class={`mr-funnel-stage-pill ${
                  activeFunnelStageTab === "synthesis" ? "active" : ""
                } ${
                  synthStatus === "error"
                    ? "is-error"
                    : synthStatus === "awaiting_confirmation"
                      ? "is-warn"
                      : ""
                }`}
                onClick={() => {
                  selectTab("synthesis");
                }}
              >
                {synthStatus === "running" ? (
                  <span class="mr-mini-spinner" aria-hidden="true" />
                ) : synthStatus === "error" ? (
                  <span class="mr-funnel-status-dot is-error" aria-hidden="true" />
                ) : synthStatus === "awaiting_confirmation" ? (
                  <span class="mr-funnel-status-dot is-warn" aria-hidden="true" />
                ) : null}
                <span class="mono">{synthesisPillLabel}</span>
              </button>
            </>
          )}
        </div>

        {activeFunnelStageTab === "planner" && <ReviewPlanPanel
          t={t}
          state={store.reviewPlan.value}
          covered={(path) => enabledIds.length > 0 && isFileReviewCovered(
            store.reviewsByPath.value[path], enabledIds, configData?.config.mode === "load_balance", false,
          )}
          onSelect={selectFileFromPopover}
          onRetry={mrReviewSession?.running ? undefined : onRetryPlanner}
        />}

        {activeFunnelStageTab === "all" && (
          <div class="mr-funnel-inspector" id="mr-funnel-inspector-all">
            <div class="mr-funnel-inspector-desc">
              {t("mrFunnelAllInspectorDesc", { total: funnelStats.total })}
            </div>
            <div class="mr-funnel-inspector-footer">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => applySidebarStageFilter("all")}
              >
                {t("mrFunnelFilterSidebarAll")}
              </button>
            </div>
          </div>
        )}

        {activeFunnelStageTab === "prefilter" && (
          <FunnelPrefilterTab
            t={t}
            rulesOnly={risk}
            l0Filtered={funnelStats.l0Filtered}
            l1Filtered={risk ? 0 : funnelStats.l1Filtered}
            funnelInspection={funnelInspection}
            resolvedL1Diagnostics={resolvedL1Diagnostics}
            onGoToSettings={() => {
              batch(() => {
                store.activePopover.value = null;
                store.subView.value = "settings";
              });
            }}
            onApplySidebarStageFilter={applySidebarStageFilter}
          />
        )}

        {activeFunnelStageTab === "deep" && (
          <FunnelDeepReviewTab
            t={t}
            reviewedCount={reviewedCount}
            deepCrFiles={funnelStats.deepCrFiles}
            enabledEngines={enabledEngines}
            fileRiskCounts={fileRiskCounts}
            onApplySidebarStageFilter={applySidebarStageFilter}
          />
        )}

        {showSynthesisStage && activeFunnelStageTab === "synthesis" && (
          <FunnelSynthesisTab
            t={t}
            synthStatus={synthStatus}
            synthEngineName={synthEngineName}
            synthModel={synthModel}
            synthStats={synthStats}
            synthRunningTotal={synthRunningTotal}
            synthRunningDone={synthRunningDone}
            synthPct={synthPct}
            mrReviewSession={mrReviewSession}
            onStartSynthesisOnly={onStartSynthesisOnly}
            onSelectFile={selectFileFromPopover}
          />
        )}

        {!risk && activeFunnelStageTab === "prefilter" && <TokenSpeedPanel t={t} samples={speeds.filter(sample => sample.stage === "prefilter")} />}
        {activeFunnelStageTab === "synthesis" && <TokenSpeedPanel t={t} samples={speeds.filter(sample => sample.stage === "synthesis")} />}
        {!risk && activeFunnelStageTab === "prefilter" && funnelProgress?.message && isFunnelL1Running && (
          <div class="field-hint">
            {funnelProgress.message}
            {activeFocusFile ? ` (${activeFocusFile})` : ""}
          </div>
        )}

        {!risk && activeFunnelStageTab === "prefilter" && isFunnelL1Running && funnelProgress?.l1CachedCount !== undefined && (
          <div class="field-hint mono">
            {t("mrFunnelL1Counts", {
              input: funnelProgress.l1InputCount ?? 0,
              cached: funnelProgress.l1CachedCount,
              analyzed: funnelProgress.l1AnalyzedCount ?? 0,
            })}
          </div>
        )}
        {activeFunnelStageTab === "deep" && <>
          {plan && (
            <div class="field-hint mono">
              {t("mrL2RoundPlan", {
                total: plan.totalFiles,
                review: plan.reviewFiles,
                reused: plan.reusedFiles,
              })}
            </div>
          )}
          {mrReviewSession?.isIncremental && (
            <div class="field-hint">{t("mrIncrementalScopeHint")}</div>
          )}
          <div class="mr-popover-section-label">{t("mrPopoverEnginesTitle")}</div>
          {engineEntries.length === 0 ? (
            <div class="field-hint">{t("mrPopoverNoActiveEngines")}</div>
          ) : (
            <div class="mr-popover-engine-list">
              {engineEntries.map((eng) => {
                const activeTasks = planner?.type === "planner_done" ? planner.active[eng.engineId] : undefined;
                const roundTotal = eng.roundTotalFiles;
                const roundDone = eng.roundReviewedFiles ?? 0;
                const roundRemaining = roundTotal === undefined ? 0 : Math.max(0, roundTotal - roundDone);
                const reused = eng.reusedFiles ?? 0;
                const hasProgress =
                  Boolean(eng.totalFiles && eng.totalFiles > 0) &&
                  (eng.status === "running" || eng.status === "done" || (eng.doneFiles ?? 0) > 0);
                const pct =
                  eng.status === "done"
                    ? 100
                    : eng.totalFiles && eng.totalFiles > 0
                      ? Math.min(100, Math.round(((eng.doneFiles ?? 0) / eng.totalFiles) * 100))
                      : 0;
                const waitingForPlanner = planner?.type === "planner_start" || planner?.type === "planner_error";
                const label = waitingForPlanner && (eng.status === "pending" || eng.status === "error")
                  ? t("plannerWaitingEngine")
                  : eng.status !== "pending"
                  ? formatEngineStatusLabel(eng, t)
                  : !mrReviewSession?.running
                    ? t(allReused && configData?.config.mode === "cross_review" ? "mrEngineReused" : "mrEngineIdle")
                    : t(isFunnelL1Running ? "mrEngineWaitingPrefilter" : "mrEngineWaitingSchedule");
                return (
                  <div key={eng.engineId} class="mr-popover-engine-row">
                    <div class="mr-popover-engine-top">
                      <div class="mr-popover-engine-main">
                        <strong>{eng.engineName}</strong>
                        {eng.model && <span class="badge mono" title={eng.model}>{eng.model}</span>}
                        <span
                          class={`badge ${
                            eng.status === "running"
                              ? "custom"
                              : eng.status === "done"
                                ? "enabled"
                                : eng.status === "error" && !waitingForPlanner
                                  ? "danger"
                                  : eng.status === "skipped"
                                    ? "mr-engine-skipped-badge"
                                    : ""
                          }`}
                        >
                          {eng.status === "running" && (
                            <span class="mr-mini-spinner" aria-hidden="true" />
                          )}{" "}
                          {label}
                        </span>
                      </div>
                      <TokenSpeedPanel t={t} samples={engineSpeedSamples(speeds, eng.engineId, risk)} />
                      <div class="mr-popover-engine-meta">
                        {eng.findingsCount > 0 && <span class="badge custom">{eng.findingsCount}</span>}
                        {eng.riskCounts &&
                          (eng.riskCounts.high > 0 ||
                            eng.riskCounts.medium > 0 ||
                            eng.riskCounts.low > 0 ||
                            (eng.riskCounts.unknown ?? 0) > 0) && (
                            <span class="mr-engine-risk-counts">
                              {eng.riskCounts.high > 0 && (
                                <span
                                  class="mr-risk-pill mr-risk-pill-p0 mono"
                                  title={t("mrRiskTitleP0")}
                                >
                                  {t("mrRiskBadgeP0")} {eng.riskCounts.high}
                                </span>
                              )}
                              {eng.riskCounts.medium > 0 && (
                                <span
                                  class="mr-risk-pill mr-risk-pill-p1 mono"
                                  title={t("mrRiskTitleP1")}
                                >
                                  {t("mrRiskBadgeP1")} {eng.riskCounts.medium}
                                </span>
                              )}
                              {eng.riskCounts.low > 0 && (
                                <span
                                  class="mr-risk-pill mr-risk-pill-p2 mono"
                                  title={t("mrRiskTitleP2")}
                                >
                                  {t("mrRiskBadgeP2")} {eng.riskCounts.low}
                                </span>
                              )}
                              {(eng.riskCounts.unknown ?? 0) > 0 && (
                                <span
                                  class="mr-risk-pill mr-risk-pill-unknown mono"
                                  title={t("mrRiskTitleUnknown")}
                                >
                                  {t("mrRiskBadgeUnknown")} {eng.riskCounts.unknown}
                                </span>
                              )}
                            </span>
                          )}
                        {hasProgress && eng.totalFiles !== undefined && (
                          <span class="field-hint mono">
                            {eng.doneFiles ?? 0}/{eng.totalFiles}
                          </span>
                        )}
                        {eng.status === "running" &&
                          eng.clusterIndex !== undefined &&
                          eng.totalClusters !== undefined &&
                          eng.totalClusters > 0 && (
                            <span class="field-hint mono">
                              {t("mrEngineBatchProgress", {
                                index: eng.clusterIndex,
                                total: eng.totalClusters,
                              })}
                            </span>
                          )}
                        {eng.status === "running" && activeTasks?.map(id => (
                          <span class="field-hint mono" key={id} title={id}>{taskTitles.get(id) ?? id}</span>
                        ))}
                        {!activeTasks && eng.currentPath && eng.status === "running" && (
                          <span class="field-hint mono" title={eng.currentPath}>
                            {basenameOfPath(eng.currentPath)}
                          </span>
                        )}
                      </div>
                    </div>
                    {hasProgress && (eng.status === "running" || eng.status === "done") && (
                      <div class="mr-progress-track">
                        <div
                          class={`mr-progress-fill ${eng.status === "done" ? "is-done" : ""}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    )}
                    {(roundTotal !== undefined || reused > 0) && (
                      <div class="field-hint mono">
                        {roundTotal === undefined
                          ? t("mrRoundReusedOnly", { reused })
                          : t("mrRoundEngineProgress", {
                              reviewed: roundDone,
                              remaining: roundRemaining,
                              reused,
                            })}
                      </div>
                    )}
                    {eng.status === "skipped" && eng.message && (
                      <div class="mr-engine-skipped-msg" title={eng.message}>
                        {eng.message}
                      </div>
                    )}
                    {(!waitingForPlanner && (eng.retryPending || canRetryMrEngine(store, eng.engineId))) && (
                      <button type="button" class="btn btn-sm" disabled={eng.retryPending}
                        onClick={() => onRetryEngine(eng.engineId)}>
                        {t(eng.retryPending ? "mrEngineRetryPending" : "mrEngineRetry")}
                      </button>
                    )}
                    {eng.retryError && (
                      <div class="field-error mr-engine-error-msg">{eng.retryError}</div>
                    )}
                    {eng.error && (
                      <span class="field-error mr-engine-error-msg" title={eng.error}>
                        {eng.error}
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}

        </>}
        {activeFunnelStageTab === liveTab && mrReviewSession?.streamError &&
          planner?.type !== "planner_error" && !mrReviewSession.synthesisError && (
          <div class="notice error mr-engine-error-msg">
            {mrReviewSession.streamError}
          </div>
        )}
        {activeFunnelStageTab === "deep" && !mrReviewSession?.running && canResumeReview && reviewProgress && (
          <div class="notice info mr-checkpoint-notice">
            {t("mrResumeCheckpointHint", {
              done: reviewProgress.reviewedPaths.length,
              total: reviewProgress.totalFiles,
              remaining: reviewProgress.remainingCount,
            })}
          </div>
        )}
        {activeFunnelStageTab === "all" && showUpdateReview && (
          <div class="notice info mr-drift-notice" role="status">
            {driftSummaryText}
          </div>
        )}
      </div>

      <div class="mr-popover-actions">
        {interruptedTrace && <button type="button" class="btn btn-sm" aria-haspopup="dialog"
          onClick={() => openTraceModal(interruptedTrace)}>Trace</button>}
        {canRunWholeMrReview(configData) && (
          <>
            {showUpdateReview && (
              <button
                type="button"
                id="btn-mr-popover-update-review"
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
            {mrReviewSession?.running ? (
              <button
                type="button"
                class="btn btn-sm mr-cancel-review-btn"
                onClick={onCancelReview}
              >
                {t("mrCancelReviewBtn")}
              </button>
            ) : showCancelledResume ? (
              <>
                <button
                  type="button"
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
            ) : (
              snapshot.files.length > 0 && (
                <button
                  type="button"
                  id="btn-mr-review"
                  class={`btn btn-sm ${showUpdateReview ? "mr-full-rereview-btn" : "btn-primary"}`}
                  onClick={() => {
                    const shouldForceFull =
                      showUpdateReview ||
                      (enabledEngines.length > 0 &&
                        reviewableCount > 0 &&
                        reviewedCount >= reviewableCount);
                    store.activePopover.value = null;
                    onStartHolisticReview({
                      force: shouldForceFull,
                      resume: false,
                      priorityPath: store.selectedPath.peek() ?? undefined,
                    });
                  }}
                >
                  {showUpdateReview ||
                  (enabledEngines.length > 0 &&
                    reviewableCount > 0 &&
                    reviewedCount >= reviewableCount)
                    ? t("mrRereviewAllBtn")
                    : t("mrReviewAllBtn")}
                </button>
              )
            )}
          </>
        )}
        <button
          type="button"
          class="btn btn-sm"
          onClick={() => {
            store.activePopover.value = null;
            onNextRiskJump();
          }}
        >
          {t("mrNextRiskBtn")}
        </button>
      </div>
    </div>
  );
}
