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

describe("MR L1 real-time progress and synthesis_start totalFiles", () => {
  it("emits initial and per-batch l1_progress with cumulative filtered counts and batch triages", async () => {
    const home = makeTempDir("baton-mr-l1-progress-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/201";

    const l0DocFile: MrFileDiff = {
      path: "README.md",
      oldPath: "README.md",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n # Title\n+doc update",
    };
    const cachedSkipFile: MrFileDiff = {
      path: "src/cached-noise.ts",
      oldPath: "src/cached-noise.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const V = '1';\n+export const V = '2';",
    };
    const cachedCodeFile: MrFileDiff = {
      path: "src/cached-code.ts",
      oldPath: "src/cached-code.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-return a;\n+return a + 1;",
    };
    // 16 dirty files => split into 2 L1 batches (15 + 1)
    const dirtyFiles: MrFileDiff[] = Array.from({ length: 16 }, (_, idx) => ({
      path: `src/mod_${String(idx).padStart(2, "0")}.ts`,
      oldPath: `src/mod_${String(idx).padStart(2, "0")}.ts`,
      status: "M" as const,
      plus: 1,
      minus: 0,
      patch: `@@ -1,1 +1,2 @@\n export const v${idx} = ${idx};\n+export const w${idx} = ${idx + 1};`,
    }));
    const files: MrFileDiff[] = [l0DocFile, cachedSkipFile, cachedCodeFile, ...dirtyFiles];

    try {
      const cachedEntries: FileTriageEntry[] = [
        {
          canonicalUrl: mrUrl,
          path: cachedSkipFile.path,
          fingerprint: computeFileFingerprint(mrUrl, cachedSkipFile),
          layer: "l1",
          category: "generated_or_noise",
          priority: "skip",
          skipDeepCr: true,
          reason: "cached noise",
          providerId: "ds",
          model: "deepseek-chat",
          updatedAt: Date.now(),
        },
        {
          canonicalUrl: mrUrl,
          path: cachedCodeFile.path,
          fingerprint: computeFileFingerprint(mrUrl, cachedCodeFile),
          layer: "l1",
          category: "real_code",
          priority: "high",
          skipDeepCr: false,
          reason: "cached real code",
          providerId: "ds",
          model: "deepseek-chat",
          updatedAt: Date.now(),
        },
      ];
      store.saveFileTriages(mrUrl, cachedEntries);

      const config = normalizeConfig({
        cli: {},
        providers: {
          ds: {
            name: "DeepSeek",
            protocol: "openai-compatible",
            base_url: "https://api.deepseek.com/v1",
            triage_models: ["deepseek-chat"],
            review_models: ["deepseek-reasoner"],
            mr_enabled: true,
            disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
            allowed_hosts: ["github.com"],
          },
        },
        mr: {
          enabled: true,
          synthesizer_enabled: false,
          funnel: {
            l0_enabled: true,
            l1_enabled: true,
            l1_provider_id: "ds",
            l1_model: "deepseek-chat",
            filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
          },
          engines: [
            {
              id: "provider:ds",
              name: "DeepSeek",
              kind: "api-key",
              preset: "deepseek",
              model: "deepseek-reasoner",
              enabled: true,
            },
          ],
        },
      });
      const secrets: MrSecretsData = {
        engineApiKeys: { "provider:ds": "sk-test-l1-prog" },
        hostCookies: {},
        hostTokens: {},
      };

      const events: ReviewStreamEvent[] = [];
      let l1BatchCall = 0;
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-1",
        headSha: "head-1",
        files,
        config,
        secrets,
        store,
        engineIds: ["provider:ds"],
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            model?: string;
            messages?: Array<{ content?: string }>;
          };
          if (body.model === "deepseek-chat") {
            l1BatchCall += 1;
            const payload = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
              files: Array<{ path: string }>;
            };
            // Filter 2 files in batch 1 and 1 file in batch 2
            const classified = payload.files.map((f, idx) => {
              const shouldSkip =
                (l1BatchCall === 1 && idx < 2) || (l1BatchCall === 2 && idx === 0);
              return {
                path: f.path,
                category: shouldSkip ? "doc_only" : "real_code",
                priority: shouldSkip ? "skip" : "medium",
                reason: shouldSkip ? `filtered in batch ${l1BatchCall}` : "real logic",
              };
            });
            return new Response(
              JSON.stringify({
                choices: [{ message: { content: JSON.stringify({ files: classified }) } }],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }

          const l2Payload = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
            files: Array<{ path: string }>;
          };
          const ndjson = l2Payload.files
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
      })) {
        events.push(ev);
      }

      assert.equal(l1BatchCall, 2);
      const l1ProgressEvents = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> =>
          e.type === "funnel_stage" && e.stage === "l1_progress",
      );
      assert.equal(l1ProgressEvents.length, 3);

      // Initial progress right after L1 cache check (before batch 1)
      assert.equal(l1ProgressEvents[0].l1Done, 0);
      assert.equal(l1ProgressEvents[0].l1Total, 16);
      assert.equal(l1ProgressEvents[0].l1BatchIndex, 0);
      assert.equal(l1ProgressEvents[0].l1TotalBatches, 2);
      assert.equal(l1ProgressEvents[0].l1Filtered, 1);
      assert.equal(l1ProgressEvents[0].deepCrFiles, 17);
      assert.equal(l1ProgressEvents[0].l1CachedCount, 2);
      assert.equal(l1ProgressEvents[0].l1AnalyzedCount, 0);
      assert.deepEqual(
        l1ProgressEvents[0].triages?.map((t) => t.path).sort(),
        ["src/cached-code.ts", "src/cached-noise.ts"],
      );

      // After batch 1 (15 dirty files, 2 filtered -> cumulative 1 + 2 = 3)
      assert.equal(l1ProgressEvents[1].l1Done, 15);
      assert.equal(l1ProgressEvents[1].l1Total, 16);
      assert.equal(l1ProgressEvents[1].l1BatchIndex, 1);
      assert.equal(l1ProgressEvents[1].l1TotalBatches, 2);
      assert.equal(l1ProgressEvents[1].l1Filtered, 3);
      assert.equal(l1ProgressEvents[1].deepCrFiles, 15);
      assert.equal(l1ProgressEvents[1].l1AnalyzedCount, 15);
      assert.equal(l1ProgressEvents[1].triages?.length, 15);

      // After batch 2 (1 dirty file, 1 filtered -> cumulative 3 + 1 = 4)
      assert.equal(l1ProgressEvents[2].l1Done, 16);
      assert.equal(l1ProgressEvents[2].l1Total, 16);
      assert.equal(l1ProgressEvents[2].l1BatchIndex, 2);
      assert.equal(l1ProgressEvents[2].l1TotalBatches, 2);
      assert.equal(l1ProgressEvents[2].l1Filtered, 4);
      assert.equal(l1ProgressEvents[2].deepCrFiles, 14);
      assert.equal(l1ProgressEvents[2].l1AnalyzedCount, 16);
      assert.equal(l1ProgressEvents[2].triages?.length, 1);

      const l1DoneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "funnel_stage" }> =>
          e.type === "funnel_stage" && e.stage === "l1_done",
      );
      assert.equal(l1DoneEv?.l1Filtered, 4);
      assert.equal(l1DoneEv?.deepCrFiles, 14);
    } finally {
      store.close();
    }
  });

  it("includes dirtySynthFiles.length on synthesis_start and totalFiles on engine_start/engine_progress", async () => {
    const home = makeTempDir("baton-mr-synth-total-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/202";
    const files: MrFileDiff[] = [
      {
        path: "src/clean.ts",
        oldPath: "src/clean.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const ok = 1;\n+export const ok2 = 2;",
      },
      {
        path: "src/risky1.ts",
        oldPath: "src/risky1.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const r1 = 1;\n+export const r1b = 2;",
      },
      {
        path: "src/risky2.ts",
        oldPath: "src/risky2.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const r2 = 1;\n+export const r2b = 2;",
      },
    ];

    const config = normalizeConfig({
      cli: {
        codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "codex",
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
          filter_categories: [],
        },
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
        ],
      },
    });

    try {
      const events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-s",
        headSha: "head-s",
        files,
        config,
        store,
        cliRunnerOverride: async (req) => {
          const promptText = req.stdin ?? "";
          if (promptText.includes("engineFindings")) {
            const payload = JSON.parse(promptText) as { files: Array<{ path: string }> };
            const lines = payload.files
              .map((f) =>
                JSON.stringify({
                  type: "file_reviewed",
                  path: f.path,
                  risk: "medium",
                  summary: `synthesized ${f.path}`,
                }),
              )
              .join("\n") + "\n";
            if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
            return { exitCode: 0, stdout: lines, stderr: "" };
          }

          const lines = [
            JSON.stringify({
              type: "file_reviewed",
              path: "src/clean.ts",
              risk: "none",
              summary: "clean",
            }),
            JSON.stringify({
              type: "finding",
              path: "src/risky1.ts",
              hunk: 1,
              risk: "medium",
              reason: `${req.cli} risky1`,
              suggestion: "fix risky1",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/risky1.ts",
              risk: "medium",
              summary: "risky1",
            }),
            JSON.stringify({
              type: "finding",
              path: "src/risky2.ts",
              hunk: 1,
              risk: "low",
              reason: `${req.cli} risky2`,
              suggestion: "fix risky2",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/risky2.ts",
              risk: "low",
              summary: "risky2",
            }),
          ].join("\n") + "\n";
          if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
          return { exitCode: 0, stdout: lines, stderr: "" };
        },
      })) {
        events.push(ev);
      }

      const engineStarts = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "engine_start" }> =>
          e.type === "engine_start",
      );
      assert.equal(engineStarts.length, 2);
      for (const ev of engineStarts) {
        assert.equal(ev.totalFiles, 3);
      }

      const engineProgresses = events.filter(
        (e): e is Extract<ReviewStreamEvent, { type: "engine_progress" }> =>
          e.type === "engine_progress",
      );
      assert.equal(engineProgresses.length, 2);
      for (const ev of engineProgresses) {
        assert.equal(ev.totalFiles, 3);
        assert.equal(ev.clusterIndex, 1);
        assert.equal(ev.totalClusters, 1);
      }

      const synthStart = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_start" }> =>
          e.type === "synthesis_start",
      );
      assert.ok(synthStart);
      // src/clean.ts has all risk === "none", so only 2 dirty files enter LLM synthesis
      assert.equal(synthStart.totalFiles, 2);
      assert.equal(synthStart.cachedFiles, 0);
      assert.equal(synthStart.cleanFiles, 1);
    } finally {
      store.close();
    }
  });

  it("synthesizes single-engine risky files when another engine fails and reports cachedFiles/cleanFiles on synthesis_start", async () => {
    const home = makeTempDir("baton-mr-single-engine-synth-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/203";
    const cleanFile: MrFileDiff = {
      path: "src/clean.ts",
      oldPath: "src/clean.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const ok = 1;\n+export const ok2 = 2;",
    };
    const cachedRiskyFile: MrFileDiff = {
      path: "src/cached-risky.ts",
      oldPath: "src/cached-risky.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const c2 = 2;",
    };
    const singleRiskyFile: MrFileDiff = {
      path: "src/single-risky.ts",
      oldPath: "src/single-risky.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const s = 1;\n+export const s2 = 2;",
    };

    const config = normalizeConfig({
      cli: {
        codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
        agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "codex",
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
          filter_categories: [],
        },
        engines: [
          { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
        ],
      },
    });

    try {
      // Pre-populate engine + synthesis cache for cachedRiskyFile (with agy failing).
      await reviewMrFile({
        canonicalUrl: mrUrl,
        baseSha: "base-s1",
        headSha: "head-s1",
        file: cachedRiskyFile,
        fingerprint: computeFileFingerprint(mrUrl, cachedRiskyFile),
        config,
        store,
        cliRunnerOverride: async (req) => {
          if (req.cli === "agy") {
            return { exitCode: 1, stdout: "", stderr: "agy failed" };
          }
          const promptText = req.stdin ?? "";
          if (promptText.includes("ENGINE FINDINGS")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                items: [
                  {
                    hunk: 1,
                    risk: "medium",
                    reason: "verified cached finding",
                    suggestion: "fix cached",
                  },
                ],
              }),
              stderr: "",
            };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              items: [
                {
                  hunk: 1,
                  risk: "medium",
                  reason: "codex cached risky",
                  suggestion: "fix cached",
                },
              ],
            }),
            stderr: "",
          };
        },
      });

      const synthPromptPaths: string[][] = [];
      const firstRunEvents: ReviewStreamEvent[] = [];
      const runner: NonNullable<Parameters<typeof streamReviewMr>[0]["cliRunnerOverride"]> = async (req) => {
        if (req.cli === "agy") {
          return { exitCode: 1, stdout: "", stderr: "agy unavailable" };
        }
        const promptText = req.stdin ?? "";
        if (promptText.includes("engineFindings")) {
          const jsonStart = promptText.indexOf('{"canonicalUrl"');
          assert.ok(jsonStart >= 0);
          const payload = JSON.parse(promptText.slice(jsonStart)) as {
            files: Array<{ path: string }>;
          };
          synthPromptPaths.push(payload.files.map((f) => f.path));
          const lines = payload.files
            .flatMap((f) => [
              JSON.stringify({
                type: "finding",
                path: f.path,
                hunk: 1,
                risk: "high",
                reason: `verified ${f.path}`,
                suggestion: `patch ${f.path}`,
              }),
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "high",
                summary: `synthesized ${f.path}`,
              }),
            ])
            .join("\n") + "\n";
          if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
          return { exitCode: 0, stdout: lines, stderr: "" };
        }

        const lines = [
          JSON.stringify({
            type: "file_reviewed",
            path: "src/clean.ts",
            risk: "none",
            summary: "clean",
          }),
          JSON.stringify({
            type: "finding",
            path: "src/single-risky.ts",
            hunk: 1,
            risk: "high",
            reason: "single engine risky",
            suggestion: "fix single risky",
          }),
          JSON.stringify({
            type: "file_reviewed",
            path: "src/single-risky.ts",
            risk: "high",
            summary: "risky",
          }),
        ].join("\n") + "\n";
        if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
        return { exitCode: 0, stdout: lines, stderr: "" };
      };

      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-s1",
        headSha: "head-s1",
        files: [cleanFile, cachedRiskyFile, singleRiskyFile],
        config,
        store,
        cliRunnerOverride: runner,
      })) {
        firstRunEvents.push(ev);
      }

      // Because agy failed, first run pauses before synthesis and emits confirmation event.
      const awaitingEv = firstRunEvents.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_awaiting_confirmation" }> =>
          e.type === "synthesis_awaiting_confirmation",
      );
      assert.ok(awaitingEv);
      assert.equal(awaitingEv.candidateFiles, 1);
      assert.equal(awaitingEv.failedEngines.length, 1);
      assert.equal(awaitingEv.failedEngines[0]?.engineId, "agy");
      assert.equal(synthPromptPaths.length, 0);

      // User confirms -> run synthesisOnly: true directly from persisted deep CR results.
      const events: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-s1",
        headSha: "head-s1",
        files: [cleanFile, cachedRiskyFile, singleRiskyFile],
        config,
        store,
        synthesisOnly: true,
        cliRunnerOverride: runner,
      })) {
        events.push(ev);
      }

      // Only single-risky.ts (succeeded.length === 1, risk !== "none") should enter LLM synthesis
      assert.deepEqual(synthPromptPaths, [["src/single-risky.ts"]]);

      const synthStart = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_start" }> =>
          e.type === "synthesis_start",
      );
      assert.ok(synthStart);
      assert.equal(synthStart.totalFiles, 1);
      assert.equal(synthStart.cachedFiles, 1);
      assert.equal(synthStart.cleanFiles, 1);

      const cachedEvents = events.filter((e) => e.type === "synthesis_cached");
      assert.equal(cachedEvents.length, 1);

      const doneEv = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done",
      );
      assert.ok(doneEv);
      assert.equal(doneEv.syntheses?.length, 3);
      const cleanSynth = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_file_done" }> =>
          e.type === "synthesis_file_done" && e.path === "src/clean.ts",
      );
      assert.ok(cleanSynth);
      assert.deepEqual(cleanSynth.result.items, []);

      const singleRiskySynth = events.find(
        (e): e is Extract<ReviewStreamEvent, { type: "synthesis_file_done" }> =>
          e.type === "synthesis_file_done" && e.path === "src/single-risky.ts",
      );
      assert.ok(singleRiskySynth);
      assert.equal(singleRiskySynth.result.items[0]?.risk, "high");
      assert.equal(singleRiskySynth.result.items[0]?.reason, "verified src/single-risky.ts");
    } finally {
      store.close();
    }
  });

  it("validates model/prompt metadata in synthesisOnly and keeps progress intact on cancellation", async () => {
    const tmpHome = makeTempDir("baton-mr-synth-meta-");
    const store = await openMrStore(tmpHome);
    try {
      const mrUrl = "https://github.com/org/repo/pull/888";
      const file: MrFileDiff = { path: "src/auth.ts", oldPath: "src/auth.ts", status: "M", plus: 2, minus: 0, patch: "@@ -1,1 +1,3 @@\n const a = 1;\n+const b = 2;\n+const c = 3;\n" };
      const fp = computeFileFingerprint(mrUrl, file);
      const config = normalizeConfig({
        cli: { codex: { enabled: true, review_models: ["gpt-5.4"] }, agy: { enabled: true, review_models: ["gemini-2.5-pro"] } },
        mr: {
          enabled: true, mode: "cross_review", synthesizer_engine_id: "codex", synthesizer_enabled: true, custom_prompt: "Check security strictly.",
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
            { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
          ],
          funnel: { l0_enabled: false, l1_enabled: false, filter_categories: [] },
        },
      });
      // Stale model for codex and stale promptHash for agy should both be rejected.
      store.saveEngineReview({
        canonicalUrl: mrUrl, path: file.path, fingerprint: fp, promptHash: "stale-prompt",
        result: { engineId: "agy", engineName: "AGY", engineKind: "local-cli", model: "gemini-2.5-pro", items: [{ hunk: 1, risk: "high", reason: "stale prompt finding", suggestion: "fix" }], updatedAt: Date.now() },
      });
      store.saveEngineReview({
        canonicalUrl: mrUrl, path: file.path, fingerprint: fp,
        result: { engineId: "codex", engineName: "Codex", engineKind: "local-cli", model: "old-model", items: [{ hunk: 1, risk: "high", reason: "stale model finding", suggestion: "fix" }], updatedAt: Date.now() },
      });
      store.upsertMrReviewProgress(mrUrl, {
        status: "completed", headSha: "head-888", totalFiles: 1, reviewedPaths: [file.path], remainingCount: 0, updatedAt: new Date().toISOString(),
      });

      const synthCalls: string[] = [];
      for await (const _ev of streamReviewMr({
        canonicalUrl: mrUrl, baseSha: "base-888", headSha: "head-888", files: [file], config, store, synthesisOnly: true,
        cliRunnerOverride: async (req) => { synthCalls.push(req.prompt); return { exitCode: 0, stdout: "", stderr: "" }; },
      })) { /* drain */ }
      assert.equal(synthCalls.length, 0);

      // Save a valid review + a funnel-excluded file (with stale valid cache), then verify exclusion & cancel preservation.
      const excludedFile: MrFileDiff = { path: "src/skip.ts", oldPath: "src/skip.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1,1 +1,2 @@\n const s = 1;\n+const t = 2;\n" };
      const excludedFp = computeFileFingerprint(mrUrl, excludedFile);
      store.saveEngineReview({
        canonicalUrl: mrUrl, path: excludedFile.path, fingerprint: excludedFp,
        result: { engineId: "codex", engineName: "Codex", engineKind: "local-cli", model: "gpt-5.4", items: [{ hunk: 1, risk: "high", reason: "excluded finding", suggestion: "fix" }], updatedAt: Date.now() },
      });
      store.saveFileTriages(mrUrl, [{ path: excludedFile.path, fingerprint: excludedFp, layer: "l1", category: "doc", priority: "low", reason: "skip", skipDeepCr: true, updatedAt: Date.now() }]);
      store.saveEngineReview({
        canonicalUrl: mrUrl, path: file.path, fingerprint: fp,
        result: { engineId: "codex", engineName: "Codex", engineKind: "local-cli", model: "gpt-5.4", items: [{ hunk: 1, risk: "high", reason: "valid finding", suggestion: "fix" }], updatedAt: Date.now() },
      });
      const ac = new AbortController();
      const synthEvents: ReviewStreamEvent[] = [];
      await assert.rejects(async () => {
        for await (const ev of streamReviewMr({
          canonicalUrl: mrUrl, baseSha: "base-888", headSha: "head-888", files: [file, excludedFile], config, store, synthesisOnly: true, signal: ac.signal,
          cliRunnerOverride: async () => { ac.abort(); const err = new Error("aborted"); err.name = "AbortError"; throw err; },
        })) { synthEvents.push(ev); }
      });
      const sStart = synthEvents.find((e): e is Extract<ReviewStreamEvent, { type: "synthesis_start" }> => e.type === "synthesis_start");
      assert.equal(sStart?.totalFiles, 1);
      const kept = store.getMrReviewProgress(mrUrl, "head-888");
      assert.equal(kept?.status, "completed");
      assert.deepEqual(kept?.reviewedPaths, [file.path]);
      assert.equal(kept?.remainingCount, 0);
    } finally {
      store.close();
    }
  });

  it("preserves incomplete progress when sole CodeRabbit engine hits quota mid-batch", async () => {
    const tmpHome = makeTempDir("baton-mr-cr-quota-progress-");
    const store = await openMrStore(tmpHome);
    try {
      const mrUrl = "https://github.com/org/repo/pull/889";
      const f1: MrFileDiff = { path: "src/one.ts", oldPath: "src/one.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n" };
      const f2: MrFileDiff = { path: "src/two.ts", oldPath: "src/two.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1,1 +1,2 @@\n const x = 1;\n+const y = 2;\n" };
      const config = normalizeConfig({
        plugins: { coderabbit: { enabled: true, disclaimer_accepted_at: "2026-01-01T00:00:00.000Z", allowed_hosts: ["github.com"] } },
        mr: { enabled: true, mode: "cross_review", engines: [], synthesizer_enabled: false, funnel: { l0_enabled: false, l1_enabled: false, filter_categories: [] } },
      });
      const quotaEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: mrUrl, baseSha: "base-889", headSha: "head-889", files: [f1, f2], config, store,
        codeRabbitRunnerOverride: async (opts) => {
          const r1: EngineReviewResult = { engineId: "coderabbit", engineName: "CodeRabbit Review", engineKind: "plugin", items: [], updatedAt: Date.now() };
          await opts.onEvent?.({ type: "engine_file_done", engineId: "coderabbit", path: f1.path, result: r1 });
          await opts.onEvent?.({ type: "engine_skipped", engineId: "coderabbit", engineName: "CodeRabbit Review", reason: "Quota exhausted", doneFiles: 1, totalFiles: 2 });
          return [r1];
        },
      })) { quotaEvents.push(ev); }
      const prog = store.getMrReviewProgress(mrUrl, "head-889");
      const doneEv = quotaEvents.find((e): e is Extract<ReviewStreamEvent, { type: "done" }> => e.type === "done");
      assert.equal(prog?.status, "error");
      assert.deepEqual(prog?.reviewedPaths, [f1.path]);
      assert.equal(prog?.remainingCount, 1);
      assert.equal(doneEv?.progress?.status, "error");
      assert.equal(doneEv?.progress?.remainingCount, 1);
    } finally {
      store.close();
    }
  });
});
