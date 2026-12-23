import { expect, test } from "bun:test";
import { makeTempDir, registerMrReviewerTestCleanup } from "./helpers/batch-a-mr-reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { normalizeConfig } from "../src/lib/config.js";
import type { ResolvedReviewEngine } from "../src/lib/mr/engines.js";
import { engineCacheFields } from "../src/lib/mr/reviewer/config-drift.js";
import { canUseRiskReview, markRiskConfig } from "../src/lib/mr/reviewer/risk-cache.js";

registerMrReviewerTestCleanup();

test("risk review cache separates strategy and filtering rules without changing the saved profile", () => {
  const config = normalizeConfig({});
  const api = { kind: "api-key" } as ResolvedReviewEngine;
  expect(canUseRiskReview([api])).toBe(true);
  expect(canUseRiskReview([api, { ...api, kind: "plugin" }])).toBe(false);
  expect(canUseRiskReview([])).toBe(false);
  const copy = markRiskConfig(config);
  const fields = engineCacheFields(copy, api, "original", true);
  expect(fields.allowUnsetPromptHash).toBe(false);
  expect(fields.promptHash).not.toBe("original");
  expect(engineCacheFields(config, api, "original", true)).toEqual({ promptHash: "original", allowUnsetPromptHash: true });
  expect(JSON.stringify(copy)).toBe(JSON.stringify(config));
  const changed = markRiskConfig(normalizeConfig({ mr: { funnel: { custom_prompt: "skip fixtures" } } }));
  expect(engineCacheFields(changed, api, "original").promptHash).not.toBe(fields.promptHash);
});

test("MR checkpoint round-trips budget expiry, clearing it when a classic review starts", async () => {
  const home = makeTempDir("mr-risk-checkpoint-");
  const store = await openMrStore(home);
  try {
    const row = { status: "cancelled", headSha: "abcd", totalFiles: 2, reviewedPaths: ["a"], remainingCount: 1,
      updatedAt: new Date().toISOString() } as const;
    const classic = { ...row, reviewedPaths: [...row.reviewedPaths] };
    const expired = { ...classic, reason: "deadline" as const, riskReview: true as const };
    store.upsertMrReviewProgress("mr", expired);
    expect(store.getMrReviewProgress("mr", "abcd")).toEqual(expired);
    store.upsertMrReviewProgress("mr", classic);
    expect(store.getMrReviewProgress("mr", "abcd")).toEqual(classic);
  } finally {
    store.close();
  }
});
