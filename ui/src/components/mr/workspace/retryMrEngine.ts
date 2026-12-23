import { retryMrReviewEngine } from "../../../api";
import { computeMrReviewDrift } from "./helpers";
import type { MrWorkspaceStore } from "./mrSignals";
import type { StartReviewStreamOptions } from "./prepareMrReviewStreamStart";

export function canRetryMrEngine(store: MrWorkspaceStore, engineId: string): boolean {
  const session = store.mrReviewSession.value;
  const config = store.configData.value;
  const snapshot = store.snapshot.value;
  const engine = session?.engines[engineId];
  if (store.externalReview.value || !session || !snapshot || !config || !engine || store.loadingMr.value ||
      session.scope !== "mr" || session.cancelled || session.headSha !== snapshot.head.sha ||
      config.config.mode !== "cross_review" || engine.status !== "error" || engine.retryPending ||
      !config.engines.some((entry) => entry.enabled && entry.id === engineId)) return false;
  if (!session.startedWithConfigSnapshot || !config.currentReviewConfigSnapshot) return false;
  return !computeMrReviewDrift(session.startedWithConfigSnapshot, config.currentReviewConfigSnapshot)?.hasDrift;
}

export async function retryMrEngine(
  store: MrWorkspaceStore,
  token: string,
  engineId: string,
  runReviewStream: (options: StartReviewStreamOptions) => void,
): Promise<void> {
  if (!canRetryMrEngine(store, engineId)) return;
  const session = store.mrReviewSession.peek()!;
  const snapshot = store.snapshot.peek()!;
  if (!session.running) {
    runReviewStream({
      scope: "mr", targetPaths: snapshot.files.map((file) => file.path),
      retryEngineId: engineId, force: false, resume: false,
    });
    return;
  }
  if (!session.reviewId) return;
  const seq = store.refs.activeReviewSeq;
  const update = (retryPending: boolean, retryError?: string) => {
    const current = store.mrReviewSession.peek();
    if (!current || current.reviewId !== session.reviewId || store.refs.activeReviewSeq !== seq ||
        current.cancelled || current.engines[engineId]?.status !== "error") return;
    store.mrReviewSession.value = {
      ...current,
      engines: {
        ...current.engines,
        [engineId]: { ...current.engines[engineId], retryPending, retryError },
      },
    };
  };
  update(true);
  try {
    const response = await retryMrReviewEngine(token, { reviewId: session.reviewId, engineId });
    if (!response.ok) throw new Error("Retry request rejected");
  } catch (error) {
    update(false, error instanceof Error ? error.message : String(error));
  }
}
