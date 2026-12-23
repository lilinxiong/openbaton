import { showRiskWorkflow } from "./RiskReview.js";
import { nextTokenSpeeds, finishTokenSpeeds } from "./TokenSpeedPanel";
import { batch } from "@preact/signals";
import { useCallback, useEffect } from "preact/hooks";
import {
  extractMrAuthRequiredPayload,
  fetchMrActivity,
  isNativeAuthBridgeAvailable,
  openNativeHostLogin,
  saveMrAuthCookies,
  streamLoadMr,
} from "../../../api";
import type {
  FileTriageEntry,
  MrAuthRequiredErrorPayload,
  MrConfigResponse,
  MrLoadResponse,
  MrSnapshot,
  TranslateFn,
} from "../../../types";
import type { FileReviewRuntimeState } from "../DiffViewer";
import { hydrateReviewsFromLoadResponse, isSameMrUrl } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";
import { afterPreparationAction, shouldDeferAutoReview, startMrPreparation } from "./mrPreparation";
import { useMrLfsAndSync } from "./useMrLfsAndSync";

export function useMrLoader(params: {
  store: MrWorkspaceStore;
  token: string;
  initialMrUrl?: string;
  t: TranslateFn;
  refreshConfig: () => Promise<MrConfigResponse | null>;
  stopActiveReviewStream: () => void;
  startHolisticMrReview: (opts?: {
    force?: boolean;
    resume?: boolean;
    incremental?: boolean;
    priorityPath?: string;
  }) => void;
  hasUncachedReviewableFiles: (
    snap: MrSnapshot,
    hydrated: Record<string, FileReviewRuntimeState>,
    cfg: MrConfigResponse,
    triages?: ReadonlyMap<string, FileTriageEntry>,
  ) => boolean;
}) {
  const {
    store,
    token,
    initialMrUrl,
    t,
    refreshConfig,
    stopActiveReviewStream,
    startHolisticMrReview,
    hasUncachedReviewableFiles,
  } = params;

  const handleAuthRequired = useCallback(
    async (
      authPayload: MrAuthRequiredErrorPayload,
      retryFn: () => Promise<void>,
      allowNativePrompt = true,
    ) => {
      if (allowNativePrompt && isNativeAuthBridgeAvailable()) {
        try {
          const result = await openNativeHostLogin({
            url: authPayload.loginUrl,
            host: authPayload.host,
            platform: authPayload.platform,
          });
          if (!result.cancelled && !result.error) {
            const cookies = result.cookies ?? [];
            if (cookies.length > 0) {
              await saveMrAuthCookies(token, {
                host: result.host || authPayload.host,
                platform: authPayload.platform,
                cookies,
              });
              await refreshConfig();
              await retryFn();
              return;
            }
            store.loadError.value = t("mrAuthFailedNotice", {
              host: authPayload.host,
              err: "No cookies captured",
            });
          } else {
            store.loadError.value = result.error
              ? t("mrAuthFailedNotice", { host: authPayload.host, err: result.error })
              : t("mrAuthCancelledNotice", { host: authPayload.host });
          }
          batch(() => {
            store.patInput.value = "";
            store.patError.value = null;
            store.authDialog.value = { auth: authPayload, retry: retryFn };
          });
          return;
        } catch (err) {
          store.loadError.value = t("mrAuthFailedNotice", {
            host: authPayload.host,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      batch(() => {
        store.patInput.value = "";
        store.patError.value = null;
        store.authDialog.value = { auth: authPayload, retry: retryFn };
      });
    },
    [store, token, refreshConfig, t],
  );

  const executeLoadMr = useCallback(
    async (rawUrl: string, refresh: boolean, allowNativePrompt = true, hydratePreview?: MrSnapshot) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;

      const isSameMr = isSameMrUrl(store.snapshot.peek()?.canonicalUrl, trimmed);
      const isDifferentMr = !refresh && !isSameMr;

      const seq = ++store.refs.loadRequestSeq;
      const prepareLocal = !hydratePreview && Boolean(store.configData.peek()?.config.workspace_dirs?.length);
      const remoteFirst = !refresh && prepareLocal;
      store.refs.prepareAbort?.abort();
      store.refs.prepareAbort = null;
      if (!hydratePreview) store.preparation.value = null;
      if (store.refs.loadAbort) {
        store.refs.loadAbort.abort();
        store.refs.loadAbort = null;
      }
      const controller = new AbortController();
      store.refs.loadAbort = controller;
      store.refs.activeLoadTargetUrl = trimmed;

      if (!hydratePreview) stopActiveReviewStream();
      const reviewSeq = store.refs.activeReviewSeq;

      batch(() => {
        if (!hydratePreview) {
          store.mrReviewSession.value = null;
          store.tokenSpeeds.value = [];
          store.summaryDismissed.value = false;
          store.authDialog.value = null;
          store.loadError.value = null;
          store.infoNotice.value = null;
        }

        if (isDifferentMr) {
          store.refs.lastLoadedState = null;
          store.snapshot.value = null;
          store.fingerprints.value = {};
          store.repoFound.value = false;
          store.refreshSummary.value = null;
          store.externalReview.value = null;
          store.interruptedTraceId.value = undefined;
          store.reviewProgress.value = null;
          store.lastReviewConfigSnapshot.value = null;
          store.readPaths.value = new Set();
          store.pointerFilesByPath.value = {};
          store.lfsStates.value = {};
          store.reviewsByPath.value = {};
          store.selectedPath.value = null;
          store.markdownPath.value = "";
          store.comments.value = [];
          store.activePopover.value = null;
          store.focusedCommentId.value = null;
          store.triageByPath.value = new Map();
          store.reviewPlan.value = null;
          store.funnelProgress.value = null;
          store.funnelStageFilter.value = "all";
          store.localSyncBusy.value = false;
          store.localSyncError.value = null;
          store.dismissedSyncKey.value = null;
          store.searchQuery.value = "";
          store.refreshingMr.value = false;
          store.loadingMr.value = true;
        } else {
          store.loadingMr.value = !refresh;
          store.refreshingMr.value = refresh;
        }

        store.loadingProgress.value = { stage: "auth", message: "" };
      });

      const autoReview = () => {
        const config = store.configData.peek();
        const snapshot = store.snapshot.peek();
        const progress = store.reviewProgress.peek();
        if (
          store.refs.loadRequestSeq !== seq || controller.signal.aborted ||
          store.refs.activeReviewSeq !== reviewSeq ||
          store.externalReview.peek() || store.mrReviewSession.peek() ||
          !snapshot ||
          store.reviewPlan.peek()?.type === "planner_error" ||
          !config?.config.enabled ||
          !config.config.auto_review ||
          progress?.status === "cancelled" ||
          (progress?.riskReview && progress.reason === "needs_verification") ||
          !hasUncachedReviewableFiles(snapshot, store.reviewsByPath.peek(), config, store.triageByPath.peek())
        ) return;

        const canResume = Boolean(
          progress &&
            progress.headSha === snapshot.head.sha &&
            progress.status !== "completed" &&
            progress.reviewedPaths.length > 0 &&
            progress.remainingCount > 0,
        );
        startHolisticMrReview({
          force: false,
          ...(canResume ? { resume: true } : {}),
          priorityPath: store.selectedPath.peek() ?? undefined,
        });
      };

      store.tokenSpeeds.value = store.tokenSpeeds.peek().filter(sample => sample.stage !== "reconcile");
      let metaCanonicalUrl = "";
      const metaReadFingerprints = new Map<string, string>();

      try {
        const res: MrLoadResponse = await streamLoadMr(token, trimmed, {
          refresh,
          remoteFirst,
          expectedHeadSha: hydratePreview?.head.sha,
          expectedBaseSha: hydratePreview?.providerBaseSha ?? hydratePreview?.base.sha,
          signal: controller.signal,
          onEvent: (ev) => {
            if (store.refs.loadRequestSeq !== seq || controller.signal.aborted) return;

            if (ev.type === "token_speed") {
              store.tokenSpeeds.value = nextTokenSpeeds(store.tokenSpeeds.peek(), ev);
              return;
            }
            if (ev.type === "progress") {
              store.loadingProgress.value = {
                stage: ev.stage,
                message: ev.message,
                loadedCount: ev.loadedCount,
                totalCount: ev.totalCount,
              };
              return;
            }

            if (hydratePreview) return;

            if (ev.type === "meta") {
              metaCanonicalUrl = ev.meta.canonicalUrl;
              metaReadFingerprints.clear();
              for (const entry of ev.state.readFiles) {
                metaReadFingerprints.set(entry.path, entry.fingerprint);
              }
              if (isDifferentMr) {
                batch(() => {
                  store.snapshot.value = {
                    url: ev.meta.url,
                    canonicalUrl: ev.meta.canonicalUrl,
                    platform: ev.meta.platform,
                    host: ev.meta.host,
                    projectPath: ev.meta.projectPath,
                    iid: ev.meta.iid,
                    title: ev.meta.title,
                    webUrl: ev.meta.webUrl,
                    base: ev.meta.base,
                    providerBaseSha: ev.meta.providerBaseSha,
                    head: ev.meta.head,
                    files: [],
                    fetchedAt: Date.now(),
                    source: ev.meta.source,
                    ...(ev.meta.localRepoStatus ? { localRepoStatus: ev.meta.localRepoStatus } : {}),
                  };
                  store.repoFound.value = ev.meta.repoFound;
                  store.markdownPath.value = ev.markdownPath ?? "";
                  store.comments.value = ev.state.comments ?? [];
                  store.urlInput.value = ev.meta.url || ev.meta.canonicalUrl;
                  store.subView.value = "review";
                });
              }
              return;
            }

            if (ev.type === "files_chunk") {
              const prevProg = store.loadingProgress.peek();
              store.loadingProgress.value = {
                stage: prevProg?.stage ?? "fetching_remote_diffs",
                message: prevProg?.message ?? "",
                loadedCount: ev.loadedCount,
                totalCount: ev.totalCount,
              };

              if (!isDifferentMr) return;

              batch(() => {
                const prevSnap = store.snapshot.peek();
                if (prevSnap && (!metaCanonicalUrl || prevSnap.canonicalUrl === metaCanonicalUrl)) {
                  const existing = new Set(prevSnap.files.map((f) => f.path));
                  const appended = ev.files.filter((f) => !existing.has(f.path));
                  if (appended.length > 0) {
                    store.snapshot.value = {
                      ...prevSnap,
                      files: [...prevSnap.files, ...appended],
                    };
                  }
                }

                store.fingerprints.value = {
                  ...store.fingerprints.peek(),
                  ...ev.fingerprints,
                };

                const chunkReadPaths: string[] = [];
                for (const f of ev.files) {
                  const expectedFp = metaReadFingerprints.get(f.path);
                  if (expectedFp && ev.fingerprints[f.path] === expectedFp) {
                    chunkReadPaths.push(f.path);
                  }
                }
                if (chunkReadPaths.length > 0) {
                  const nextRead = new Set(store.readPaths.peek());
                  for (const p of chunkReadPaths) nextRead.add(p);
                  store.readPaths.value = nextRead;
                }

                if (!store.selectedPath.peek() && ev.files.length > 0) {
                  const chunkReadSet = new Set(chunkReadPaths);
                  store.selectedPath.value =
                    ev.files.find((f) => !chunkReadSet.has(f.path))?.path ?? ev.files[0].path;
                }
              });
            }
          },
        });

        if (store.refs.loadRequestSeq !== seq || controller.signal.aborted) return;
        if (hydratePreview && (
          res.snapshot.canonicalUrl !== hydratePreview.canonicalUrl ||
          res.snapshot.head.sha !== hydratePreview.head.sha ||
          res.snapshot.source === "remote-api" ||
          store.refs.activeReviewSeq !== reviewSeq
        )) {
          autoReview();
          return;
        }
        let latestConfig = (await refreshConfig()) ?? store.configData.peek();
        if (store.refs.loadRequestSeq !== seq || controller.signal.aborted) return;
        if (hydratePreview && store.refs.activeReviewSeq !== reviewSeq) return;
        if (latestConfig && res.currentReviewConfigSnapshot && !latestConfig.currentReviewConfigSnapshot) {
          latestConfig = {
            ...latestConfig,
            currentReviewConfigSnapshot: res.currentReviewConfigSnapshot,
          };
          store.configData.value = latestConfig;
        }

        const activity = await fetchMrActivity(token, res.snapshot.canonicalUrl, res.snapshot.head.sha, controller.signal)
          .catch(() => undefined);
        if (store.refs.loadRequestSeq !== seq || controller.signal.aborted) return;
        if (hydratePreview && store.refs.activeReviewSeq !== reviewSeq) return;
        const nextComments = res.state.comments ?? [];
        const nextTriages = new Map<string, FileTriageEntry>();
        for (const entry of res.state.fileTriages ?? []) {
          if (!entry.fingerprint || res.fingerprints[entry.path] === entry.fingerprint) {
            nextTriages.set(entry.path, entry);
          }
        }
        const nextRead = new Set<string>();
        for (const entry of res.state.readFiles) {
          if (res.fingerprints[entry.path] === entry.fingerprint) {
            nextRead.add(entry.path);
          }
        }
        const hydrated = hydrateReviewsFromLoadResponse(res, latestConfig);
        const currentSelected = store.selectedPath.peek();
        const nextSelected =
          currentSelected && res.snapshot.files.some((f) => f.path === currentSelected)
            ? currentSelected
            : (res.snapshot.files.find((f) => !nextRead.has(f.path))?.path ??
              res.snapshot.files[0]?.path ??
              null);

        batch(() => {
          const sameHead = store.snapshot.peek()?.head.sha === res.snapshot.head.sha;
          store.refs.lastLoadedState = res.state;
          if (store.refs.activeReviewSeq === reviewSeq && (activity !== undefined || !sameHead)) {
            store.externalReview.value = activity ?? null;
          }
          store.snapshot.value = res.snapshot;
          store.fingerprints.value = res.fingerprints;
          store.markdownPath.value = res.markdownPath ?? "";
          store.comments.value = nextComments;
          store.activePopover.value = null;
          const prevFocused = store.focusedCommentId.peek();
          store.focusedCommentId.value =
            prevFocused && nextComments.some((c) => c.id === prevFocused) ? prevFocused : null;
          store.triageByPath.value = nextTriages;
          if (!sameHead || res.reviewProgress?.status === "completed") store.interruptedTraceId.value = undefined;
          if (!sameHead) {
            store.reviewPlan.value = null;
            store.funnelProgress.value = null;
          }
          if (res.reviewPlan && !store.reviewPlan.peek()) {
            store.reviewPlan.value = { type: "planner_done", active: {}, plan: res.reviewPlan };
          }
          // Older builds persisted completed triages but not planner failures.
          if (!store.reviewPlan.peek() && latestConfig?.config.funnel?.planner_enabled &&
              !showRiskWorkflow(latestConfig, store.riskReviewEnabled.peek(), null, res.reviewProgress ?? null) &&
              latestConfig.config.funnel.l1_enabled && !res.reviewProgress &&
              res.snapshot.files.every(f => nextTriages.get(f.path)?.fingerprint === res.fingerprints[f.path]) &&
              [...nextTriages.values()].some(entry => entry.layer === "l1" && !entry.skipDeepCr)) {
            store.reviewPlan.value = { type: "planner_error", error: "" };
          }
          store.repoFound.value = res.repoFound;
          if (res.snapshot.localRepoStatus?.state !== "behind_or_diverged") {
            store.localSyncError.value = null;
          }
          if (!hydratePreview) store.refreshSummary.value = refresh ? res.refreshSummary : null;
          store.reviewProgress.value = res.reviewProgress ?? null;
          store.lastReviewConfigSnapshot.value = res.lastReviewConfigSnapshot ?? null;
          store.pointerFilesByPath.value = {};
          store.lfsStates.value = {};
          store.readPaths.value = nextRead;
          store.reviewsByPath.value = hydrated;
          store.urlInput.value = res.snapshot.url || res.snapshot.canonicalUrl;
          if (!hydratePreview) store.subView.value = "review";
          store.selectedPath.value = nextSelected;
        });

        const deferAutoReview = Boolean(latestConfig && shouldDeferAutoReview(prepareLocal, latestConfig));
        const hydrateAfterPreparation = remoteFirst && res.snapshot.source === "remote-api";
        if (prepareLocal) {
          startMrPreparation(store, token, res.snapshot, seq, (result) => {
            const action = afterPreparationAction(
              result,
              hydrateAfterPreparation,
              deferAutoReview,
              store.refs.activeReviewSeq === reviewSeq && !store.mrReviewSession.peek(),
            );
            if (action === "hydrate") {
              void executeLoadMr(res.snapshot.canonicalUrl, true, false, res.snapshot);
            } else if (action === "review") {
              autoReview();
            }
          });
        }
        if (!deferAutoReview && !hydrateAfterPreparation) autoReview();
      } catch (err) {
        if (
          store.refs.loadRequestSeq !== seq ||
          controller.signal.aborted ||
          (err instanceof Error && err.name === "AbortError")
        ) {
          return;
        }
        if (hydratePreview) {
          autoReview();
          return;
        }
        const authPayload = extractMrAuthRequiredPayload(err);
        if (authPayload) {
          await handleAuthRequired(
            authPayload,
            () => executeLoadMr(trimmed, refresh, false),
            allowNativePrompt,
          );
          return;
        }
        store.loadError.value = err instanceof Error ? err.message : String(err);
      } finally {
        if (store.refs.loadRequestSeq === seq) {
          if (store.refs.loadAbort === controller) {
            store.refs.loadAbort = null;
          }
          store.refs.activeLoadTargetUrl = null;
          batch(() => {
            store.loadingMr.value = false;
            store.tokenSpeeds.value = finishTokenSpeeds(store.tokenSpeeds.peek(), "reconcile");
            store.refreshingMr.value = false;
            store.loadingProgress.value = null;
          });
        }
      }
    },
    [
      store,
      token,
      stopActiveReviewStream,
      refreshConfig,
      hasUncachedReviewableFiles,
      startHolisticMrReview,
      handleAuthRequired,
    ],
  );

  useEffect(() => {
    if (store.refs.hasInitializedMount) return;
    store.refs.hasInitializedMount = true;
    void refreshConfig().then(() => {
      if (
        initialMrUrl?.trim() &&
        !store.refs.hasAutoLoadedInitialUrl &&
        !store.snapshot.peek() &&
        !store.loadingMr.peek() &&
        !store.mrReviewSession.peek()?.running
      ) {
        store.refs.hasAutoLoadedInitialUrl = true;
        void executeLoadMr(initialMrUrl.trim(), false);
      }
    });
  }, [store, refreshConfig, initialMrUrl, executeLoadMr]);

  useEffect(() => () => store.refs.prepareAbort?.abort(), [store]);

  const lfsAndSync = useMrLfsAndSync({
    store,
    token,
    t,
    refreshConfig,
    executeLoadMr,
    handleAuthRequired,
  });

  return {
    handleAuthRequired,
    executeLoadMr,
    ...lfsAndSync,
  };
}
