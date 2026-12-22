import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { buildAdoptFindingInput } from "../ui/src/components/mr/HunkReviewCard.tsx";
import {
  collectFileLevelAiFindings,
  partitionHunkAnnotations,
} from "../ui/src/components/mr/diff/diff-helpers.tsx";
import {
  buildSplitDiffRows,
  getFileSummaryRisk,
  parseUnifiedDiffHunks,
  resolveSynthesisVerdict,
  shouldShowOriginalRisk,
} from "../ui/src/components/mr/diffUtils.ts";
import { countNonNoneItems } from "../ui/src/components/mr/workspace/helpers.ts";
import type { FileReviewRuntimeState } from "../ui/src/components/mr/diff/viewer-types.ts";
import { createTranslator, I18N } from "../ui/src/i18n.ts";
import type { ReviewHunkItem, SynthesizedReviewResult } from "../ui/src/types.ts";

describe("MR synthesis verdicts UI logic and i18n", () => {
  const UI_ROOT = path.resolve(import.meta.dir, "../ui/src");

  const NEW_VERDICT_KEYS = [
    "mrVerdictAdopted",
    "mrVerdictRejected",
    "mrVerdictNeedsVerification",
    "mrVerdictFilterAll",
    "mrVerdictFilterAdopted",
    "mrVerdictFilterRejected",
    "mrVerdictFilterNeedsVerification",
    "mrSynthSourcesLabel",
    "mrSynthSourcesTitle",
    "mrOriginalRiskLabel",
    "mrFunnelSynthVerdictsLabel",
    "mrFunnelSynthVerdictsEmpty",
  ] as const;

  it("maintains zh-CN and en i18n key and placeholder parity for all synthesis verdict keys", () => {
    const extractPlaceholders = (s: string) =>
      Array.from(s.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (m) => m[1]).sort();

    for (const key of NEW_VERDICT_KEYS) {
      assert.ok(key in I18N["zh-CN"], `missing zh-CN key: ${key}`);
      assert.ok(key in I18N.en, `missing en key: ${key}`);
      const zhVal = I18N["zh-CN"][key];
      const enVal = I18N.en[key];
      assert.ok(zhVal.trim().length > 0, `empty zh-CN.${key}`);
      assert.ok(enVal.trim().length > 0, `empty en.${key}`);
      assert.deepEqual(
        extractPlaceholders(zhVal),
        extractPlaceholders(enVal),
        `placeholder mismatch for ${key}`,
      );
    }

    assert.deepEqual(Object.keys(I18N["zh-CN"]).sort(), Object.keys(I18N.en).sort());
  });

  it("resolves synthesis verdicts cleanly with legacy SQLite v1 backward compatibility", () => {
    assert.equal(
      resolveSynthesisVerdict({ hunk: 1, risk: "high", verdict: "adopted", reason: "r", suggestion: "" }),
      "adopted",
    );
    assert.equal(
      resolveSynthesisVerdict({
        hunk: 1,
        risk: "none",
        verdict: "rejected",
        originalRisk: "high",
        reason: "false positive",
        suggestion: "",
      }),
      "rejected",
    );
    assert.equal(
      resolveSynthesisVerdict({
        hunk: 1,
        risk: "medium",
        verdict: "needs_verification",
        reason: "check caller",
        suggestion: "",
      }),
      "needs_verification",
    );
    // Legacy v1 rows without verdict
    assert.equal(
      resolveSynthesisVerdict({ hunk: 1, risk: "low", reason: "legacy issue", suggestion: "" }),
      "adopted",
    );
    assert.equal(
      resolveSynthesisVerdict({ hunk: 0, side: "file", risk: "none", reason: "clean summary", suggestion: "" }),
      null,
    );

    assert.equal(
      shouldShowOriginalRisk({
        hunk: 1,
        risk: "none",
        verdict: "rejected",
        originalRisk: "high",
        reason: "fp",
        suggestion: "",
      }),
      true,
    );
    assert.equal(
      shouldShowOriginalRisk({
        hunk: 1,
        risk: "low",
        verdict: "adopted",
        originalRisk: "high",
        reason: "downgraded",
        suggestion: "",
      }),
      true,
    );
    assert.equal(
      shouldShowOriginalRisk({
        hunk: 1,
        risk: "high",
        verdict: "adopted",
        originalRisk: "high",
        reason: "unchanged",
        suggestion: "",
      }),
      false,
    );
  });

  it("ignores verdict: 'rejected' items in getFileSummaryRisk and countNonNoneItems", () => {
    const synthesisOnlyRejected: SynthesizedReviewResult = {
      synthesizerEngineId: "codex",
      synthesizerName: "Codex",
      model: "gpt-5",
      inputsHash: "h1",
      updatedAt: 1,
      items: [
        {
          hunk: 1,
          risk: "none",
          verdict: "rejected",
          originalRisk: "high",
          reason: "false positive",
          suggestion: "",
        },
        {
          hunk: 1,
          risk: "high",
          verdict: "rejected",
          originalRisk: "high",
          reason: "rejected even if risk field retained",
          suggestion: "",
        },
      ],
    };
    assert.equal(getFileSummaryRisk([], synthesisOnlyRejected), "none");
    assert.equal(countNonNoneItems(synthesisOnlyRejected.items), 0);

    const mixedSynthesis: SynthesizedReviewResult = {
      ...synthesisOnlyRejected,
      items: [
        ...synthesisOnlyRejected.items,
        {
          hunk: 1,
          risk: "medium",
          verdict: "adopted",
          sourceEngines: ["codex", "gemini"],
          reason: "real medium bug",
          suggestion: "fix it",
        },
      ],
    };
    assert.equal(getFileSummaryRisk([], mixedSynthesis), "medium");
    assert.equal(countNonNoneItems(mixedSynthesis.items), 1);
  });

  it("keeps verdict: 'rejected' findings visible in collectFileLevelAiFindings and partitionHunkAnnotations when showNoneFindings is false", () => {
    const patch = "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;\n";
    const hunks = parseUnifiedDiffHunks(patch);
    assert.equal(hunks.length, 1);
    const hunk = hunks[0]!;
    const splitRows = buildSplitDiffRows(hunk.lines);

    const reviewState: FileReviewRuntimeState = {
      reviewing: false,
      engineStates: [
        {
          engineId: "codex",
          engineName: "Codex",
          status: "done",
          result: {
            engineId: "codex",
            engineName: "Codex",
            engineKind: "builtin-cli",
            model: "gpt-5",
            updatedAt: 1,
            items: [
              {
                hunk: 0,
                side: "file",
                risk: "none",
                reason: "raw engine clean file",
                suggestion: "",
              },
              {
                hunk: 1,
                side: "new",
                newLine: 2,
                risk: "none",
                reason: "raw engine none line",
                suggestion: "",
              },
            ],
          },
        },
      ],
      synthesis: {
        synthesizerEngineId: "codex",
        synthesizerName: "Codex",
        model: "gpt-5",
        inputsHash: "h2",
        updatedAt: 1,
        items: [
          {
            id: "file-rejected",
            hunk: 0,
            side: "file",
            risk: "none",
            verdict: "rejected",
            originalRisk: "high",
            sourceEngines: ["codex"],
            reason: "file-level false positive",
            suggestion: "",
          },
          {
            id: "file-legacy-clean",
            hunk: 0,
            side: "file",
            risk: "none",
            reason: "legacy clean summary filler",
            suggestion: "",
          },
          {
            id: "line-rejected",
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "none",
            verdict: "rejected",
            originalRisk: "medium",
            sourceEngines: ["gemini"],
            reason: "inline false positive",
            suggestion: "",
          },
          {
            id: "line-legacy-none",
            hunk: 1,
            side: "new",
            newLine: 3,
            risk: "none",
            reason: "legacy none inline filler",
            suggestion: "",
          },
        ],
      },
      synthesizing: null,
      synthesisError: null,
    };

    const fileFindings = collectFileLevelAiFindings(reviewState, undefined, false);
    assert.equal(fileFindings.length, 1);
    assert.equal(fileFindings[0]?.item.id, "file-rejected");
    assert.equal(fileFindings[0]?.kind, "synthesis");

    const unifiedAnnotations = partitionHunkAnnotations({
      hunk,
      sliceLines: hunk.lines,
      isHunkEnd: true,
      diffMode: "unified",
      splitRows: null,
      fileComments: [],
      reviewState,
      showNoneFindings: false,
    });
    const matchedUnifiedIds = (unifiedAnnotations.unifiedLineFindings ?? [])
      .flat()
      .map((e) => e.item.id);
    assert.deepEqual(matchedUnifiedIds, ["line-rejected"]);

    const splitAnnotations = partitionHunkAnnotations({
      hunk,
      sliceLines: hunk.lines,
      isHunkEnd: true,
      diffMode: "split",
      splitRows,
      fileComments: [],
      reviewState,
      showNoneFindings: false,
    });
    const matchedSplitIds = (splitAnnotations.splitRowFindings ?? [])
      .flat()
      .map((e) => e.item.id);
    assert.deepEqual(matchedSplitIds, ["line-rejected"]);
  });

  it("uses originalRisk in buildAdoptFindingInput when adopting a rejected item", () => {
    const tEn = createTranslator("en");
    const rejectedWithOriginal: ReviewHunkItem = {
      hunk: 1,
      side: "new",
      newLine: 15,
      risk: "none",
      verdict: "rejected",
      originalRisk: "high",
      sourceEngines: ["codex"],
      reason: "Potential null pointer",
      suggestion: "Guard against null",
    };
    const adoptedFromRejected = buildAdoptFindingInput(
      rejectedWithOriginal,
      1,
      "Codex (Synthesis)",
      "gpt-5",
      tEn,
      "__synthesis__",
    );
    assert.equal(adoptedFromRejected.risk, "high");

    const rejectedWithoutOriginal: ReviewHunkItem = {
      hunk: 1,
      side: "new",
      newLine: 16,
      risk: "none",
      verdict: "rejected",
      reason: "Minor style concern",
      suggestion: "",
    };
    assert.equal(
      buildAdoptFindingInput(
        rejectedWithoutOriginal,
        1,
        "Codex (Synthesis)",
        "gpt-5",
        tEn,
        "__synthesis__",
      ).risk,
      "none",
    );

    const adoptedItem: ReviewHunkItem = {
      hunk: 1,
      side: "new",
      newLine: 17,
      risk: "low",
      verdict: "adopted",
      originalRisk: "high",
      reason: "Downgraded issue",
      suggestion: "Optional cleanup",
    };
    assert.equal(
      buildAdoptFindingInput(
        adoptedItem,
        1,
        "Codex (Synthesis)",
        "gpt-5",
        tEn,
        "__synthesis__",
      ).risk,
      "low",
    );
  });

  it("shows prefilter counts and sidebar actions without listing filtered files", () => {
    const tab = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/FunnelPrefilterTab.tsx"),
      "utf8",
    );
    assert.ok(tab.includes("mrFunnelFilteredTotal"));
    assert.ok(tab.includes("mrFunnelL1RunningDetail"));
    assert.ok(tab.includes("mrFunnelFilterOnlyL1"));
    assert.ok(tab.includes("mrFunnelFilterSidebarPrefilter"));
    assert.ok(!tab.includes("mr-funnel-file-list"));
    assert.ok(!tab.includes("onSelectFile"));
    assert.ok(!tab.includes("displayedPrefilterFiles"));
  });

  it("wires FunnelSynthesisTab verdict filter, clickable rows, and diff-card verdict styles", () => {
    const funnelTabSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/FunnelSynthesisTab.tsx"),
      "utf8",
    );
    assert.ok(funnelTabSrc.includes("mr-funnel-file-list"));
    assert.ok(funnelTabSrc.includes("onSelectFile"));
    assert.ok(funnelTabSrc.includes("mrVerdictFilterAll"));
    assert.ok(funnelTabSrc.includes("mrVerdictFilterAdopted"));
    assert.ok(funnelTabSrc.includes("mrVerdictFilterRejected"));
    assert.ok(funnelTabSrc.includes("mrVerdictFilterNeedsVerification"));

    const popoverSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/MrFunnelPopover.tsx"),
      "utf8",
    );
    assert.ok(popoverSrc.includes("onSelectFile={selectFileFromPopover}"));

    const diffCardsCss = fs.readFileSync(
      path.join(UI_ROOT, "styles/mr-diff-cards.css"),
      "utf8",
    );
    assert.ok(diffCardsCss.includes(".is-verdict-rejected"));
    assert.ok(diffCardsCss.includes(".mr-verdict-badge"));
    assert.ok(diffCardsCss.includes(".mr-synth-sources-chip"));
    assert.ok(diffCardsCss.includes(".mr-original-risk-pill"));
  });
});
