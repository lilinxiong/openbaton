import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { createMrWorkspaceStore } from "../ui/src/components/mr/workspace/mrSignals.ts";
import { summarizeEngineRiskMap } from "../ui/src/components/mr/workspace/reviewStreamMerge.ts";
import {
  applyMrReviewStreamEvent,
  type ReviewStreamReducerContext,
} from "../ui/src/components/mr/workspace/reviewStreamReducer.ts";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs.ts";
import { createTranslator, I18N } from "../ui/src/i18n.ts";
import type { MrConfigResponse, ReviewRisk } from "../ui/src/types.ts";

describe("MR engine risk counts with unknown/unverified pill", () => {
  const UI_ROOT = path.resolve(import.meta.dir, "../ui/src");

  it("counts unknown alongside high/medium/low so sum always equals findingsCount", () => {
    assert.deepEqual(summarizeEngineRiskMap(undefined), {
      findingsCount: 0,
      riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
    });

    assert.deepEqual(summarizeEngineRiskMap(new Map<string, ReviewRisk>()), {
      findingsCount: 0,
      riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
    });

    assert.deepEqual(
      summarizeEngineRiskMap(new Map<string, ReviewRisk>([["f1\0a", "none"]])),
      {
        findingsCount: 0,
        riskCounts: { high: 0, medium: 0, low: 0, unknown: 0 },
      },
    );

    const unknownOnly = summarizeEngineRiskMap(
      new Map<string, ReviewRisk>([
        ["f1\0a", "unknown"],
        ["f1\0b", "unknown"],
        ["f2\0c", "none"],
      ]),
    );
    assert.equal(unknownOnly.findingsCount, 2);
    assert.deepEqual(unknownOnly.riskCounts, { high: 0, medium: 0, low: 0, unknown: 2 });

    const mixed = summarizeEngineRiskMap(
      new Map<string, ReviewRisk>([
        ["a\0k1", "high"],
        ["a\0k2", "medium"],
        ["a\0k3", "low"],
        ["a\0k4", "unknown"],
        ["b\0k5", "unknown"],
        ["b\0k6", "none"],
      ]),
    );
    assert.equal(mixed.findingsCount, 5);
    assert.deepEqual(mixed.riskCounts, { high: 1, medium: 1, low: 1, unknown: 2 });
    assert.equal(
      mixed.riskCounts.high +
        mixed.riskCounts.medium +
        mixed.riskCounts.low +
        (mixed.riskCounts.unknown ?? 0),
      mixed.findingsCount,
    );
  });

  it("keeps a current-run plan separate from reused and newly reviewed files", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    store.refs.activeReviewSeq = 1;
    store.mrReviewSession.value = {
      scope: "mr", running: true, paused: false, engines: {}, synthesizing: null,
      synthesisError: null, reviewedFiles: 0, totalFiles: 3, streamError: null,
    };
    const ctx: ReviewStreamReducerContext = {
      seq: 1, controller: new AbortController(), cfg: {} as MrConfigResponse,
      isLoadBalance: false, targetSet: new Set(["a", "b", "c"]),
      engineNameById: new Map(), engineKindById: new Map(),
      seenFindingKeysByEngine: new Map(), donePathsByEngine: new Map(), synthesizedPaths: new Set(),
    };
    const result = {
      engineId: "engine", engineName: "Engine", engineKind: "builtin-cli" as const,
      model: "default", updatedAt: 1, items: [],
    };
    const emit = (event: Parameters<typeof applyMrReviewStreamEvent>[2]) =>
      applyMrReviewStreamEvent(store, ctx, event);
    emit({ type: "engine_cached", engineId: "engine", path: "a", result });
    emit({ type: "engine_error", engineId: "unavailable", engineName: "Unavailable", error: "offline" });
    emit({
      type: "l2_plan", totalFiles: 3, reusedFiles: 1, reviewFiles: 2,
      engines: { engine: { reusedFiles: 1, reviewFiles: 2 }, unavailable: { reusedFiles: 0, reviewFiles: 3 } },
    });
    assert.equal(store.mrReviewSession.value?.engines.unavailable.status, "error");
    assert.equal(store.mrReviewSession.value?.engines.engine.status, "pending");
    assert.deepEqual(store.mrReviewSession.value?.l2Plan, { totalFiles: 3, reusedFiles: 1, reviewFiles: 2 });
    emit({ type: "engine_start", engineId: "engine", engineName: "Engine", model: "default", totalFiles: 2 });
    emit({ type: "engine_file_done", engineId: "engine", path: "b", result });
    emit({ type: "engine_file_done", engineId: "engine", path: "b", result });
    const engine = store.mrReviewSession.value?.engines.engine;
    assert.equal(engine?.roundTotalFiles, 2);
    assert.equal(engine?.roundReviewedFiles, 1);
    assert.equal(engine?.reusedFiles, 1);
  });

  it("tracks unknown risk updates across review stream events", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const controller = new AbortController();
    store.refs.activeReviewSeq = 1;
    store.mrReviewSession.value = {
      scope: "mr",
      running: true,
      paused: false,
      engines: {},
      synthesizing: null,
      synthesisError: null,
      reviewedFiles: 0,
      totalFiles: 1,
      streamError: null,
    };

    const ctx: ReviewStreamReducerContext = {
      seq: 1,
      controller,
      cfg: {
        config: { synthesizer_enabled: false },
      } as MrConfigResponse,
      isLoadBalance: false,
      targetSet: new Set(["src/a.ts"]),
      engineNameById: new Map([["coderabbit", "CodeRabbit"]]),
      engineKindById: new Map([["coderabbit", "builtin-cli"]]),
      seenFindingKeysByEngine: new Map(),
      donePathsByEngine: new Map(),
      synthesizedPaths: new Set(),
    };

    applyMrReviewStreamEvent(store, ctx, {
      type: "engine_start",
      engineId: "coderabbit",
      engineName: "CodeRabbit",
      totalFiles: 1,
    });
    assert.deepEqual(store.mrReviewSession.value?.engines.coderabbit?.riskCounts, {
      high: 0,
      medium: 0,
      low: 0,
      unknown: 0,
    });

    applyMrReviewStreamEvent(store, ctx, {
      type: "engine_finding",
      engineId: "coderabbit",
      engineName: "CodeRabbit",
      path: "src/a.ts",
      finding: {
        hunk: 1,
        side: "new",
        newLine: 10,
        risk: "unknown",
        reason: "Unparsed severity from CLI",
        suggestion: "Verify manually",
      },
    });
    const afterUnknown = store.mrReviewSession.value?.engines.coderabbit;
    assert.equal(afterUnknown?.findingsCount, 1);
    assert.deepEqual(afterUnknown?.riskCounts, { high: 0, medium: 0, low: 0, unknown: 1 });

    applyMrReviewStreamEvent(store, ctx, {
      type: "engine_file_done",
      engineId: "coderabbit",
      engineName: "CodeRabbit",
      path: "src/a.ts",
      result: {
        engineId: "coderabbit",
        engineName: "CodeRabbit",
        engineKind: "builtin-cli",
        model: "default",
        updatedAt: Date.now(),
        items: [
          {
            hunk: 1,
            side: "new",
            newLine: 10,
            risk: "unknown",
            reason: "Unparsed severity from CLI",
            suggestion: "Verify manually",
          },
          {
            hunk: 1,
            side: "new",
            newLine: 14,
            risk: "high",
            reason: "Null dereference",
            suggestion: "Check null",
          },
        ],
      },
    });
    const afterDone = store.mrReviewSession.value?.engines.coderabbit;
    assert.equal(afterDone?.findingsCount, 2);
    assert.deepEqual(afterDone?.riskCounts, { high: 1, medium: 0, low: 0, unknown: 1 });
  });

  it("maintains zh-CN/en i18n parity and wires unknown pill in MrFunnelPopover and CSS", () => {
    const tZh = createTranslator("zh-CN");
    const tEn = createTranslator("en");
    for (const key of ["mrRiskBadgeUnknown", "mrRiskTitleUnknown"] as const) {
      assert.ok(key in I18N["zh-CN"], `missing zh-CN key: ${key}`);
      assert.ok(key in I18N.en, `missing en key: ${key}`);
      assert.ok(I18N["zh-CN"][key].trim().length > 0);
      assert.ok(I18N.en[key].trim().length > 0);
    }
    assert.equal(tZh("mrRiskBadgeUnknown"), "待确认");
    assert.equal(tEn("mrRiskBadgeUnknown"), "Unverified");
    assert.deepEqual(Object.keys(I18N["zh-CN"]).sort(), Object.keys(I18N.en).sort());

    const popoverSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/MrFunnelPopover.tsx"),
      "utf8",
    );
    assert.ok(popoverSrc.includes("(eng.riskCounts.unknown ?? 0) > 0"));
    assert.ok(popoverSrc.includes("mr-risk-pill-unknown"));
    assert.ok(popoverSrc.includes('t("mrRiskBadgeUnknown")'));
    assert.ok(popoverSrc.includes('t("mrRiskTitleUnknown")'));

    const workspaceCss = fs.readFileSync(
      path.join(UI_ROOT, "styles/mr-workspace.css"),
      "utf8",
    );
    assert.ok(workspaceCss.includes(".mr-risk-pill-unknown"));
  });
});
