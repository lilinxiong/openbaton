import { riskCheckpointLabel } from "./RiskReview.js";
import { batch } from "@preact/signals";
import { useEffect } from "preact/hooks";
import { fetchMrActivity, loadMr, type MrReviewActivity } from "../../../api";
import type { MrReviewProgress, TranslateFn } from "../../../types";
import { hydrateReviewsFromLoadResponse } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";

export function externalReviewLabel(activity: MrReviewActivity, t: TranslateFn) {
  const stages = {
    planner: "plannerRunningStatus", prefilter: "mrTaskPrefilter",
    review: "mrTaskReview", synthesis: "mrTaskSynthesis",
  } as const;
  const stage = t(stages[activity.stage]);
  return t("mrExternalReview", { stage }) + (activity.total > 0 ? ` · ${activity.done}/${activity.total}` : "");
}

export function checkpointLabel(progress: MrReviewProgress | null, t: TranslateFn) {
  if (!progress || progress.status === "completed") return null;
  const risk = riskCheckpointLabel(progress, t);
  if (risk) return risk;
  const label = progress.status === "error" ? t("mrTopbarStatusError")
    : progress.status === "cancelled" ? t("mrReviewCancelledNotice") : t("mrReviewInterrupted");
  return `${label} · ${progress.reviewedPaths.length}/${progress.totalFiles}`;
}

export async function syncExternalReview(store: MrWorkspaceStore, token: string, signal: AbortSignal) {
  const snap = store.snapshot.peek();
  const { loadRequestSeq, activeReviewSeq } = store.refs;
  const current = () => !signal.aborted && snap === store.snapshot.peek() &&
    loadRequestSeq === store.refs.loadRequestSeq && activeReviewSeq === store.refs.activeReviewSeq &&
    !store.loadingMr.peek() && !store.refreshingMr.peek() &&
    !store.refs.activeReviewAbort && !store.mrReviewSession.peek()?.running;
  if (!snap || !current()) return;
  const activity = await fetchMrActivity(token, snap.canonicalUrl, snap.head.sha, signal);
  if (!current()) return;
  if (activity) {
    store.externalReview.value = activity;
    return;
  }
  const previous = store.externalReview.peek();
  if (!previous) return;

  // Read persisted review results only. Running the normal load workflow here can
  // start auto-review and replace the user's selection or expanded file state.
  try {
    const res = await loadMr(token, {
      url: snap.canonicalUrl, expectedHeadSha: snap.head.sha,
      expectedBaseSha: snap.providerBaseSha ?? snap.base.sha,
    }, signal);
    if (!current() || previous !== store.externalReview.peek() ||
        res.snapshot.canonicalUrl !== snap.canonicalUrl || res.snapshot.head.sha !== snap.head.sha) return;
    const fingerprints = store.fingerprints.peek();
    const reviews = hydrateReviewsFromLoadResponse({ ...res, snapshot: snap, fingerprints }, store.configData.peek());
    batch(() => {
      store.refs.lastLoadedState = res.state;
      store.mrReviewSession.value = null;
      store.funnelProgress.value = null;
      store.tokenSpeeds.value = [];
      store.reviewPlan.value = res.reviewPlan ? { type: "planner_done", plan: res.reviewPlan, active: {} } : null;
      store.reviewProgress.value = res.reviewProgress ?? null;
      store.interruptedTraceId.value = res.reviewProgress?.status !== "completed" ? previous.traceId : undefined;
      store.lastReviewConfigSnapshot.value = res.lastReviewConfigSnapshot ?? null;
      store.reviewsByPath.value = reviews;
      store.triageByPath.value = new Map((res.state.fileTriages ?? [])
        .filter(entry => !entry.fingerprint || fingerprints[entry.path] === entry.fingerprint)
        .map(entry => [entry.path, entry]));
      store.comments.value = res.state.comments ?? [];
      store.markdownPath.value = res.markdownPath ?? "";
    });
  } catch (error) {
    if (current()) store.loadError.value = error instanceof Error ? error.message : String(error);
  } finally {
    if (current() && previous === store.externalReview.peek()) store.externalReview.value = null;
  }
}

export function useExternalReview(store: MrWorkspaceStore, token: string, active: boolean) {
  const snap = store.snapshot.value;
  const busy = store.loadingMr.value || store.refreshingMr.value || store.mrReviewSession.value?.running;
  useEffect(() => {
    if (!active || !snap || busy) return;
    const controller = new AbortController();
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      clearTimeout(timer);
      if (pending || document.hidden || controller.signal.aborted) return;
      pending = true;
      try {
        await syncExternalReview(store, token, controller.signal);
      } catch {
        // A failed activity check is not evidence of completion. Retry on the next tick.
      } finally {
        pending = false;
        if (!controller.signal.aborted && !document.hidden) timer = setTimeout(poll, 3000);
      }
    };
    void poll();
    document.addEventListener("visibilitychange", poll);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
  }, [store, token, active, snap, busy]);
}
