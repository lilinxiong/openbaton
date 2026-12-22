import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { normalizeConfig, type Config } from "../src/lib/config.js";
import {
  extractHunkContexts,
  parsePatchHunks,
} from "../src/lib/mr/context.js";
import {
  API_ENGINE_PRESETS,
  LOCAL_CLI_PRESETS,
  buildLocalCliEnv,
  clearMacOsSystemProxyCache,
  defaultCliRunner,
  invokeReviewEngine,
  parseScutilProxyOutput,
  resolveAgyBinary,
  resolveAvailableEngines,
  resolveCodexBinary,
  resolveGeminiApiBinary,
  resolveLocalCliCommand,
  type CliRunRequest,
} from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { runFunnelL1Triage } from "../src/lib/mr/funnel.js";
import {
  DEFAULT_MR_CUSTOM_PROMPT,
  appendCustomReviewPrompt,
  buildCurrentMrReviewConfigSnapshot,
  buildHunkBatches,
  computeMrReviewDrift,
  computeSynthesisInputsHash,
  INPUT_BYTES,
  MAX_HUNKS_PER_BATCH,
  mergePartResults,
  resolveMrCustomPrompt,
  reviewMr,
  reviewMrFile,
  streamReviewMr,
  streamReviewMrFile,
  type ReviewStreamEvent,
} from "../src/lib/mr/reviewer.js";
import { getMrReviewMarkdownPath, syncMrReviewMarkdown } from "../src/lib/mr/markdown.js";
import { setEngineApiKey, type MrSecretsData } from "../src/lib/mr/secrets.js";
import {
  clearMrReviewProgress,
  getMrReviewProgress,
  openMrStore,
  upsertMrReviewProgress,
} from "../src/lib/mr/store.js";
import type { EngineReviewResult, FileTriageEntry, MrFileDiff } from "../src/lib/mr/types.js";
import { DEFAULT_MR_VIEW_PREFS } from "../ui/src/components/mr/viewPrefs.js";
import {
  canRunWholeMrReview,
  createMrWorkspaceStore,
} from "../ui/src/components/mr/workspace/mrSignals.js";
import { prepareMrReviewStreamStart } from "../ui/src/components/mr/workspace/useMrReviewStream.js";
import type { MrConfigResponse, MrSnapshot } from "../ui/src/types.js";
import {
  collectStream,
  makeTempDir,
  makeTwoEngineConfig,
  mrIncrementalFiles as files,
  mrIncrementalUrl as mrUrl,
  registerMrReviewerTestCleanup,
  runGit,
} from "./helpers/batch-a-mr-reviewer.js";

registerMrReviewerTestCleanup();

