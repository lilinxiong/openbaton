import { describe, expect, test } from "bun:test";
import { createTranslator } from "../ui/src/i18n";
import { resolveL1Diagnostics } from "../ui/src/components/mr/workspace/helpers";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals";
import { applyFunnelStageEvent } from "../ui/src/components/mr/workspace/reviewStreamMerge";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs";

describe("L1 request progress", () => {
  test("merges request metrics and resolves diagnostics, including zero values", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const common = {
      type: "funnel_stage" as const,
      totalFiles: 20,
      l0Filtered: 0,
      l1Filtered: 0,
      deepCrFiles: 20,
    };
    const resolve = () => resolveL1Diagnostics({
      funnelProgress: store.funnelProgress.value,
      l1FilteredCount: 0,
      triageByPath: store.triageByPath.value,
      mrReviewSession: null,
      configData: null,
      t: createTranslator("en"),
    });

    applyFunnelStageEvent(store, {
      ...common,
      stage: "l1_progress",
      l1Done: 0,
      l1Total: 20,
      l1RequestsDone: 0,
      l1RequestsTotal: 12,
      l1InFlight: 4,
      l1Concurrency: 4,
      l1EtaSeconds: 48,
    });
    expect(resolve()).toMatchObject({
      requestsDone: 0,
      requestsTotal: 12,
      inFlight: 4,
      concurrency: 4,
      etaSeconds: 48,
    });

    applyFunnelStageEvent(store, {
      ...common,
      stage: "l1_progress",
      l1RequestsDone: 12,
      l1InFlight: 0,
      l1EtaSeconds: 0,
    });
    expect(resolve()).toMatchObject({
      requestsDone: 12,
      requestsTotal: 12,
      inFlight: 0,
      concurrency: 4,
      etaSeconds: 0,
    });

    applyFunnelStageEvent(store, { ...common, stage: "l0" });
    expect(resolve().requestsDone).toBeUndefined();
    expect(resolve().concurrency).toBeUndefined();
    expect(resolve().etaSeconds).toBeUndefined();
  });

  test("translates request estimate, concurrency and time in each language", () => {
    for (const language of ["en", "zh-CN"] as const) {
      const t = createTranslator(language);
      expect(t("mrFunnelL1Requests", { done: 4, total: 12 })).toMatch(/4.*12/);
      expect(t("mrFunnelL1Concurrency", { active: 2, concurrency: 8 })).toMatch(/2.*8/);
      expect(t("mrFunnelL1Eta", { seconds: 45 })).toContain("45");
    }
  });
});
