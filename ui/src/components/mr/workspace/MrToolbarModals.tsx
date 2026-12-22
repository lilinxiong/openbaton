/** @jsxImportSource preact */
import { batch } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { isNativeAuthBridgeAvailable } from "../../../api";
import type { MrAuthRequiredErrorPayload, TranslateFn } from "../../../types";
import { TokenSpeedPanel } from "./TokenSpeedPanel";
import { formatLoadStageLabel } from "./helpers";
import { useMrStore } from "./mrSignals";
import { MrPrepareNotes } from "./MrPrepareNotes";

export interface MrTopBannersProps {
  t: TranslateFn;
  onLocalPullRebase: () => Promise<void>;
}

export function MrTopBanners({ t, onLocalPullRebase }: MrTopBannersProps) {
  const store = useMrStore();
  const snapshot = store.snapshot.value;
  const loadingMr = store.loadingMr.value;
  const refreshingMr = store.refreshingMr.value;
  const loadingProgress = store.loadingProgress.value;
  const showLocalSyncBar = store.showLocalSyncBar.value;
  const localSyncKey = store.localSyncKey.value;
  const localSyncBusy = store.localSyncBusy.value;
  const localSyncError = store.localSyncError.value;
  const preparation = store.preparation.value;
  const prepareTarget = snapshot && t("mrPrepareTarget", {
    branch: snapshot.head.ref || "HEAD",
    sha: snapshot.head.sha.slice(0, 7),
  });
  const preparePercent = preparation && typeof preparation.percent === "number" && Number.isFinite(preparation.percent)
    ? Math.round(Math.max(0, Math.min(100, preparation.percent))) : undefined;
  const configData = store.configData.value;
  const enabledEngines = store.enabledEngines.value;
  const mrReviewSession = store.mrReviewSession.value;
  const summaryDismissed = store.summaryDismissed.value;
  const refreshSummary = store.refreshSummary.value;
  const infoNotice = store.infoNotice.value;
  const loadError = store.loadError.value;
  const reconcileSpeeds = store.tokenSpeeds.value.filter(sample => sample.stage === "reconcile");

  useEffect(() => {
    if (!refreshSummary) return;
    const timer = setTimeout(() => {
      if (store.refreshSummary.peek() === refreshSummary) store.refreshSummary.value = null;
    }, 5000);
    return () => clearTimeout(timer);
  }, [refreshSummary, store]);

  const localSyncSuccess = t("mrLocalSyncSuccess");
  useEffect(() => {
    if (infoNotice !== localSyncSuccess) return;
    const timer = setTimeout(() => {
      if (store.infoNotice.peek() === infoNotice) store.infoNotice.value = null;
    }, 5000);
    return () => clearTimeout(timer);
  }, [infoNotice, localSyncSuccess, store]);

  return (
    <>
      {snapshot && (loadingMr || refreshingMr) && loadingProgress && (
        <div class="mr-load-progress-bar" role="status" aria-live="polite">
          <span class="mr-mini-spinner" aria-hidden="true" />
          <span class="mr-load-progress-text">
            {refreshingMr
              ? t("mrRefreshingProgress", {
                  stage: formatLoadStageLabel(loadingProgress, t),
                })
              : formatLoadStageLabel(loadingProgress, t)}
          </span>
          <TokenSpeedPanel t={t} samples={reconcileSpeeds} />
          <div class="mr-load-progress-track" aria-hidden="true">
            <div
              class={`mr-load-progress-fill ${
                loadingProgress.totalCount && loadingProgress.totalCount > 0
                  ? ""
                  : "indeterminate"
              }`}
              style={
                loadingProgress.totalCount && loadingProgress.totalCount > 0
                  ? {
                      width: `${Math.min(
                        100,
                        Math.round(
                          ((loadingProgress.loadedCount ?? 0) / loadingProgress.totalCount) * 100,
                        ),
                      )}%`,
                    }
                  : undefined
              }
            />
          </div>
        </div>
      )}

      {snapshot && !loadingMr && !refreshingMr && reconcileSpeeds.some(sample => sample.tools) && (
        <div class="notice mr-top-banner" role="status">
          <div>
            <strong>{t("mrReconcileToolSummary")}</strong>
            <TokenSpeedPanel t={t} samples={reconcileSpeeds} />
          </div>
          <button type="button" class="btn btn-sm" onClick={() => {
            store.tokenSpeeds.value = store.tokenSpeeds.peek().filter(sample => sample.stage !== "reconcile");
          }}>{t("dismiss")}</button>
        </div>
      )}

      {snapshot && preparation?.state === "preparing" && (
        <div class="notice mr-top-banner mr-prepare-progress" role="status" aria-live="polite">
          <span class="mr-mini-spinner" aria-hidden="true" />
          <div class="mr-prepare-progress-text">
            <strong>{preparation.stage ? t(`mrPrepareStage_${preparation.stage}`) : t("mrPreparingRepo")}</strong>
            <span>{prepareTarget}</span>
            {preparation.progressKind && <span>{t(`mrPrepareKind_${preparation.progressKind}`)}</span>}
          </div>
          <progress max={100} value={preparePercent} aria-label={t("mrPreparingRepo")} />
          {preparePercent !== undefined && <span>{preparePercent}%</span>}
        </div>
      )}
      {snapshot && preparation?.state === "error" && (
        <div class="notice error mr-top-banner" role="status">
          <span>{t("mrPrepareRepoError", { err: preparation.error ?? "" })}</span>
          <button type="button" class="btn btn-sm" onClick={() => {
            store.preparation.value = null;
          }}>{t("dismiss")}</button>
        </div>
      )}

      {snapshot && preparation?.state === "ready" && !preparation.notes?.length && (
        <div class="notice mr-top-banner mr-prepare-completed" role="status">
          <strong>{t("mrPrepareReady")}</strong><span>{prepareTarget}</span>
        </div>
      )}
      {snapshot && preparation?.state === "ready" && Boolean(preparation.notes?.length) && (
        <MrPrepareNotes
          key={snapshot.canonicalUrl + snapshot.head.sha}
          notes={preparation.notes!}
          snapshot={snapshot}
          target={prepareTarget ?? ""}
          t={t}
        />
      )}

      {showLocalSyncBar && snapshot?.localRepoStatus && (
        <div class="mr-local-sync-bar" id="mr-local-sync-bar" role="status">
          <div class="mr-local-sync-text">
            <span aria-hidden="true">⚠</span>
            <span>
              {t("mrLocalSyncPrompt", {
                branch:
                  snapshot.localRepoStatus.currentBranch ||
                  snapshot.localRepoStatus.sourceBranch ||
                  snapshot.head.ref ||
                  "HEAD",
                localSha: (snapshot.localRepoStatus.localHeadSha || "").slice(0, 7) || "—",
                remoteSha:
                  (snapshot.localRepoStatus.remoteHeadSha || snapshot.head.sha || "").slice(
                    0,
                    7,
                  ) || "—",
              })}
            </span>
          </div>
          <div class="mr-local-sync-actions">
            <button
              type="button"
              id="btn-mr-local-pull-rebase"
              class="btn btn-sm btn-primary"
              disabled={localSyncBusy || Boolean(snapshot.localRepoStatus.dirty)}
              title={snapshot.localRepoStatus.dirty ? t("mrLocalSyncDirtyTooltip") : undefined}
              onClick={() => void onLocalPullRebase()}
            >
              {localSyncBusy && <span class="mr-mini-spinner" aria-hidden="true" />}
              <span>
                {localSyncBusy ? t("mrLocalSyncingBtn") : t("mrLocalPullRebaseBtn")}
              </span>
            </button>
            <button
              type="button"
              id="btn-mr-local-sync-dismiss"
              class="btn btn-sm"
              disabled={localSyncBusy}
              onClick={() => {
                batch(() => {
                  if (localSyncKey) store.dismissedSyncKey.value = localSyncKey;
                  store.localSyncError.value = null;
                });
              }}
            >
              {t("mrLocalSyncDismissBtn")}
            </button>
          </div>
        </div>
      )}

      {localSyncError && (
        <div class="notice error mr-top-banner" id="mr-local-sync-error">
          <span>{localSyncError}</span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              store.localSyncError.value = null;
            }}
          >
            {t("dismiss")}
          </button>
        </div>
      )}

      {configData?.config.enabled && enabledEngines.length === 0 && (
        <div class="notice warning mr-top-banner">
          <span>{t("mrNoEngineEnabledWarn")}</span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              store.subView.value = "settings";
            }}
          >
            {t("mrSubViewSettings")}
          </button>
        </div>
      )}

      {mrReviewSession?.summary && !mrReviewSession.running && !summaryDismissed && (
        <div class="notice info mr-top-banner mr-holistic-summary-banner">
          <span>
            <strong>{t("mrHolisticSummaryLabel")}</strong> {mrReviewSession.summary}
          </span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              store.summaryDismissed.value = true;
            }}
          >
            {t("dismiss")}
          </button>
        </div>
      )}

      {refreshSummary && (
        <div class="notice info mr-top-banner">
          <span>
            {t("mrRefreshBanner", refreshSummary as unknown as Record<string, number>)}
            {(refreshSummary.prunedCommentsCount ?? 0) > 0 && (
              <>
                {" "}
                <strong>
                  {t("mrRefreshPrunedSuffix", {
                    count: refreshSummary.prunedCommentsCount!,
                  })}
                </strong>
              </>
            )}
          </span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              store.refreshSummary.value = null;
            }}
          >
            {t("dismiss")}
          </button>
        </div>
      )}

      {infoNotice && (
        <div class="notice info mr-top-banner">
          <span>{infoNotice}</span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              store.infoNotice.value = null;
            }}
          >
            {t("dismiss")}
          </button>
        </div>
      )}

      {loadError && (
        <div class="notice error mr-top-banner">
          <span>{loadError}</span>
          <button
            type="button"
            class="btn btn-sm"
            onClick={() => {
              store.loadError.value = null;
            }}
          >
            {t("dismiss")}
          </button>
        </div>
      )}
    </>
  );
}