describe("MR incremental update review, config snapshot/drift, and comment cleanup (part 1)", () => {
  it("(1) full force re-review clears mr_comments, re-syncs markdown, and emits comments_synced", async () => {
    const home = makeTempDir("baton-mr-full-clear-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg = makeTwoEngineConfig();
    try {
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "Old AI comment",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
        risk: "medium",
      });
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        side: "file",
        body: "Old manual comment",
      });
      const mdPath = getMrReviewMarkdownPath(
        { platform: "github", host: "github.com", projectPath: "octocat/hello", iid: 707 },
        { env },
      );
      syncMrReviewMarkdown(
        {
          canonicalUrl: mrUrl,
          platform: "github",
          host: "github.com",
          projectPath: "octocat/hello",
          iid: 707,
          title: "PR 707",
        },
        store.listMrComments(mrUrl),
        { env },
      );
      assert.match(fs.readFileSync(mdPath, "utf8"), /Total Comments\*\*: 2/);

      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          forceRefresh: true,
          config: cfg,
          secrets,
          store,
          env,
          fetchOverride: async (_u, init) => {
            const prompt = JSON.parse(
              (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
                .messages[1].content,
            ) as { files: Array<{ path: string }> };
            const ndjson = prompt.files
              .map((f) =>
                JSON.stringify({
                  type: "file_reviewed",
                  path: f.path,
                  risk: "none",
                  summary: "ok",
                }),
              )
              .join("\n") + "\n";
            return new Response(
              JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      );

      assert.deepEqual(store.listMrComments(mrUrl), []);
      assert.match(fs.readFileSync(mdPath, "utf8"), /Total Comments\*\*: 0/);
      const syncedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.ok(syncedEv);
      assert.deepEqual(syncedEv.comments, []);
      assert.equal(syncedEv.prunedCommentIds.length, 2);
      assert.equal(syncedEv.markdownPath, mdPath);
      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv?.reviewConfigSnapshot);
      assert.deepEqual(doneEv?.comments, []);
      assert.equal(doneEv?.markdownPath, mdPath);
    } finally {
      store.close();
    }
  });

  it("(2) incremental update adding an L2 engine reuses L0/L1 and existing engine without re-calling them", async () => {
    const home = makeTempDir("baton-mr-inc-add-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: {
        "provider:ds": "sk-ds-1",
        "provider:kimi": "sk-kimi-1",
      },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({
      kimiEnabled: false,
      l0Enabled: true,
      l1Enabled: true,
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
    });
    const cfg2 = makeTwoEngineConfig({
      kimiEnabled: true,
      l0Enabled: true,
      l1Enabled: true,
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
    });

    // L0 recognizes documentation, but it remains eligible for L1 under these settings.
    for (const cfg of [cfg1, cfg2]) {
      cfg.mr!.funnel!.filter_categories = ["rename_or_move", "generated_or_noise"];
    }
    const reviewFiles: MrFileDiff[] = [...files, {
      path: "README.md", oldPath: "README.md", status: "M", plus: 1, minus: 0,
      patch: "@@ -1 +1,2 @@\n # Project\n+Usage",
    }];

    const snap1 = buildCurrentMrReviewConfigSnapshot(cfg1, secrets);
    const snap2 = buildCurrentMrReviewConfigSnapshot(cfg2, secrets);
    const drift = computeMrReviewDrift(snap1, snap2);
    assert.equal(drift.hasDrift, true);
    assert.deepEqual(drift.changes, ["engines_added"]);
    assert.deepEqual(drift.addedEngineIds, ["provider:kimi"]);
    assert.equal(drift.willRerunL0, false);
    assert.equal(drift.willRerunL1, false);
    assert.equal(drift.willRerunL2, true);
    assert.equal(drift.willRerunSynthesis, true);

    const calls: Array<{ url: string; kind: "l1" | "l2" | "synth" }> = [];
    const fakeFetch = async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      const user = body.messages.find((m) => m.role === "user")?.content ?? "{}";
      if (sys.includes("Fast Diff Triage Classifier")) {
        calls.push({ url, kind: "l1" });
        const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: parsed.files.map((f) => ({
                      path: f.path,
                      category: "real_code",
                      priority: "high",
                      reason: "real code",
                    })),
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
      const isSynth = user.includes("engineFindings");
      calls.push({ url, kind: isSynth ? "synth" : "l2" });
      const ndjson = parsed.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: isSynth ? `synth issue on ${f.path}` : `issue from ${url}`,
            suggestion: "fix it",
          }),
          JSON.stringify({
            type: "file_reviewed",
            path: f.path,
            risk: "medium",
            summary: "checked",
          }),
        ])
        .join("\n") + "\n";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files: reviewFiles,
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(calls.filter((c) => c.kind === "l1").length, 1);
      assert.equal(calls.filter((c) => c.kind === "l2").length, 1);
      assert.equal(calls.filter((c) => c.kind === "synth").length, 1);

      // Incremental update after adding kimi: L1 and DeepSeek L2 must NOT re-run; only Kimi L2 + synthesis re-run
      calls.length = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files: reviewFiles,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      assert.equal(calls.filter((c) => c.kind === "l1").length, 0);
      const l2Calls = calls.filter((c) => c.kind === "l2");
      assert.equal(l2Calls.length, 1);
      assert.ok(l2Calls[0].url.includes("moonshot.cn"));
      assert.equal(calls.filter((c) => c.kind === "synth").length, 1);
      assert.ok(
        events.some(
          (e) => e.type === "engine_cached" && e.engineId === "provider:ds",
        ),
      );
      const plan = events.find((event) => event.type === "l2_plan");
      assert.ok(plan);
      assert.equal(plan.reusedFiles, 0);
      assert.equal(plan.reviewFiles, plan.totalFiles);
      assert.deepEqual(plan.engines["provider:ds"], { reusedFiles: plan.totalFiles, reviewFiles: 0 });
      assert.deepEqual(plan.engines["provider:kimi"], { reusedFiles: 0, reviewFiles: plan.totalFiles });
      calls.length = 0;
      const repeated = await collectStream(streamReviewMr({
        canonicalUrl: mrUrl, baseSha: "base-707", headSha: "head-707", files: reviewFiles,
        incremental: true, config: cfg2, secrets, store, env, fetchOverride: fakeFetch,
      }));
      assert.equal(calls.length, 0);
      const repeatedPlan = repeated.events.find((event) => event.type === "l2_plan");
      assert.ok(repeatedPlan);
      assert.equal(repeatedPlan.reusedFiles, repeatedPlan.totalFiles);
      assert.equal(repeatedPlan.reviewFiles, 0);
      const savedSnap = store.getMrReviewConfigSnapshot(mrUrl);
      assert.deepEqual(
        savedSnap?.engines.map((e) => e.id),
        ["provider:ds", "provider:kimi"],
      );
    } finally {
      store.close();
    }
  });

  it("(3) incremental update removing an engine prunes its reviews & adopted comments and re-syncs markdown", async () => {
    const home = makeTempDir("baton-mr-inc-remove-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: {
        "provider:ds": "sk-ds-1",
        "provider:kimi": "sk-kimi-1",
      },
      hostCookies: {},
      hostTokens: {},
    };
    const cfgBoth = makeTwoEngineConfig({ kimiEnabled: true });
    const cfgDsOnly = makeTwoEngineConfig({ kimiEnabled: false });

    const fetchBoth = async (url: string, init?: RequestInit) => {
      const user = JSON.parse(
        (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
          .messages[1].content,
      ) as { files: Array<{ path: string }> };
      const isKimi = url.includes("moonshot.cn");
      const ndjson = user.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: isKimi ? `kimi bug on ${f.path}` : `ds bug on ${f.path}`,
            suggestion: "fix",
          }),
          JSON.stringify({
            type: "file_reviewed",
            path: f.path,
            risk: "medium",
            summary: "ok",
          }),
        ])
        .join("\n") + "\n";
      return new Response(
        JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    try {
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          config: cfgBoth,
          secrets,
          store,
          env,
          fetchOverride: fetchBoth,
        }),
      );

      const kimiComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "kimi bug on src/core.ts",
        sourceEngine: "Kimi",
        sourceEngineId: "provider:kimi",
        risk: "medium",
      });
      const dsComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "ds bug on src/core.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
        risk: "medium",
      });
      const manualComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        side: "file",
        body: "Manual note stays",
      });

      let l2FetchCount = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgDsOnly,
          secrets,
          store,
          env,
          fetchOverride: async () => {
            l2FetchCount += 1;
            throw new Error("Should not call L2 when only removing an engine");
          },
        }),
      );

      assert.equal(l2FetchCount, 0);
      const prunedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "reviews_pruned" }> =>
          e.type === "reviews_pruned",
      );
      assert.ok(prunedEv);
      assert.deepEqual(prunedEv.removedEngineIds, ["provider:kimi"]);
      assert.deepEqual(prunedEv.removedPaths, []);

      assert.equal(
        store.listEngineReviews({ canonicalUrl: mrUrl }).every((r) => r.engineId === "provider:ds"),
        true,
      );
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(kimiComment.id), false);
      assert.equal(remainingIds.includes(dsComment.id), true);
      assert.equal(remainingIds.includes(manualComment.id), true);

      const mdPath = getMrReviewMarkdownPath(
        { platform: "github", host: "github.com", projectPath: "octocat/hello", iid: 707 },
        { env },
      );
      const mdContent = fs.readFileSync(mdPath, "utf8");
      assert.match(mdContent, /Total Comments\*\*: 2/);
      assert.equal(mdContent.includes("kimi bug"), false);
      assert.equal(mdContent.includes("ds bug"), true);
    } finally {
      store.close();
    }
  });

});
