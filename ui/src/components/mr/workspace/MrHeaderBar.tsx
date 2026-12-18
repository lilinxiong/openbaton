/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import { useEffect, useRef } from "preact/hooks";
import type { TranslateFn } from "../../../types";
import type { MrViewPrefsLocal } from "../viewPrefs";
import { isSameMrUrl } from "./helpers";
import { MrFunnelPopover } from "./MrFunnelPopover";
import { MrReviewDocDrawer } from "./MrReviewDocDrawer";
import { MrSwitcherPopover } from "./MrSwitcherPopover";
import { useMrStore } from "./mrSignals";

export interface MrHeaderBarProps {
  t: TranslateFn;
  mainSidebarCollapsed: boolean;
  onToggleMainSidebar: () => void;
  onExecuteLoadMr: (rawUrl: string, refresh: boolean) => Promise<void>;
  onLocalPullRebase: () => Promise<void>;
  onUpdateViewPref: (patch: Partial<MrViewPrefsLocal>) => void;
  onTogglePause: () => void;
  onStartHolisticReview: (opts: { force?: boolean; priorityPath?: string }) => void;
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
  onStartHolisticReview,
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
  const funnelProgress = store.funnelProgress.value;
  const funnelStats = store.funnelStats.value;
  const reviewedCount = store.reviewedCount.value;
  const totalFindingsCount = store.totalFindingsCount.value;
  const sessionFindingsCount = store.sessionFindingsCount.value;
  const markdownPath = store.markdownPath.value;
  const comments = store.comments.value;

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
  const isFunnelL1Running =
    Boolean(activeMrSession?.running) &&
    (!funnelProgress ||
      funnelProgress.stage === "l0" ||
      funnelProgress.stage === "l1_start" ||
      funnelProgress.stage === "l1_progress");

  const statusPillVariant =
    isFunnelL1Running || activeMrSession?.synthesizing || activeMrSession?.running
      ? "is-running"
      : activeMrSession?.streamError
        ? "is-error"
        : activeMrSession?.paused
          ? "is-warn"
          : configData?.config.enabled && (reviewedCount > 0 || activeMrSession)
            ? "is-done"
            : "";

  const statusPillLabel = isFunnelL1Running
    ? t("mrTopbarStatusFunnelL1")
    : activeMrSession?.synthesizing
      ? t("mrTopbarStatusSynth")
      : activeMrSession?.running
        ? t("mrTopbarStatusDeepCr", {
            done: reviewedCount,
            total: reviewableCount,
            findings: sessionFindingsCount,
          })
        : activeMrSession?.paused
          ? `⏸ ${t("mrTopbarStatusPaused", { findings: sessionFindingsCount })}`
          : activeMrSession?.streamError
            ? `⚠ ${t("mrTopbarStatusError")}`
            : !configData?.config.enabled
              ? t("mrTopbarStatusDisabled")
              : (activeMrSession && !activeMrSession.running) || reviewedCount > 0
                ? `✓ ${t("mrTopbarStatusDone", {
                    done: reviewedCount,
                    total: snapshot?.files.length ?? reviewableCount,
                    findings: totalFindingsCount,
                  })}`
                : t("mrTopbarStatusIdle", {
                    done: reviewableCount,
                    total: snapshot?.files.length ?? reviewableCount,
                  });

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
                  activeMrSession?.running) && (
                  <span class="mr-mini-spinner" aria-hidden="true" />
                )}
                <span>{statusPillLabel}</span>
                <span class="mr-pill-caret">{activePopover === "status" ? "▴" : "▾"}</span>
              </button>

              {activePopover === "status" && (
                <MrFunnelPopover
                  t={t}
                  snapshot={snapshot}
                  isFunnelL1Running={isFunnelL1Running}
                  onUpdateViewPref={onUpdateViewPref}
                  onTogglePause={onTogglePause}
                  onStartHolisticReview={onStartHolisticReview}
                  onNextRiskJump={onNextRiskJump}
                />
              )}
            </div>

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