export interface MrAuthModalProps {
  t: TranslateFn;
  onPatSubmit: (e: Event) => Promise<void>;
  onRetryNativeAuth: (
    authPayload: MrAuthRequiredErrorPayload,
    retryFn: () => Promise<void>,
    allowNativePrompt?: boolean,
  ) => Promise<void>;
}

export function MrAuthModal({ t, onPatSubmit, onRetryNativeAuth }: MrAuthModalProps) {
  const store = useMrStore();
  const authDialog = store.authDialog.value;
  const patInput = store.patInput.value;
  const patSubmitting = store.patSubmitting.value;
  const patError = store.patError.value;

  if (!authDialog) return null;

  return (
    <div
      class="modal-backdrop"
      onClick={(e) => {
        if (e.target === e.currentTarget && !patSubmitting) {
          store.authDialog.value = null;
        }
      }}
    >
      <div class="modal-dialog" role="dialog" aria-modal="true">
        <div class="modal-header">
          <span class="dot warn" aria-hidden="true" />
          <h3 class="modal-title">{t("mrAuthModalTitle")}</h3>
        </div>
        <p class="modal-body">
          {t("mrAuthModalDesc", {
            host: authDialog.auth.host,
            platform: authDialog.auth.platform,
          })}
        </p>
        <div class="field-hint">
          {authDialog.auth.platform === "github"
            ? t("mrAuthTokenHintGitHub")
            : t("mrAuthTokenHintGitLab")}
        </div>

        {patError && <div class="notice error">{patError}</div>}

        <form onSubmit={(e) => void onPatSubmit(e)}>
          <div class="field">
            <label class="field-label">{t("mrAuthTokenInputLabel")}</label>
            <input
              type="password"
              autocomplete="off"
              class="input mono"
              value={patInput}
              placeholder={t("mrAuthTokenInputPlaceholder")}
              onInput={(e) => {
                store.patInput.value = (e.currentTarget as HTMLInputElement).value;
              }}
            />
          </div>
          <div class="modal-actions" style={{ marginTop: "14px" }}>
            {isNativeAuthBridgeAvailable() ? (
              <button
                type="button"
                class="btn"
                disabled={patSubmitting}
                onClick={() => {
                  const pending = authDialog;
                  store.authDialog.value = null;
                  void onRetryNativeAuth(pending.auth, pending.retry, true);
                }}
              >
                {t("mrAuthRetryNativeBtn")}
              </button>
            ) : (
              <span />
            )}
            <div class="modal-actions-right">
              <button
                type="button"
                class="btn"
                disabled={patSubmitting}
                onClick={() => {
                  store.authDialog.value = null;
                }}
              >
                {t("mrCancelBtn")}
              </button>
              <button
                type="submit"
                class="btn btn-primary"
                disabled={patSubmitting || !patInput.trim()}
              >
                {t("mrAuthSubmitTokenBtn")}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
