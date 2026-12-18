/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import type { MrSnapshot, SynthesizedReviewResult, TranslateFn } from "../../../types";
import { getFileSummaryRisk } from "../diffUtils";
import type { FunnelStageFilter } from "../FileTreeSidebar";
import type { MrViewPrefsLocal } from "../viewPrefs";
import {
  basenameOfPath,
  computeFunnelInspection,
  formatMrReviewDriftSummary,
  resolveL1Diagnostics,
  shouldShowMrUpdateReview,
} from "./helpers";
import { canRunWholeMrReview, useMrStore } from "./mrSignals";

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
  onNextRiskJump: () => void;
}

export function MrFunnelPopover({
  t,
  snapshot,
  isFunnelL1Running,
  onUpdateViewPref,
  onTogglePause: _onTogglePause,
  onCancelReview,
  onStartHolisticReview,
  onNextRiskJump,
}: MrFunnelPopoverProps) {
  const store = useMrStore();
  const configData = store.configData.value;
  const readPaths = store.readPaths.value;
  const activeFunnelStageTab = store.activeFunnelStageTab.value;
  const funnelStats = store.funnelStats.value;
  const funnelProgress = store.funnelProgress.value;
  const triageByPath = store.triageByPath.value;
  const mrReviewSession = store.mrReviewSession.value;
  const reviewProgress = store.reviewProgress.value;
  const canResumeReview = store.canResumeReview.value;
  const reviewedCount = store.reviewedCount.value;
  const enabledEngines = store.enabledEngines.value;
  const activeFocusFile = store.activeFocusFile.value;
  const engineEntries = store.engineEntries.value;
  const reviewsByPath = store.reviewsByPath.value;
  const riskByPath = store.riskByPath.value;
  const hideFunnelFiltered = store.hideFunnelFiltered.value;
  const hidePureMove = store.hidePureMove.value;
  const reviewDrift = store.reviewDrift.value;
  const lastReviewConfigSnapshot = store.lastReviewConfigSnapshot.value;

  const synthStats = useMemo(() => {
    let synthesizedCount = 0;
    let deepRiskyCount = 0;
    let p0 = 0;
    let p1 = 0;
    let p2 = 0;
    let clean = 0;
    let firstSynth: SynthesizedReviewResult | null = null;
    for (const state of Object.values(reviewsByPath)) {
      const hasDeepRisk = state.engineStates.some(
        (e) => e.result && !e.result.error && e.result.items.some((it) => it.risk !== "none"),
      );
      if (hasDeepRisk) deepRiskyCount += 1;
      if (state.synthesis) {
        if (!firstSynth) firstSynth = state.synthesis;
        synthesizedCount += 1;
        const risk = getFileSummaryRisk([], state.synthesis);
        if (risk === "high") p0 += 1;
        else if (risk === "medium") p1 += 1;
        else if (risk === "low") p2 += 1;
        else if (risk === "none") clean += 1;
      }
    }
    return { synthesizedCount, deepRiskyCount, p0, p1, p2, clean, firstSynth };
  }, [reviewsByPath]);

  const showSynthesisStage = Boolean(
    configData?.config.synthesizer_enabled ||
      synthStats.synthesizedCount > 0 ||
      mrReviewSession?.synthesizing ||
      mrReviewSession?.synthesisError,
  );

  useEffect(() => {
    if (!showSynthesisStage && activeFunnelStageTab === "synthesis") {
      store.activeFunnelStageTab.value = "deep";
    }
  }, [showSynthesisStage, activeFunnelStageTab, store]);

  const configuredSynthEngine = useMemo(() => {
    const id = configData?.config.synthesizer_engine_id;
    if (!id) return undefined;
    return configData?.engines.find((e) => e.id === id);
  }, [configData]);

  const synthEngineName =
    mrReviewSession?.synthesizing?.engineName ||
    configuredSynthEngine?.name ||
    synthStats.firstSynth?.synthesizerName ||
    configData?.config.synthesizer_engine_id ||
    "";
  const synthModel =
    synthStats.firstSynth?.model ||
    configuredSynthEngine?.model ||
    configuredSynthEngine?.batonReviewModels?.[0] ||
    "";

  const synthStatus: "waiting" | "running" | "done" | "error" = mrReviewSession?.synthesizing
    ? "running"
    : mrReviewSession?.synthesisError
      ? "error"
      : !mrReviewSession?.running && synthStats.synthesizedCount > 0
        ? "done"
        : "waiting";

  const synthesisPillLabel = (() => {
    if (synthStatus === "running") {
      const total = mrReviewSession?.synthesizing?.totalFiles;
      if (total !== undefined && total > 0) {
        return t("mrFunnelStatSynthesisProgress", {
          done: mrReviewSession?.synthesizing?.doneFiles ?? 0,
          total,
        });
      }
      return t("mrFunnelStatSynthesisRunning");
    }
    if (synthStatus === "error") {
      return t("mrFunnelStatSynthesisError");
    }
    if (synthStatus === "done") {
      return t("mrFunnelStatSynthesisDone", { count: synthStats.synthesizedCount });
    }
    return t("mrFunnelStatSynthesisWaiting");
  })();

  const synthRunningTotal = mrReviewSession?.synthesizing?.totalFiles ?? 0;
  const synthRunningDone = mrReviewSession?.synthesizing?.doneFiles ?? 0;
  const synthPct =
    synthRunningTotal > 0
      ? Math.min(100, Math.round((synthRunningDone / synthRunningTotal) * 100))
      : 0;

  const fileRiskCounts = useMemo(() => {
    let high = 0;
    let medium = 0;
    let low = 0;
    let none = 0;
    for (const risk of riskByPath.values()) {
      if (risk === "high") high += 1;
      else if (risk === "medium") medium += 1;
      else if (risk === "low") low += 1;
      else if (risk === "none") none += 1;
    }
    return { high, medium, low, none };
  }, [riskByPath]);

  const funnelInspection = useMemo(
    () => computeFunnelInspection(snapshot, triageByPath, t),
    [snapshot, triageByPath, t],
  );

  const scopedReadCount = useMemo(
    () => funnelInspection.l2Files.filter((f) => readPaths.has(f.path)).length,
    [funnelInspection.l2Files, readPaths],
  );

  const userPickedSubtabRef = useRef(false);
  const [prefilterSubtab, setPrefilterSubtab] = useState<"l1" | "l0" | "all">(() =>
    funnelInspection.l1Files.length > 0 ? "l1" : "all",
  );

  useEffect(() => {
    if (!userPickedSubtabRef.current && funnelInspection.l1Files.length > 0) {
      setPrefilterSubtab("l1");
    }
  }, [funnelInspection.l1Files.length]);

  const resolvedL1Diagnostics = useMemo(
    () =>
      resolveL1Diagnostics({
        funnelProgress,
        l1FilteredCount: funnelInspection.l1Files.length,
        triageByPath,
        mrReviewSession,
        configData,
        t,
      }),
    [
      funnelProgress,
      funnelInspection.l1Files.length,
      triageByPath,
      mrReviewSession,
      configData,
      t,
    ],
  );

  const applySidebarStageFilter = useCallback(
    (stage: FunnelStageFilter) => {
      batch(() => {
        store.funnelStageFilter.value = stage;
        store.activePopover.value = null;
        store.subView.value = "review";
      });
      if (
        (stage === "prefilter" || stage === "l1" || stage === "l0") &&
        (hideFunnelFiltered || hidePureMove)
      ) {
        onUpdateViewPref({ hideFunnelFiltered: false, hidePureMove: false });
      } else if (stage === "all" && hideFunnelFiltered) {
        onUpdateViewPref({ hideFunnelFiltered: false });
      }
    },
    [store, hideFunnelFiltered, hidePureMove, onUpdateViewPref],
  );

  const reviewableCount = funnelStats.deepCrFiles;
  const displayedPrefilterFiles =
    prefilterSubtab === "l1"
      ? funnelInspection.l1PreviewItems
      : prefilterSubtab === "l0"
        ? funnelInspection.l0PreviewItems
        : funnelInspection.prefilterFiles;

  const showCancelledResume = Boolean(
    !mrReviewSession?.running &&
      ((canResumeReview && reviewProgress) ||
        (mrReviewSession?.scope === "mr" &&
          mrReviewSession?.cancelled &&
          canRunWholeMrReview(configData))),
  );
  const hasReviewedFiles = (reviewProgress?.reviewedPaths.length ?? 0) > 0;
  const resumeRemaining =
    reviewProgress && reviewProgress.remainingCount > 0
      ? reviewProgress.remainingCount
      : reviewableCount;
  const showUpdateReview = shouldShowMrUpdateReview({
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

  const engineStatusLabel = (eng: (typeof engineEntries)[number]) => {
    switch (eng.status) {
      case "running":
        return t("mrEngineStatusRunning", {
          done: eng.doneFiles ?? 0,
          total: eng.totalFiles ?? 0,
        });
      case "done":
        return t("mrEngineStatusDone");
      case "error":
        return t("mrEngineStatusError");
      case "cancelled":
        return t("mrEngineStatusCancelled");
      case "skipped":
        return t("mrEngineStatusSkipped");
      case "pending":
      default:
        return t("mrEngineStatusPending");
    }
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
        <div class="mr-funnel-breakdown" role="tablist" aria-label={t("mrPopoverFunnelTitle")}>
          <button
            type="button"
            id="btn-funnel-stage-all"
            role="tab"
            aria-selected={activeFunnelStageTab === "all"}
            class={`mr-funnel-stage-pill ${activeFunnelStageTab === "all" ? "active" : ""}`}
            onClick={() => {
              store.activeFunnelStageTab.value = activeFunnelStageTab === "all" ? null : "all";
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
              resolvedL1Diagnostics.status === "error"
                ? "is-error"
                : resolvedL1Diagnostics.status === "skipped"
                  ? "is-warn"
                  : ""
            }`}
            onClick={() => {
              store.activeFunnelStageTab.value =
                activeFunnelStageTab === "prefilter" ? null : "prefilter";
            }}
          >
            {isFunnelL1Running ? (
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
                count: funnelStats.l0Filtered + funnelStats.l1Filtered,
              })}
            </span>
          </button>
          <span class="mr-funnel-arrow">→</span>
          <button
            type="button"
            id="btn-funnel-stage-deep"
            role="tab"
            aria-selected={activeFunnelStageTab === "deep"}
            class={`mr-funnel-stage-pill is-l2 ${activeFunnelStageTab === "deep" ? "active" : ""}`}
            onClick={() => {
              store.activeFunnelStageTab.value = activeFunnelStageTab === "deep" ? null : "deep";
            }}
          >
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
                class={`mr-funnel-stage-pill is-synthesis ${
                  activeFunnelStageTab === "synthesis" ? "active" : ""
                } ${synthStatus === "error" ? "is-error" : ""}`}
                onClick={() => {
                  store.activeFunnelStageTab.value =
                    activeFunnelStageTab === "synthesis" ? null : "synthesis";
                }}
              >
                {synthStatus === "running" ? (
                  <span class="mr-mini-spinner" aria-hidden="true" />
                ) : synthStatus === "error" ? (
                  <span class="mr-funnel-status-dot is-error" aria-hidden="true" />
                ) : null}
                <span class="mono">{synthesisPillLabel}</span>
              </button>
            </>
          )}
        </div>

        {activeFunnelStageTab === "all" && (
          <div class="mr-funnel-inspector" id="mr-funnel-inspector-all">
            <div class="mr-funnel-inspector-desc">
              {t("mrFunnelAllInspectorDesc", { total: funnelStats.total })}
            </div>
            <div class="mr-funnel-inspector-chips">
              <span class="badge mono">
                {t("mrFunnelStatPrefilter", {
                  count: funnelStats.l0Filtered + funnelStats.l1Filtered,
                })}
              </span>
              <span class="badge custom mono">
                {t("mrFunnelStatDeep", {
                  done: reviewedCount,
                  total: funnelStats.deepCrFiles,
                })}
              </span>
              {showSynthesisStage && <span class="badge mono">{synthesisPillLabel}</span>}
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
          <div class="mr-funnel-inspector" id="mr-funnel-inspector-prefilter">
            <div class="mr-funnel-prefilter-section">
              <div class="mr-funnel-prefilter-head">
                <span class="mr-funnel-prefilter-title">{t("mrFunnelPrefilterRuleTitle")}</span>
                <span class="badge mono">-{funnelStats.l0Filtered}</span>
              </div>
              <div class="mr-funnel-inspector-desc">{t("mrFunnelPrefilterRuleDesc")}</div>
              {funnelInspection.l0Breakdown.length > 0 && (
                <div class="mr-funnel-inspector-chips">
                  {funnelInspection.l0Breakdown.map((b) => (
                    <span key={b.key} class="badge mono">
                      {t(`mrFunnelL0Bucket_${b.key}`)} · {b.count}
                    </span>
                  ))}
                </div>
              )}
            </div>

            <div class="mr-funnel-prefilter-section">
              <div class="mr-funnel-prefilter-head">
                <span class="mr-funnel-prefilter-title">{t("mrFunnelPrefilterAiTitle")}</span>
                <span class="badge mono">-{funnelStats.l1Filtered}</span>
                <span
                  class={`badge ${
                    resolvedL1Diagnostics.status === "completed"
                      ? "enabled"
                      : resolvedL1Diagnostics.status === "running"
                        ? "custom"
                        : resolvedL1Diagnostics.status === "error"
                          ? "danger"
                          : resolvedL1Diagnostics.status === "skipped"
                            ? "warn"
                            : ""
                  }`}
                >
                  {t(`mrFunnelL1Status_${resolvedL1Diagnostics.status}`)}
                </span>
              </div>
              {(resolvedL1Diagnostics.providerName ||
                resolvedL1Diagnostics.model ||
                resolvedL1Diagnostics.inputCount !== undefined) && (
                <div class="mr-funnel-l1-meta-row">
                  {(resolvedL1Diagnostics.providerName || resolvedL1Diagnostics.model) && (
                    <span class="badge mono">
                      {[resolvedL1Diagnostics.providerName, resolvedL1Diagnostics.model]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                  {resolvedL1Diagnostics.inputCount !== undefined && (
                    <span class="badge mono">
                      {t("mrFunnelL1Counts", {
                        input: resolvedL1Diagnostics.inputCount,
                        cached: resolvedL1Diagnostics.cachedCount ?? 0,
                        analyzed: resolvedL1Diagnostics.analyzedCount ?? 0,
                      })}
                    </span>
                  )}
                </div>
              )}
              {resolvedL1Diagnostics.status === "running" &&
                resolvedL1Diagnostics.total !== undefined &&
                resolvedL1Diagnostics.total > 0 && (
                  <div class="mr-l1-progress-block">
                    <div class="mr-progress-meta field-hint mono">
                      <span>
                        {t("mrFunnelL1RunningDetail", {
                          done: resolvedL1Diagnostics.done ?? 0,
                          total: resolvedL1Diagnostics.total,
                          batch: resolvedL1Diagnostics.batchIndex ?? 0,
                          batches: resolvedL1Diagnostics.totalBatches ?? 0,
                        })}
                      </span>
                      <span>
                        {Math.min(
                          100,
                          Math.round(
                            ((resolvedL1Diagnostics.done ?? 0) / resolvedL1Diagnostics.total) * 100,
                          ),
                        )}
                        %
                      </span>
                    </div>
                    <div class="mr-progress-track">
                      <div
                        class="mr-progress-fill"
                        style={{
                          width: `${Math.min(
                            100,
                            Math.round(
                              ((resolvedL1Diagnostics.done ?? 0) / resolvedL1Diagnostics.total) * 100,
                            ),
                          )}%`,
                        }}
                      />
                    </div>
                  </div>
                )}
              {funnelInspection.l1Breakdown.length > 0 && (
                <div class="mr-funnel-inspector-chips">
                  {funnelInspection.l1Breakdown.map((b) => (
                    <span key={b.key} class="badge custom mono">
                      {t(`mrFunnelCat_${b.key}`)} · {b.count}
                    </span>
                  ))}
                </div>
              )}

              {(resolvedL1Diagnostics.status === "disabled" ||
                resolvedL1Diagnostics.status === "skipped" ||
                resolvedL1Diagnostics.status === "error") && (
                <div
                  class={`notice ${
                    resolvedL1Diagnostics.status === "error" ? "error" : "warning"
                  } mr-funnel-l1-reason-box`}
                >
                  <span class="mr-funnel-l1-reason-text" title={resolvedL1Diagnostics.reason}>
                    {resolvedL1Diagnostics.reason}
                  </span>
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      batch(() => {
                        store.activePopover.value = null;
                        store.subView.value = "settings";
                      });
                    }}
                  >
                    {t("mrFunnelGoToSettingsBtn")}
                  </button>
                </div>
              )}
            </div>

            {funnelInspection.prefilterFiles.length > 0 && (
              <div class="mr-funnel-subtabs" role="tablist">
                <button
                  type="button"
                  role="tab"
                  aria-selected={prefilterSubtab === "l1"}
                  class={`mr-chip ${prefilterSubtab === "l1" ? "active" : ""}`}
                  onClick={() => {
                    userPickedSubtabRef.current = true;
                    setPrefilterSubtab("l1");
                  }}
                >
                  {t("mrFunnelSubtabL1", { count: funnelInspection.l1Files.length })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={prefilterSubtab === "l0"}
                  class={`mr-chip ${prefilterSubtab === "l0" ? "active" : ""}`}
                  onClick={() => {
                    userPickedSubtabRef.current = true;
                    setPrefilterSubtab("l0");
                  }}
                >
                  {t("mrFunnelSubtabL0", { count: funnelInspection.l0Files.length })}
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={prefilterSubtab === "all"}
                  class={`mr-chip ${prefilterSubtab === "all" ? "active" : ""}`}
                  onClick={() => {
                    userPickedSubtabRef.current = true;
                    setPrefilterSubtab("all");
                  }}
                >
                  {t("mrFunnelSubtabAll", { count: funnelInspection.prefilterFiles.length })}
                </button>
              </div>
            )}

            {displayedPrefilterFiles.length === 0 ? (
              <div class="mr-funnel-inspector-empty">{t("mrFunnelPrefilterEmpty")}</div>
            ) : (
              <div class="mr-funnel-file-list">
                {displayedPrefilterFiles.map((item) => (
                  <button
                    key={item.file.path}
                    type="button"
                    class="mr-funnel-file-row"
                    onClick={() => {
                      batch(() => {
                        store.selectedPath.value = item.file.path;
                        store.focusedCommentId.value = null;
                        store.activePopover.value = null;
                        store.subView.value = "review";
                      });
                    }}
                  >
                    <div class="mr-funnel-file-row-top">
                      <span class="mr-funnel-file-path mono">{item.file.path}</span>
                      <span class="mr-funnel-file-badges">
                        <span
                          class={`badge mr-funnel-source-badge ${
                            item.source === "ai" ? "is-ai" : "is-rule"
                          }`}
                        >
                          {item.source === "ai" ? t("mrFunnelSourceAi") : t("mrFunnelSourceRule")}
                        </span>
                        {item.categoryLabel && (
                          <span
                            class={`badge${item.category === "custom_exclusion" ? " custom" : ""}`}
                          >
                            {item.categoryLabel}
                          </span>
                        )}
                      </span>
                    </div>
                    {item.reason && <span class="mr-funnel-file-reason">{item.reason}</span>}
                  </button>
                ))}
              </div>
            )}

            <div class="mr-funnel-inspector-footer">
              {funnelInspection.l1Files.length > 0 && (
                <button
                  type="button"
                  id="btn-funnel-filter-only-l1"
                  class="btn btn-sm btn-primary"
                  onClick={() => applySidebarStageFilter("l1")}
                >
                  {t("mrFunnelFilterOnlyL1", { count: funnelInspection.l1Files.length })}
                </button>
              )}
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => applySidebarStageFilter("prefilter")}
              >
                {t("mrFunnelFilterSidebarPrefilter")}
              </button>
            </div>
          </div>
        )}

        {activeFunnelStageTab === "deep" && (
          <div class="mr-funnel-inspector" id="mr-funnel-inspector-deep">
            <div class="mr-funnel-inspector-desc">
              {t("mrFunnelL2InspectorDesc", {
                done: reviewedCount,
                total: funnelStats.deepCrFiles,
                engines:
                  enabledEngines.length > 0
                    ? enabledEngines.map((e) => e.name).join(" / ")
                    : t("mrPopoverNoActiveEngines"),
              })}
            </div>
            <div class="mr-funnel-inspector-chips mr-deep-risk-summary">
              <span class="mr-risk-pill mr-risk-pill-p0 mono" title={t("mrRiskTitleP0")}>
                {t("mrRiskBadgeP0")} {fileRiskCounts.high}
              </span>
              <span class="mr-risk-pill mr-risk-pill-p1 mono" title={t("mrRiskTitleP1")}>
                {t("mrRiskBadgeP1")} {fileRiskCounts.medium}
              </span>
              <span class="mr-risk-pill mr-risk-pill-p2 mono" title={t("mrRiskTitleP2")}>
                {t("mrRiskBadgeP2")} {fileRiskCounts.low}
              </span>
              <span class="mr-risk-pill mr-risk-pill-clean mono">
                {t("mrRiskNone")} {fileRiskCounts.none}
              </span>
            </div>
            <div class="mr-funnel-inspector-footer">
              <button
                type="button"
                class="btn btn-sm"
                onClick={() => applySidebarStageFilter("deep")}
              >
                {t("mrFunnelFilterSidebarDeep")}
              </button>
            </div>
          </div>
        )}

        {showSynthesisStage && activeFunnelStageTab === "synthesis" && (
          <div class="mr-funnel-inspector" id="mr-funnel-inspector-synthesis">
            <div class="mr-funnel-prefilter-head">
              <span class="mr-funnel-prefilter-title">{t("mrFunnelSynthesisTitle")}</span>
              <span
                class={`badge ${
                  synthStatus === "done"
                    ? "enabled"
                    : synthStatus === "running"
                      ? "custom"
                      : synthStatus === "error"
                        ? "danger"
                        : ""
                }`}
              >
                {synthStatus === "running" && <span class="mr-mini-spinner" aria-hidden="true" />}{" "}
                {t(`mrFunnelSynthStatus_${synthStatus}`)}
              </span>
            </div>

            <div class="mr-funnel-l1-meta-row">
              <span class="badge mono">
                {[synthEngineName, synthModel].filter(Boolean).join(" · ") ||
                  t("mrFunnelSynthNoEngine")}
              </span>
              <span class="badge mono">
                {mrReviewSession?.synthesizing
                  ? t("mrFunnelSynthInputRunning", {
                      risky: synthStats.deepRiskyCount,
                      queued: synthRunningTotal,
                      verified: synthStats.synthesizedCount,
                    })
                  : t("mrFunnelSynthInputSummary", {
                      risky: synthStats.deepRiskyCount,
                      verified: synthStats.synthesizedCount,
                    })}
              </span>
              {mrReviewSession?.synthesizing &&
                (mrReviewSession.synthesizing.cachedFiles !== undefined ||
                  mrReviewSession.synthesizing.cleanFiles !== undefined) && (
                  <span class="badge mono">
                    {t("mrFunnelSynthCacheCleanCounts", {
                      cached: mrReviewSession.synthesizing.cachedFiles ?? 0,
                      clean: mrReviewSession.synthesizing.cleanFiles ?? 0,
                    })}
                  </span>
                )}
            </div>

            <div class="mr-funnel-inspector-desc">
              {synthStatus === "running"
                ? t("mrFunnelSynthDescRunning", {
                    engine: synthEngineName || t("mrFunnelSynthesisTitle"),
                  })
                : synthStatus === "done"
                  ? t("mrFunnelSynthDescDone", {
                      verified: synthStats.synthesizedCount,
                      risky: synthStats.deepRiskyCount,
                    })
                  : synthStatus === "error"
                    ? t("mrFunnelSynthDescError")
                    : t("mrFunnelSynthDescWaiting", {
                        engine: synthEngineName || t("mrFunnelSynthesisTitle"),
                      })}
            </div>

            {mrReviewSession?.synthesizing && (
              <div class="mr-l1-progress-block">
                <div class="mr-progress-meta field-hint mono">
                  <span
                    class="mr-synth-current-path"
                    title={mrReviewSession.synthesizing.currentPath || ""}
                  >
                    {synthRunningTotal > 0
                      ? t("mrSynthesisProgress", {
                          done: synthRunningDone,
                          total: synthRunningTotal,
                        })
                      : t("mrFunnelSynthStatus_running")}
                    {mrReviewSession.synthesizing.currentPath
                      ? ` · ${mrReviewSession.synthesizing.currentPath}`
                      : ""}
                  </span>
                  {synthRunningTotal > 0 && <span>{synthPct}%</span>}
                </div>
                {synthRunningTotal > 0 && (
                  <div class="mr-progress-track">
                    <div class="mr-progress-fill" style={{ width: `${synthPct}%` }} />
                  </div>
                )}
              </div>
            )}

            <div class="mr-funnel-synth-breakdown-row">
              <span class="mr-funnel-synth-breakdown-label">
                {t("mrFunnelSynthBreakdownLabel")}
              </span>
              <div class="mr-funnel-inspector-chips mr-deep-risk-summary">
                <span class="mr-risk-pill mr-risk-pill-p0 mono" title={t("mrRiskTitleP0")}>
                  {t("mrRiskBadgeP0")} {synthStats.p0}
                </span>
                <span class="mr-risk-pill mr-risk-pill-p1 mono" title={t("mrRiskTitleP1")}>
                  {t("mrRiskBadgeP1")} {synthStats.p1}
                </span>
                <span class="mr-risk-pill mr-risk-pill-p2 mono" title={t("mrRiskTitleP2")}>
                  {t("mrRiskBadgeP2")} {synthStats.p2}
                </span>
                <span class="mr-risk-pill mr-risk-pill-clean mono">
                  {t("mrRiskNone")} {synthStats.clean}
                </span>
              </div>
            </div>

            {mrReviewSession?.synthesisError && (
              <div class="notice error mr-funnel-l1-reason-box">
                <span class="mr-funnel-l1-reason-text" title={mrReviewSession.synthesisError}>
                  {mrReviewSession.synthesisError}
                </span>
              </div>
            )}
          </div>
        )}

        {funnelProgress?.message && isFunnelL1Running && (
          <div class="field-hint">
            {funnelProgress.message}
            {activeFocusFile ? ` (${activeFocusFile})` : ""}
          </div>
        )}

        <div class="mr-popover-section-label">{t("mrPopoverEnginesTitle")}</div>
        {engineEntries.length === 0 ? (
          <div class="field-hint">{t("mrPopoverNoActiveEngines")}</div>
        ) : (
          <div class="mr-popover-engine-list">
            {engineEntries.map((eng) => {
              const hasProgress =
                Boolean(eng.totalFiles && eng.totalFiles > 0) &&
                (eng.status === "running" || eng.status === "done" || (eng.doneFiles ?? 0) > 0);
              const pct =
                eng.status === "done"
                  ? 100
                  : eng.totalFiles && eng.totalFiles > 0
                    ? Math.min(100, Math.round(((eng.doneFiles ?? 0) / eng.totalFiles) * 100))
                    : 0;
              return (
                <div key={eng.engineId} class="mr-popover-engine-row">
                  <div class="mr-popover-engine-top">
                    <div class="mr-popover-engine-main">
                      <strong>{eng.engineName}</strong>
                      {eng.model && <span class="badge mono">{eng.model}</span>}
                      <span
                        class={`badge ${
                          eng.status === "running"
                            ? "custom"
                            : eng.status === "done"
                              ? "enabled"
                              : eng.status === "error"
                                ? "danger"
                                : ""
                        }`}
                      >
                        {eng.status === "running" && (
                          <span class="mr-mini-spinner" aria-hidden="true" />
                        )}{" "}
                        {engineStatusLabel(eng)}
                      </span>
                    </div>
                    <div class="mr-popover-engine-meta">
                      {eng.findingsCount > 0 && <span class="badge custom">{eng.findingsCount}</span>}
                      {eng.riskCounts &&
                        (eng.riskCounts.high > 0 ||
                          eng.riskCounts.medium > 0 ||
                          eng.riskCounts.low > 0) && (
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
                      {eng.currentPath && eng.status === "running" && (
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

        {(mrReviewSession?.synthesisError || mrReviewSession?.streamError) && (
          <div class="notice error mr-engine-error-msg">
            {mrReviewSession.synthesisError || mrReviewSession.streamError}
          </div>
        )}
        {!mrReviewSession?.running && canResumeReview && reviewProgress && (
          <div class="notice info mr-checkpoint-notice">
            {t("mrResumeCheckpointHint", {
              done: reviewProgress.reviewedPaths.length,
              total: reviewProgress.totalFiles,
              remaining: reviewProgress.remainingCount,
            })}
          </div>
        )}
        {showUpdateReview && (
          <div class="notice info mr-drift-notice" role="status">
            {driftSummaryText}
          </div>
        )}
      </div>

      <div class="mr-popover-actions">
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
                      resume: hasReviewedFiles,
                      priorityPath: store.selectedPath.peek() ?? undefined,
                    });
                  }}
                >
                  {t("mrResumeReviewBtn", { remaining: resumeRemaining })}
                </button>
                {hasReviewedFiles && (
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
