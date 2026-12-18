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

describe("MR review cancel, checkpoint persistence, and resumable review", () => {
  it("persists mr_review_progress in SQLite, checks headSha match, and clears cleanly", async () => {
    const home = makeTempDir("baton-mr-progress-home-");
    const store = await openMrStore(home);
    const mrKey = "https://github.com/octocat/hello/pull/42";
    try {
      assert.equal(getMrReviewProgress(store, mrKey, "sha-1"), null);

      upsertMrReviewProgress(store, mrKey, {
        status: "cancelled",
        headSha: "sha-1",
        totalFiles: 3,
        reviewedPaths: ["src/a.ts", "src/a.ts"],
        remainingCount: 2,
        updatedAt: "2026-12-18T00:00:00.000Z",
      });

      const loadedSameSha = getMrReviewProgress(store, mrKey, "sha-1");
      assert.ok(loadedSameSha);
      assert.equal(loadedSameSha.status, "cancelled");
      assert.equal(loadedSameSha.totalFiles, 3);
      assert.deepEqual(loadedSameSha.reviewedPaths, ["src/a.ts"]);
      assert.equal(loadedSameSha.remainingCount, 2);

      // Mismatched headSha must return null
      assert.equal(getMrReviewProgress(store, mrKey, "sha-2"), null);
      // Without headSha filter returns the stored row
      assert.ok(getMrReviewProgress(store, mrKey));

      clearMrReviewProgress(store, mrKey);
      assert.equal(getMrReviewProgress(store, mrKey), null);
    } finally {
      store.close();
    }
  });

  it("terminates real CLI child process with SIGTERM on AbortSignal and stops L1 triage batches", async () => {
    const ac = new AbortController();
    const startMs = Date.now();
    const runnerPromise = defaultCliRunner({
      cli: "sleep-cli",
      command: process.execPath,
      args: ["-e", "setTimeout(() => {}, 30000);"],
      stdin: "",
      env: process.env,
      timeoutMs: 10_000,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(new Error("user cancelled")), 40);
    await assert.rejects(
      () => runnerPromise,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(Date.now() - startMs < 4000, "aborted CLI child should exit quickly");

    // Verify runFunnelL1Triage stops launching subsequent batches when aborted
    const l1Items = Array.from({ length: 16 }, (_, idx) => ({
      file: {
        path: `src/f${idx}.ts`,
        oldPath: `src/f${idx}.ts`,
        status: "M" as const,
        plus: 1,
        minus: 0,
        patch: `@@ -1,1 +1,2 @@\n const a = ${idx};\n+const b = ${idx};`,
      },
      fingerprint: `fp-${idx}`,
    }));
    const l1Config = normalizeConfig({
      cli: {},
      providers: {
        ds: {
          name: "DeepSeek",
          protocol: "openai-compatible",
          base_url: "https://api.deepseek.com/v1",
          triage_models: ["deepseek-chat"],
          mr_enabled: true,
          disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
      mr: {
        enabled: true,
        funnel: {
          l0_enabled: true,
          l1_enabled: true,
          l1_provider_id: "ds",
          filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        },
      },
    });
    const l1Ac = new AbortController();
    let l1Calls = 0;
    await assert.rejects(
      () =>
        runFunnelL1Triage({
          canonicalUrl: "https://github.com/octocat/hello/pull/50",
          items: l1Items,
          funnelConfig: l1Config.mr!.funnel!,
          config: l1Config,
          secrets: { engineApiKeys: { "provider:ds": "sk-test" }, hostCookies: {}, hostTokens: {} },
          signal: l1Ac.signal,
          fetchOverride: async (_url, init) => {
            l1Calls += 1;
            const payload = JSON.parse(String(init?.body ?? "{}")) as {
              messages?: Array<{ content?: string }>;
            };
            const userMsg = JSON.parse(payload.messages?.[1]?.content ?? "{}") as {
              files: Array<{ path: string }>;
            };
            l1Ac.abort(new Error("cancel after batch 1"));
            return new Response(
              JSON.stringify({
                choices: [
                  {
                    message: {
                      content: JSON.stringify({
                        files: userMsg.files.map((f) => ({
                          path: f.path,
                          category: "real_code",
                          priority: "medium",
                          reason: "ok",
                        })),
                      }),
                    },
                  },
                ],
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          },
        }),
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.equal(l1Calls, 1, "must not launch batch 2 after signal abort");
  });

  it("emits cancelled checkpoint on abort, skips reviewedPaths on resume:true, and resets on resume:false", async () => {
    const home = makeTempDir("baton-mr-resume-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/88";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const a2 = 2;",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const b = 1;\n+export const b2 = 2;",
      },
      {
        path: "src/c.ts",
        oldPath: "src/c.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const c2 = 2;",
      },
    ];
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
          filter_categories: [],
        },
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
    });
    const secrets: MrSecretsData = {
      engineApiKeys: { ds: "sk-test-resume" },
      hostCookies: {},
      hostTokens: {},
    };

    try {
      // 1) Start review, emit finding + file_reviewed for src/a.ts, then hang and abort
      const ac1 = new AbortController();
      const events1: ReviewStreamEvent[] = [];
      await assert.rejects(
        async () => {
          for await (const ev of streamReviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-sha",
            headSha: "head-sha-1",
            files,
            config,
            secrets,
            store,
            signal: ac1.signal,
            fetchOverride: async (_url, init) => {
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  const enc = new TextEncoder();
                  const lines = [
                    JSON.stringify({
                      type: "finding",
                      path: "src/a.ts",
                      hunk: 1,
                      risk: "medium",
                      reason: "a.ts preserved finding",
                      suggestion: "fix a.ts",
                    }),
                    JSON.stringify({
                      type: "file_reviewed",
                      path: "src/a.ts",
                      risk: "medium",
                      summary: "a.ts reviewed",
                    }),
                  ].join("\n") + "\n";
                  controller.enqueue(
                    enc.encode(
                      `data: ${JSON.stringify({ choices: [{ delta: { content: lines } }] })}\n\n`,
                    ),
                  );
                  init?.signal?.addEventListener(
                    "abort",
                    () => {
                      controller.error(Object.assign(new Error("aborted"), { name: "AbortError" }));
                    },
                    { once: true },
                  );
                },
              });
              return new Response(stream, {
                status: 200,
                headers: { "Content-Type": "text/event-stream" },
              });
            },
            onEvent: (ev) => {
              events1.push(ev);
              if (ev.type === "engine_file_done" && ev.path === "src/a.ts") {
                ac1.abort(new Error("User cancelled"));
              }
            },
          })) {
            // consumed via onEvent + iterator
          }
        },
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      const cancelEv = events1.find((e) => e.type === "cancelled");
      assert.ok(cancelEv && cancelEv.type === "cancelled");
      assert.equal(cancelEv.reviewedCount, 1);
      assert.equal(cancelEv.totalFiles, 3);
      assert.equal(cancelEv.remainingCount, 2);
      assert.deepEqual(cancelEv.progress?.reviewedPaths, ["src/a.ts"]);

      const storedAfterCancel = store.getMrReviewProgress(mrUrl, "head-sha-1");
      assert.ok(storedAfterCancel);
      assert.equal(storedAfterCancel.status, "cancelled");
      assert.deepEqual(storedAfterCancel.reviewedPaths, ["src/a.ts"]);
      assert.equal(storedAfterCancel.remainingCount, 2);

      // 2) Resume review: must skip src/a.ts and review only src/b.ts and src/c.ts
      const promptFilePathsOnResume: string[] = [];
      const resumeResult = await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha",
        headSha: "head-sha-1",
        files,
        resume: true,
        config,
        secrets,
        store,
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
            files: Array<{ path: string }>;
          };
          for (const f of promptObj.files) {
            promptFilePathsOnResume.push(f.path);
          }
          const ndjson = promptObj.files
            .map((f) =>
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "low",
                summary: `${f.path} ok`,
              }),
            )
            .join("\n") + "\n";
          return new Response(
            JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });

      assert.deepEqual(promptFilePathsOnResume.sort(), ["src/b.ts", "src/c.ts"]);
      assert.equal(resumeResult.engines.ds.length, 3);
      const fpA = computeFileFingerprint(mrUrl, files[0]);
      const preservedA = store.getEngineReview({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        engineId: "ds",
      });
      assert.ok(preservedA);
      assert.equal(preservedA.items[0].reason, "a.ts preserved finding");

      const completedProgress = store.getMrReviewProgress(mrUrl, "head-sha-1");
      assert.ok(completedProgress);
      assert.equal(completedProgress.status, "completed");
      assert.equal(completedProgress.remainingCount, 0);
      assert.deepEqual([...completedProgress.reviewedPaths].sort(), [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
      ]);

      // 3) Engine error after partial progress marks status: 'error' with remainingCount > 0
      await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha",
        headSha: "head-sha-2",
        files,
        forceRefresh: true,
        config,
        secrets,
        store,
        fetchOverride: async () => {
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(
                enc.encode(
                  `data: ${JSON.stringify({
                    choices: [
                      {
                        delta: {
                          content: `${JSON.stringify({
                            type: "file_reviewed",
                            path: "src/a.ts",
                            risk: "none",
                            summary: "ok",
                          })}\n`,
                        },
                      },
                    ],
                  })}\n\n`,
                ),
              );
              setTimeout(() => controller.error(new Error("stream boom")), 10);
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        },
      });
      const errProgress = store.getMrReviewProgress(mrUrl, "head-sha-2");
      assert.ok(errProgress);
      assert.equal(errProgress.status, "error");
      assert.deepEqual(errProgress.reviewedPaths, ["src/a.ts"]);
      assert.equal(errProgress.remainingCount, 2);

      // Unhandled exception after partial progress also marks status: 'error'
      await assert.rejects(
        () =>
          reviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-sha",
            headSha: "head-sha-3",
            files,
            forceRefresh: true,
            config,
            secrets,
            store,
            fetchOverride: async () =>
              new Response(
                JSON.stringify({
                  choices: [
                    {
                      message: {
                        content: `${JSON.stringify({
                          type: "file_reviewed",
                          path: "src/a.ts",
                          risk: "none",
                          summary: "ok",
                        })}\n`,
                      },
                    },
                  ],
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
              ),
            onEvent: (ev) => {
              if (ev.type === "engine_file_done" && ev.path === "src/b.ts") {
                throw new Error("fatal handler failure");
              }
            },
          }),
        /fatal handler failure/,
      );
      const fatalProgress = store.getMrReviewProgress(mrUrl, "head-sha-3");
      assert.ok(fatalProgress);
      assert.equal(fatalProgress.status, "error");
      assert.ok(fatalProgress.reviewedPaths.includes("src/a.ts"));

      // Non-resume full run clears prior progress
      let fullPaths: string[] = [];
      await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha",
        headSha: "head-sha-1",
        files,
        resume: false,
        forceRefresh: true,
        config,
        secrets,
        store,
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
            files: Array<{ path: string }>;
          };
          fullPaths = promptObj.files.map((f) => f.path);
          const ndjson = promptObj.files
            .map((f) =>
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "none",
                summary: "fresh",
              }),
            )
            .join("\n") + "\n";
          return new Response(
            JSON.stringify({ choices: [{ message: { content: ndjson } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });
      assert.deepEqual(fullPaths.sort(), ["src/a.ts", "src/b.ts", "src/c.ts"]);
    } finally {
      store.close();
    }
  });
});
