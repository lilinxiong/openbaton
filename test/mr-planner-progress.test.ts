import { expect, test } from "bun:test";
import { reviewMr } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import {
  makeTempDir, makeTwoEngineConfig, mrIncrementalFiles, mrIncrementalUrl as canonicalUrl,
  registerMrReviewerTestCleanup,
} from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

for (const resume of [true, false]) {
  test(`planner persists the filtered review count before validation and on failure (resume=${resume})`, async () => {
    const home = makeTempDir();
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const config = makeTwoEngineConfig({ kimiEnabled: false, l1Enabled: false, synthesizerEnabled: false });
    Object.assign(config.mr!.funnel!, { planner_enabled: true, planner_provider_id: "ds", planner_model: "deepseek-chat" });
    const store = await openMrStore({ env });
    const headSha = "head";
    const files = [...mrIncrementalFiles, { ...mrIncrementalFiles[0], path: "empty", oldPath: "empty", patch: "" }];
    const getProgress = () => store.getMrReviewProgress(canonicalUrl, headSha);
    const snapshots: ReturnType<typeof getProgress>[] = [];
    try {
      store.upsertMrReviewProgress(canonicalUrl, {
        headSha, status: "error", totalFiles: 3, reviewedPaths: [files[0].path, "empty"],
        remainingCount: 1, updatedAt: new Date().toISOString(),
      });
      await expect(reviewMr({
        canonicalUrl, headSha, baseSha: "base", config, store, env, files, resume,
        secrets: { engineApiKeys: { "provider:ds": "fixture-key" }, hostCookies: {}, hostTokens: {} },
        onEvent(event) {
          if (event.type === "planner_start") snapshots.push(getProgress());
        },
        fetchOverride: async () => Response.json({ choices: [{ message: { content: '{"tasks":[]}' } }] }),
      })).rejects.toThrow();
      const expected = { totalFiles: 2, reviewedPaths: resume ? [files[0].path] : [], remainingCount: resume ? 1 : 2 };
      expect(snapshots[0]).toMatchObject({ ...expected, status: "in_progress" });
      expect(getProgress()).toMatchObject({ ...expected, status: "error" });
    } finally {
      store.close();
    }
  });
}
