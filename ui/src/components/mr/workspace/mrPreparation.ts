import { batch } from "@preact/signals";
import { prepareMr } from "../../../api";
import type { MrConfigResponse, MrPrepareResponse, MrSnapshot } from "../../../types";
import type { MrWorkspaceStore } from "./mrSignals";

export function shouldDeferAutoReview(
  prepareLocal: boolean,
  config: MrConfigResponse,
): boolean {
  return prepareLocal && config.engines.some(
    (engine) => engine.enabled && engine.kind === "plugin" && engine.id === "coderabbit",
  );
}

export function afterPreparationAction(
  result: MrPrepareResponse,
  hydratePreview: boolean,
  deferReview: boolean,
  reviewUnchanged: boolean,
): "hydrate" | "review" | "none" {
  if (!reviewUnchanged || result.state === "preparing") return "none";
  if (hydratePreview && result.state === "ready") return "hydrate";
  if ((hydratePreview || deferReview) && (result.state !== "error" || !deferReview)) {
    return "review";
  }
  return "none";
}

export function startMrPreparation(
  store: MrWorkspaceStore,
  token: string,
  snapshot: MrSnapshot,
  seq: number,
  onComplete?: (result: MrPrepareResponse) => void,
): void {
  store.refs.prepareAbort?.abort();
  const controller = new AbortController();
  store.refs.prepareAbort = controller;
  const request = { canonicalUrl: snapshot.canonicalUrl, headSha: snapshot.head.sha };
  const isCurrent = () => {
    const current = store.snapshot.peek();
    return !controller.signal.aborted && store.refs.loadRequestSeq === seq &&
      current?.canonicalUrl === request.canonicalUrl && current.head.sha === request.headSha;
  };
  store.preparation.value = { state: "preparing" };

  const poll = async () => {
    try {
      const result = await prepareMr(token, request, controller.signal);
      if (!isCurrent()) return;
      batch(() => {
        store.preparation.value = result;
        if (result.localRepoStatus) {
          store.repoFound.value = result.localRepoStatus.state !== "not_found";
          const current = store.snapshot.peek();
          if (current) store.snapshot.value = { ...current, localRepoStatus: result.localRepoStatus };
        }
      });
      if (result.state !== "preparing" && isCurrent()) onComplete?.(result);
      if (result.state === "preparing") {
        const timer = setTimeout(() => {
          controller.signal.removeEventListener("abort", cancelTimer);
          if (isCurrent()) void poll();
        }, 750);
        const cancelTimer = () => clearTimeout(timer);
        controller.signal.addEventListener("abort", cancelTimer, { once: true });
      }
    } catch (error) {
      if (isCurrent()) {
        const result: MrPrepareResponse = {
          state: "error",
          error: error instanceof Error ? error.message : String(error),
        };
        store.preparation.value = result;
        onComplete?.(result);
      }
    }
  };
  void poll();
}
