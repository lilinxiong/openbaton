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

describe("MR UI reset & zero-engine funnel stream", () => {
  it("resets UI reviewsByPath, triageByPath, funnelProgress, and reviewProgress on full force re-review while preserving resume and single-file reset", () => {
    const store = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
    const snap: MrSnapshot = {
      url: "https://github.com/octocat/hello/pull/505",
      canonicalUrl: "https://github.com/octocat/hello/pull/505",
      platform: "github",
      host: "github.com",
      projectPath: "octocat/hello",
      iid: 505,
      title: "Test PR",
      webUrl: "https://github.com/octocat/hello/pull/505",
      base: { ref: "main", sha: "base-505" },
      head: { ref: "feat", sha: "head-505" },
      files: [
        {
          path: "src/a.ts",
          oldPath: "src/a.ts",
          status: "M",
          plus: 1,
          minus: 1,
          patch: "@@ -1,1 +1,1 @@\n-a\n+b",
        },
        {
          path: "src/b.ts",
          oldPath: "src/b.ts",
          status: "M",
          plus: 1,
          minus: 1,
          patch: "@@ -1,1 +1,1 @@\n-c\n+d",
        },
      ],
      fetchedAt: Date.now(),
      source: "remote",
    };
    const cfg: MrConfigResponse = {
      config: {
        enabled: true,
        auto_review: false,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "ds",
        timeout_sec: 120,
        max_concurrency: 2,
        workspace_dirs: [],
        engines: [
          {
            id: "ds",
            name: "DeepSeek",
            kind: "api-key",
            preset: "deepseek",
            model: "deepseek-chat",
            enabled: true,
          },
        ],
      },
      engines: [
        {
          id: "ds",
          name: "DeepSeek",
          kind: "api-key",
          model: "deepseek-chat",
          enabled: true,
          available: true,
        },
      ],
      history: [],
    };
    const staleResult: EngineReviewResult = {
      engineId: "ds",
      engineName: "DeepSeek",
      engineKind: "api-key",
      model: "deepseek-chat",
      items: [{ hunk: 1, risk: "high", reason: "old finding", suggestion: "old fix" }],
      summary: "old",
      updatedAt: Date.now(),
    };
    const staleSynth = {
      synthesizerEngineId: "ds",
      synthesizerName: "DeepSeek",
      model: "deepseek-chat",
      items: [
        {
          hunk: 1,
          risk: "high" as const,
          reason: "old synth",
          suggestion: "old synth fix",
          sources: [{ engineId: "ds", engineName: "DeepSeek", risk: "high" as const }],
        },
      ],
      inputsHash: "h1",
      updatedAt: Date.now(),
    };

    const seedState = () => {
      store.snapshot.value = snap;
      store.configData.value = cfg;
      store.reviewsByPath.value = {
        "src/a.ts": {
          reviewing: false,
          engineStates: [
            {
              engineId: "ds",
              engineName: "DeepSeek",
              model: "deepseek-chat",
              status: "done",
              result: staleResult,
            },
          ],
          synthesis: staleSynth,
          synthesizing: null,
          synthesisError: "old synth err",
          streamError: "old stream err",
        },
        "src/b.ts": {
          reviewing: false,
          engineStates: [
            {
              engineId: "ds",
              engineName: "DeepSeek",
              model: "deepseek-chat",
              status: "done",
              result: staleResult,
            },
          ],
          synthesis: staleSynth,
          synthesizing: null,
          synthesisError: null,
          streamError: null,
        },
      };
      store.triageByPath.value = new Map([
        [
          "src/a.ts",
          {
            path: "src/a.ts",
            fingerprint: "fp-a",
            layer: "l1",
            category: "noise",
            priority: "low",
            skipDeepCr: true,
            reason: "previously excluded",
          },
        ],
      ]);
      store.funnelProgress.value = {
        stage: "l2_start",
        totalFiles: 2,
        l0Filtered: 0,
        l1Filtered: 1,
        deepCrFiles: 1,
      };
      store.reviewProgress.value = {
        status: "cancelled",
        headSha: "head-505",
        totalFiles: 2,
        reviewedPaths: ["src/a.ts"],
        remainingCount: 1,
        updatedAt: new Date().toISOString(),
      };
    };

    // 1) Resume mode must preserve reviewed files, triages, and progress
    seedState();
    prepareMrReviewStreamStart(
      store,
      snap,
      cfg,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], force: false, resume: true },
      "rev-resume",
    );
    assert.equal(store.reviewsByPath.value["src/a.ts"].engineStates[0].result?.items[0].reason, "old finding");
    assert.equal(store.triageByPath.value.size, 1);
    assert.deepEqual(store.reviewProgress.value?.reviewedPaths, ["src/a.ts"]);

    // 2) Full force re-review (!resume) must immediately wipe all findings, syntheses,
    // errors, triage tags, funnelProgress, and reviewProgress
    seedState();
    prepareMrReviewStreamStart(
      store,
      snap,
      cfg,
      { scope: "mr", targetPaths: ["src/a.ts", "src/b.ts"], force: true, resume: false },
      "rev-force",
    );
    assert.equal(store.triageByPath.value.size, 0);
    assert.equal(store.funnelProgress.value, null);
    assert.equal(store.reviewProgress.value, null);
    assert.equal(store.riskByPath.value.size, 0);
    assert.equal(store.totalFindingsCount.value, 0);
    for (const p of ["src/a.ts", "src/b.ts"]) {
      const st = store.reviewsByPath.value[p];
      assert.ok(st);
      assert.equal(st.reviewing, true);
      assert.equal(st.synthesis, null);
      assert.equal(st.synthesisError, null);
      assert.equal(st.streamError, null);
      assert.equal(st.engineStates[0].status, "pending");
      assert.equal(st.engineStates[0].result, undefined);
    }

    // 3) Single-file force re-review clears only that file's prior results/synthesis/errors
    seedState();
    prepareMrReviewStreamStart(
      store,
      snap,
      cfg,
      {
        scope: "file",
        targetPaths: ["src/a.ts"],
        singleFile: snap.files[0],
        force: true,
      },
      "rev-file-force",
    );
    const fileA = store.reviewsByPath.value["src/a.ts"];
    assert.equal(fileA.reviewing, true);
    assert.equal(fileA.synthesis, null);
    assert.equal(fileA.synthesisError, null);
    assert.equal(fileA.streamError, null);
    assert.equal(fileA.engineStates[0].status, "pending");
    assert.equal(fileA.engineStates[0].result, undefined);
    // Other file remains intact
    assert.equal(store.reviewsByPath.value["src/b.ts"].engineStates[0].result?.items[0].reason, "old finding");
  });

  it("runs L0 + L1 pre-filter funnel and emits done cleanly when 0 L2 engines are enabled, and rejects when both L2 engines and funnel are disabled", async () => {
    const dir = makeTempDir("baton-prefilter-only-");
    const dbPath = path.join(dir, "mr.sqlite");
    const store = await openMrStore({ dbPath });
    const mrUrl = "https://github.com/octocat/hello/pull/606";
    const files: MrFileDiff[] = [
      {
        path: "README.md",
        oldPath: "README.md",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n # Title\n+Docs line",
      },
      {
        path: "src/noise.ts",
        oldPath: "src/noise.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-// old\n+// new",
      },
      {
        path: "src/real.ts",
        oldPath: "src/real.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;",
      },
    ];

    const prefilterOnlyCfg: Config = normalizeConfig({
      providers: {
        ds: {
          id: "ds",
          name: "DeepSeek",
          protocol: "openai-compatible",
          preset: "deepseek",
          base_url: "https://api.deepseek.com/v1",
          enabled: true,
          mr_enabled: true,
          models: ["deepseek-chat"],
          triage_models: ["deepseek-chat"],
          review_models: ["deepseek-chat"],
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "provider:ds",
        funnel: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "ds",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: false },
        ],
      },
    });
    const secrets: MrSecretsData = {
      engineApiKeys: { "provider:ds": "sk-test-prefilter-only" },
      hostCookies: {},
      hostTokens: {},
    };

    try {
      // Case A: L0 + L1 funnel enabled with 0 target L2 engines (via disabled engineId / no L2 engines)
      const fetchCalls: string[] = [];
      const events: ReviewStreamEvent[] = [];
      const iter = streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-606",
        headSha: "head-606",
        files,
        config: prefilterOnlyCfg,
        secrets,
        store,
        engineIds: ["codex"],
        fetchOverride: async (_url, init) => {
          const bodyStr = String(init?.body ?? "");
          fetchCalls.push(bodyStr);
          if (!bodyStr.includes("Fast Diff Triage Classifier")) {
            throw new Error("L2 deep CR or synthesis must not be invoked when 0 L2 engines are enabled");
          }
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      files: [
                        {
                          path: "src/noise.ts",
                          category: "generated_or_noise",
                          priority: "skip",
                          skipDeepCr: true,
                          reason: "Comment-only change",
                          summary: "Comment-only change",
                        },
                        {
                          path: "src/real.ts",
                          category: "real_code",
                          priority: "high",
                          skipDeepCr: false,
                          reason: "Logic change",
                          summary: "Logic change",
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });

      let next = await iter.next();
      while (!next.done) {
        events.push(next.value);
        next = await iter.next();
      }
      const output = next.value;

      assert.equal(fetchCalls.length, 1);
      assert.deepEqual(output.engines, {});
      assert.deepEqual(output.syntheses, []);
      assert.deepEqual(output.skippedFiles, ["README.md", "src/noise.ts"]);

      const funnelStages = events
        .filter((e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> => e.type === "funnel_stage")
        .map((e) => e.stage);
      assert.ok(funnelStages.includes("l0"));
      assert.ok(funnelStages.includes("l1_start"));
      assert.ok(funnelStages.includes("l1_progress"));
      assert.ok(funnelStages.includes("l1_done"));

      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv);
      assert.equal(doneEv.scope, "mr");
      assert.deepEqual(doneEv.engines, []);
      assert.equal(doneEv.synthesis, null);
      assert.deepEqual(doneEv.syntheses, []);
      assert.deepEqual(doneEv.skippedFiles, ["README.md", "src/noise.ts"]);
      assert.equal(events.some((e) => e.type === "error"), false);

      const savedTriages = store.listFileTriages(mrUrl);
      assert.equal(savedTriages.length, 3);
      assert.equal(savedTriages.find((t) => t.path === "README.md")?.layer, "l0");
      assert.equal(savedTriages.find((t) => t.path === "src/noise.ts")?.skipDeepCr, true);
      assert.equal(savedTriages.find((t) => t.path === "src/real.ts")?.skipDeepCr, false);

      // Case B: 0 enabled L2 engines in config (all engines disabled) + L0 enabled -> runs L0 and emits done
      const l0OnlyCfg: Config = normalizeConfig({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: true,
            l1_enabled: false,
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: false },
          ],
        },
      });
      const l0Events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: `${mrUrl}-l0`,
        baseSha: "base-606",
        headSha: "head-606",
        files,
        config: l0OnlyCfg,
        secrets,
        store,
      })) {
        l0Events.push(ev);
      }
      const l0Done = l0Events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(l0Done);
      assert.equal(l0Done.scope, "mr");
      assert.deepEqual(l0Done.engines, []);
      assert.deepEqual(l0Done.skippedFiles, ["README.md"]);

      // Case C: When BOTH L2 engines are empty AND L0 + L1 funnel are disabled, backend must fail
      const allOffCfg: Config = normalizeConfig({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: false,
            l1_enabled: false,
            filter_categories: [],
          },
          engines: [],
        },
      });
      await assert.rejects(
        () =>
          reviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-606",
            headSha: "head-606",
            files,
            config: allOffCfg,
            secrets,
            store,
          }),
        /No review engines enabled/,
      );

      // UI signal helpers allow pre-filter-only when funnel is enabled, and block when both are off
      const uiStore = createMrWorkspaceStore(DEFAULT_MR_VIEW_PREFS, false);
      const snap: MrSnapshot = {
        url: mrUrl,
        canonicalUrl: mrUrl,
        platform: "github",
        host: "github.com",
        projectPath: "octocat/hello",
        iid: 606,
        title: "Prefilter Only PR",
        webUrl: mrUrl,
        base: { ref: "main", sha: "base-606" },
        head: { ref: "feat", sha: "head-606" },
        files,
        fetchedAt: Date.now(),
        source: "remote",
      };
      const baseUiCfg: MrConfigResponse = {
        config: {
          enabled: true,
          auto_review: false,
          mode: "cross_review",
          synthesizer_enabled: false,
          synthesizer_engine_id: "ds",
          timeout_sec: 120,
          max_concurrency: 2,
          workspace_dirs: [],
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
          engines: [],
        },
        engines: [],
        history: [],
      };
      uiStore.snapshot.value = snap;
      uiStore.configData.value = baseUiCfg;
      assert.equal(canRunWholeMrReview(baseUiCfg), true);
      assert.equal(uiStore.canRunPreFilterOnly.value, true);

      prepareMrReviewStreamStart(
        uiStore,
        snap,
        baseUiCfg,
        { scope: "mr", targetPaths: files.map((f) => f.path), force: false },
        "rev-prefilter-only",
      );
      assert.equal(uiStore.mrReviewSession.value?.running, true);
      assert.deepEqual(uiStore.mrReviewSession.value?.engines, {});
      assert.deepEqual(uiStore.reviewsByPath.value, {});

      const disabledFunnelUiCfg: MrConfigResponse = {
        ...baseUiCfg,
        config: {
          ...baseUiCfg.config,
          funnel: {
            l0_enabled: false,
            l1_enabled: false,
            filter_categories: [],
          },
        },
      };
      uiStore.configData.value = disabledFunnelUiCfg;
      assert.equal(canRunWholeMrReview(disabledFunnelUiCfg), false);
      assert.equal(uiStore.canRunPreFilterOnly.value, false);
    } finally {
      store.close();
    }
  });
});
