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

describe("MR incremental update review, config snapshot/drift, and comment cleanup (part 2)", () => {
  it("(4) incremental update changing L1 filter prunes newly filtered files' reviews & comments while keeping unaffected L2 reviews", async () => {
    const home = makeTempDir("baton-mr-inc-l1-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({ l0Enabled: true, l1Enabled: true });
    const cfg2 = makeTwoEngineConfig({
      l0Enabled: true,
      l1Enabled: true,
      l1CustomPrompt: "skip src/helper.ts",
    });

    const l2RequestedPaths: string[][] = [];
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages: Array<{ role: string; content: string }>;
      };
      const sys = body.messages.find((m) => m.role === "system")?.content ?? "";
      const user = JSON.parse(
        body.messages.find((m) => m.role === "user")?.content ?? "{}",
      ) as { files: Array<{ path: string }> };
      if (sys.includes("Fast Diff Triage Classifier")) {
        const skipHelper = sys.includes("skip src/helper.ts");
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    files: user.files.map((f) =>
                      skipHelper && f.path === "src/helper.ts"
                        ? {
                            path: f.path,
                            category: "custom_exclusion",
                            priority: "skip",
                            reason: "Matched custom exclusion",
                          }
                        : {
                            path: f.path,
                            category: "real_code",
                            priority: "high",
                            reason: "real code",
                          },
                    ),
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      l2RequestedPaths.push(user.files.map((f) => f.path));
      const ndjson = user.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: `ds issue on ${f.path}`,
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
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.deepEqual(l2RequestedPaths, [["src/core.ts", "src/helper.ts"]]);

      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "ds issue on src/helper.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "ds issue on src/core.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });

      l2RequestedPaths.length = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      // L2 must NOT re-run for src/core.ts (kept from cache)
      assert.deepEqual(l2RequestedPaths, []);
      const prunedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "reviews_pruned" }> =>
          e.type === "reviews_pruned",
      );
      assert.deepEqual(prunedEv?.removedPaths, ["src/helper.ts"]);
      assert.deepEqual(
        store.listEngineReviews({ canonicalUrl: mrUrl }).map((r) => r.path),
        ["src/core.ts"],
      );
      assert.deepEqual(
        store.listMrComments(mrUrl).map((c) => c.path),
        ["src/core.ts"],
      );

      // Turning L1 off clears stale L1 skip row so src/helper.ts re-enters reviewable set
      const cfgL1Off = makeTwoEngineConfig({ l0Enabled: true, l1Enabled: false });
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgL1Off,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.deepEqual(l2RequestedPaths, [["src/helper.ts"]]);
      assert.equal(
        store.listFileTriages(mrUrl).some((t) => t.layer === "l1"),
        false,
      );
    } finally {
      store.close();
    }
  });

  it("(5) incremental update changing global custom_prompt re-runs L2 & prunes comments whose issues disappeared while keeping remaining & manual comments", async () => {
    const home = makeTempDir("baton-mr-inc-prompt-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({ customPrompt: "Rule A" });
    const cfg2 = makeTwoEngineConfig({ customPrompt: "Rule B" });

    let mode: "ruleA" | "ruleB" = "ruleA";
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const user = JSON.parse(
        (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
          .messages[1].content,
      ) as { files: Array<{ path: string }> };
      const ndjson = user.files
        .flatMap((f) => {
          if (mode === "ruleA") {
            return [
              JSON.stringify({
                type: "finding",
                path: f.path,
                hunk: 1,
                side: "new",
                newLine: 2,
                title: f.path === "src/core.ts" ? "Keep Issue" : "Drop Issue",
                risk: "medium",
                reason: f.path === "src/core.ts" ? "persistent bug" : "old noise issue",
                suggestion: "fix",
              }),
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "medium",
                summary: "checked",
              }),
            ];
          }
          // Rule B: src/core.ts still reports persistent bug; src/helper.ts is now clean (risk: none)
          if (f.path === "src/core.ts") {
            return [
              JSON.stringify({
                type: "finding",
                path: f.path,
                hunk: 1,
                side: "new",
                newLine: 2,
                title: "Keep Issue",
                risk: "medium",
                reason: "persistent bug",
                suggestion: "fix",
              }),
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "medium",
                summary: "checked",
              }),
            ];
          }
          return [
            JSON.stringify({
              type: "file_reviewed",
              path: f.path,
              risk: "none",
              summary: "clean under Rule B",
            }),
          ];
        })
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
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      const keepAi = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "**Keep Issue**\npersistent bug",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });
      const dropAi = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "**Drop Issue**\nold noise issue",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });
      const manualOnCleanFile = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        side: "file",
        body: "Manual user comment must stay",
      });

      mode = "ruleB";
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      const syncedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.deepEqual(syncedEv?.prunedCommentIds, [dropAi.id]);
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(keepAi.id), true);
      assert.equal(remainingIds.includes(dropAi.id), false);
      assert.equal(remainingIds.includes(manualOnCleanFile.id), true);
    } finally {
      store.close();
    }
  });

  it("(6) incremental update toggling synthesis only re-runs or clears synthesis without re-running L2", async () => {
    const home = makeTempDir("baton-mr-inc-synth-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfgNoSynth = makeTwoEngineConfig({ synthesizerEnabled: false });
    const cfgWithSynth = makeTwoEngineConfig({
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
    });

    const snapNoSynth = buildCurrentMrReviewConfigSnapshot(cfgNoSynth, secrets);
    const snapWithSynth = buildCurrentMrReviewConfigSnapshot(cfgWithSynth, secrets);
    const driftOn = computeMrReviewDrift(snapNoSynth, snapWithSynth);
    assert.deepEqual(driftOn.changes, ["synthesis_changed"]);
    assert.equal(driftOn.willRerunL0, false);
    assert.equal(driftOn.willRerunL1, false);
    assert.equal(driftOn.willRerunL2, false);
    assert.equal(driftOn.willRerunSynthesis, true);

    const driftOff = computeMrReviewDrift(snapWithSynth, snapNoSynth);
    assert.deepEqual(driftOff.changes, ["synthesis_changed"]);
    assert.equal(driftOff.willRerunL2, false);
    assert.equal(driftOff.willRerunSynthesis, false);

    let l2Calls = 0;
    let synthCalls = 0;
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const user = (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
        .messages[1].content;
      const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
      const isSynth = user.includes("engineFindings");
      if (isSynth) synthCalls += 1;
      else l2Calls += 1;

      const ndjson = parsed.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 2,
            risk: "medium",
            reason: isSynth ? `synthesized ${f.path}` : `l2 ${f.path}`,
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
          config: cfgNoSynth,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(l2Calls, 1);
      assert.equal(synthCalls, 0);

      // Toggle synthesis ON: L2 must NOT run; synthesis runs
      l2Calls = 0;
      await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgWithSynth,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(l2Calls, 0);
      assert.equal(synthCalls, 1);
      assert.equal(store.listSyntheses({ canonicalUrl: mrUrl }).length, 2);

      const synthComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "synthesized src/core.ts",
        sourceEngine: "DeepSeek (Synthesis)",
        sourceEngineId: "__synthesis__",
      });
      const l2Comment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "l2 src/core.ts",
        sourceEngine: "DeepSeek",
        sourceEngineId: "provider:ds",
      });

      // Toggle synthesis OFF: L2 and synthesis must NOT run; syntheses & synthesis comments cleared
      l2Calls = 0;
      synthCalls = 0;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfgNoSynth,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );
      assert.equal(l2Calls, 0);
      assert.equal(synthCalls, 0);
      const prunedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "reviews_pruned" }> =>
          e.type === "reviews_pruned",
      );
      assert.equal(prunedEv?.clearedSynthesis, true);
      assert.deepEqual(store.listSyntheses({ canonicalUrl: mrUrl }), []);
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(synthComment.id), false);
      assert.equal(remainingIds.includes(l2Comment.id), true);
    } finally {
      store.close();
    }
  });

  it("(7) incremental re-synthesis flipping an adopted finding verdict to rejected prunes its old synthesis comment", async () => {
    const home = makeTempDir("baton-mr-inc-verdict-prune-");
    const env = { ...process.env, HOME: home };
    const store = await openMrStore({ env });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-ds-1" },
      hostCookies: {},
      hostTokens: {},
    };
    const cfg1 = makeTwoEngineConfig({
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
      customPrompt: "Verdict v1",
    });
    const cfg2 = makeTwoEngineConfig({
      synthesizerEnabled: true,
      synthesizerEngineId: "provider:ds",
      customPrompt: "Verdict v2",
    });

    let flipToRejected = false;
    const fakeFetch = async (_url: string, init?: RequestInit) => {
      const sys = (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
        .messages[0].content;
      const user = (JSON.parse(String(init?.body ?? "{}")) as { messages: Array<{ content: string }> })
        .messages[1].content;
      const isSynth = sys.includes("Holistic Final Review Synthesizer") || user.includes("engineFindings");
      const parsed = JSON.parse(user) as { files: Array<{ path: string }> };
      const ndjson = parsed.files
        .flatMap((f) => {
          if (!isSynth) {
            return [
              JSON.stringify({
                type: "finding",
                path: f.path,
                hunk: 1,
                side: "new",
                newLine: 2,
                title: f.path === "src/core.ts" ? "Core Bug" : "Helper Bug",
                risk: "high",
                reason: `raw ${f.path}`,
                suggestion: "fix",
              }),
              JSON.stringify({ type: "file_reviewed", path: f.path, risk: "high", summary: "ok" }),
            ];
          }
          const rejectCore = flipToRejected && f.path === "src/core.ts";
          return [
            JSON.stringify({
              type: "finding",
              path: f.path,
              hunk: 1,
              side: "new",
              newLine: 2,
              title: f.path === "src/core.ts" ? "Core Bug" : "Helper Bug",
              verdict: rejectCore ? "rejected" : "adopted",
              risk: rejectCore ? "none" : "high",
              originalRisk: "high",
              sourceFindingIds: ["F1"],
              reason: rejectCore ? "Core Bug refuted" : "Confirmed bug",
              suggestion: rejectCore ? "无需修改" : "fix",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: f.path,
              risk: rejectCore ? "none" : "high",
              summary: "done",
            }),
          ];
        })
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
          config: cfg1,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      const coreSynthComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "**Core Bug**\nConfirmed bug",
        sourceEngine: "DeepSeek (Synthesis)",
        sourceEngineId: "__synthesis__",
      });
      const helperSynthComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/helper.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        body: "**Helper Bug**\nConfirmed bug",
        sourceEngine: "DeepSeek (Synthesis)",
        sourceEngineId: "__synthesis__",
      });
      const manualComment = store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/core.ts",
        side: "file",
        body: "Manual user note",
      });

      flipToRejected = true;
      const { events } = await collectStream(
        streamReviewMr({
          canonicalUrl: mrUrl,
          baseSha: "base-707",
          headSha: "head-707",
          files,
          incremental: true,
          config: cfg2,
          secrets,
          store,
          env,
          fetchOverride: fakeFetch,
        }),
      );

      const syncedEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.deepEqual(syncedEv?.prunedCommentIds, [coreSynthComment.id]);
      const remainingIds = store.listMrComments(mrUrl).map((c) => c.id);
      assert.equal(remainingIds.includes(coreSynthComment.id), false);
      assert.equal(remainingIds.includes(helperSynthComment.id), true);
      assert.equal(remainingIds.includes(manualComment.id), true);
    } finally {
      store.close();
    }
  });
});
