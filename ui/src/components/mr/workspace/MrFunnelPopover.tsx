/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import { useCallback, useMemo } from "preact/hooks";
import type { MrSnapshot, TranslateFn } from "../../../types";
import type { FunnelStageFilter } from "../FileTreeSidebar";
import type { MrViewPrefsLocal } from "../viewPrefs";
import { basenameOfPath, computeFunnelInspection, resolveL1Diagnostics } from "./helpers";
import { useMrStore } from "./mrSignals";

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
  const hideFunnelFiltered = store.hideFunnelFiltered.value;
  const hidePureMove = store.hidePureMove.value;

  const funnelInspection = useMemo(
    () => computeFunnelInspection(snapshot, triageByPath, t),
    [snapshot, triageByPath, t],
  );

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
      if (stage === "prefilter" && (hideFunnelFiltered || hidePureMove)) {
        onUpdateViewPref({ hideFunnelFiltered: false, hidePureMove: false });
      } else if (stage === "all" && hideFunnelFiltered) {
        onUpdateViewPref({ hideFunnelFiltered: false });
      }
    },
    [store, hideFunnelFiltered, hidePureMove, onUpdateViewPref],
  );

  const reviewableCount = funnelStats.deepCrFiles;

  return (
    <div
      class="mr-popover mr-popover-status mr-popover-right"
      role="dialog"
      aria-label={t("mrPopoverFunnelTitle")}
    >
      <div class="mr-popover-header">
        <span class="mr-popover-title">{t("mrPopoverFunnelTitle")}</span>
        <span class="badge">
          {t("mrStatusBarRead", {
            read: readPaths.size,
            total: snapshot.files.length,
          })}
        </span>
      </div>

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

          {funnelInspection.prefilterFiles.length === 0 ? (
            <div class="mr-funnel-inspector-empty">{t("mrFunnelPrefilterEmpty")}</div>
          ) : (
            <div class="mr-funnel-file-list">
              {funnelInspection.prefilterFiles.map((item) => (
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
                      {item.categoryLabel && <span class="badge">{item.categoryLabel}</span>}
                    </span>
                  </div>
                  {item.reason && <span class="mr-funnel-file-reason">{item.reason}</span>}
                </button>
              ))}
            </div>
          )}

          <div class="mr-funnel-inspector-footer">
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

      {funnelProgress?.message && isFunnelL1Running && (
        <div class="field-hint" style={{ marginBottom: "8px" }}>
          {funnelProgress.message}
          {activeFocusFile ? ` (${activeFocusFile})` : ""}
        </div>
      )}

      <div class="mr-popover-section-label">{t("mrPopoverEnginesTitle")}</div>
      {engineEntries.length === 0 ? (
        <div class="field-hint" style={{ marginBottom: "8px" }}>
          {t("mrPopoverNoActiveEngines")}
        </div>
      ) : (
        <div class="mr-popover-engine-list">
          {engineEntries.map((eng) => (
            <div key={eng.engineId} class="mr-popover-engine-row">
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
                  {eng.status}
                </span>
              </div>
              <div class="mr-popover-engine-meta">
                {eng.findingsCount > 0 && <span class="badge custom">{eng.findingsCount}</span>}
                {eng.currentPath && eng.status === "running" && (
                  <span class="field-hint mono">{basenameOfPath(eng.currentPath)}</span>
                )}
                {eng.error && (
                  <span class="field-error mr-engine-error-msg" title={eng.error}>
                    {eng.error}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {mrReviewSession?.synthesizing && (
        <div class="notice info" style={{ marginTop: "6px", padding: "6px 8px" }}>
          <span class="mr-mini-spinner" aria-hidden="true" />{" "}
          {t("mrStatusBarSynthesizing", {
            name: mrReviewSession.synthesizing.engineName,
          })}
        </div>
      )}
      {(mrReviewSession?.synthesisError || mrReviewSession?.streamError) && (
        <div
          class="notice error mr-engine-error-msg"
          style={{ marginTop: "6px", padding: "6px 8px" }}
        >
          {mrReviewSession.synthesisError || mrReviewSession.streamError}
        </div>
      )}
      {!mrReviewSession?.running && canResumeReview && reviewProgress && (
        <div
          class="notice info"
          style={{ marginTop: "6px", padding: "6px 8px" }}
        >
          {t("mrResumeCheckpointHint", {
            done: reviewProgress.reviewedPaths.length,
            total: reviewProgress.totalFiles,
            remaining: reviewProgress.remainingCount,
          })}
        </div>
      )}

      <div class="mr-popover-actions">
        {configData?.config.enabled && enabledEngines.length > 0 && (
          <>
            {mrReviewSession?.running ? (
              <button
                type="button"
                class="btn btn-sm mr-cancel-review-btn"
                onClick={onCancelReview}
              >
                {t("mrCancelReviewBtn")}
              </button>
            ) : canResumeReview && reviewProgress ? (
              <>
                <button
                  type="button"
                  class="btn btn-sm btn-primary mr-resume-review-btn"
                  onClick={() => {
                    store.activePopover.value = null;
                    onStartHolisticReview({
                      force: false,
                      resume: true,
                      priorityPath: store.selectedPath.peek() ?? undefined,
                    });
                  }}
                >
                  {t("mrResumeReviewBtn", { remaining: reviewProgress.remainingCount })}
                </button>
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
              </>
            ) : (
              snapshot.files.length > 0 && (
                <button
                  type="button"
                  class="btn btn-sm btn-primary"
                  onClick={() => {
                    store.activePopover.value = null;
                    onStartHolisticReview({
                      force: reviewableCount > 0 && reviewedCount >= reviewableCount,
                      resume: false,
                      priorityPath: store.selectedPath.peek() ?? undefined,
                    });
                  }}
                >
                  {reviewableCount > 0 && reviewedCount >= reviewableCount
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
