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

describe("MR custom review prompt resolution and injection", () => {
  it("resolves default prompt when undefined, trims custom text, and disables on empty/whitespace", () => {
    assert.ok(DEFAULT_MR_CUSTOM_PROMPT.includes("1. 聚焦真实风险，控制审阅噪声"));
    assert.ok(DEFAULT_MR_CUSTOM_PROMPT.includes("4. 结论简洁，修复可执行"));
    assert.equal(resolveMrCustomPrompt(undefined), DEFAULT_MR_CUSTOM_PROMPT);
    assert.equal(resolveMrCustomPrompt(""), "");
    assert.equal(resolveMrCustomPrompt("   \n\t "), "");
    assert.equal(resolveMrCustomPrompt("  Check SQL injection  "), "Check SQL injection");

    const base = "BASE SYSTEM PROMPT";
    assert.equal(appendCustomReviewPrompt(base, ""), base);
    assert.equal(appendCustomReviewPrompt(base, "   "), base);

    const withDefault = appendCustomReviewPrompt(base, undefined);
    assert.ok(withDefault.startsWith(base));
    assert.ok(withDefault.includes("## Additional User Review Guidelines"));
    assert.ok(withDefault.includes("JSON/NDJSON"));
    assert.ok(withDefault.includes(DEFAULT_MR_CUSTOM_PROMPT));

    const withCustom = appendCustomReviewPrompt(base, "  Verify auth boundaries  ");
    assert.ok(withCustom.includes("## Additional User Review Guidelines"));
    assert.ok(withCustom.includes("Verify auth boundaries"));
    assert.equal(withCustom.includes(DEFAULT_MR_CUSTOM_PROMPT), false);
  });

  it("injects custom_prompt into single-file review and synthesis runners", async () => {
    const file: MrFileDiff = {
      path: "src/auth.ts",
      oldPath: "src/auth.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: [
        "diff --git a/src/auth.ts b/src/auth.ts",
        "--- a/src/auth.ts",
        "+++ b/src/auth.ts",
        "@@ -1,2 +1,2 @@",
        "-export const ok = false;",
        "+export const ok = true;",
      ].join("\n"),
    };

    const runCase = async (customPrompt: string | undefined) => {
      const capturedPrompts: string[] = [];
      const config: Config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          ...(customPrompt !== undefined ? { custom_prompt: customPrompt } : {}),
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          ],
        },
      });

      await reviewMrFile({
        canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/901",
        baseSha: "base-cp-1",
        headSha: "head-cp-1",
        file,
        config,
        cliRunnerOverride: async (req: CliRunRequest) => {
          capturedPrompts.push(req.stdin ?? "");
          const payload = JSON.stringify({
            items: [
              {
                hunk: 1,
                risk: "medium",
                reason: "issue found",
                suggestion: "fix it",
              },
            ],
          });
          if (req.outputFile) fs.writeFileSync(req.outputFile, payload, "utf8");
          return { exitCode: 0, stdout: payload, stderr: "" };
        },
      });
      return capturedPrompts;
    };

    const defaultPrompts = await runCase(undefined);
    assert.equal(defaultPrompts.length, 2);
    for (const p of defaultPrompts) {
      assert.ok(p.includes("## Additional User Review Guidelines"));
      assert.ok(p.includes(DEFAULT_MR_CUSTOM_PROMPT));
    }

    const customPrompts = await runCase("Check token expiry handling");
    assert.equal(customPrompts.length, 2);
    for (const p of customPrompts) {
      assert.ok(p.includes("## Additional User Review Guidelines"));
      assert.ok(p.includes("Check token expiry handling"));
      assert.equal(p.includes(DEFAULT_MR_CUSTOM_PROMPT), false);
    }

    const disabledPrompts = await runCase("");
    assert.equal(disabledPrompts.length, 2);
    for (const p of disabledPrompts) {
      assert.equal(p.includes("## Additional User Review Guidelines"), false);
      assert.equal(p.includes(DEFAULT_MR_CUSTOM_PROMPT), false);
    }
  });

  it("injects custom_prompt into holistic cluster review and holistic synthesis runners", async () => {
    const file: MrFileDiff = {
      path: "src/service.ts",
      oldPath: "src/service.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: [
        "diff --git a/src/service.ts b/src/service.ts",
        "--- a/src/service.ts",
        "+++ b/src/service.ts",
        "@@ -1,2 +1,2 @@",
        "-export const v = 1;",
        "+export const v = 2;",
      ].join("\n"),
    };

    const runHolisticCase = async (customPrompt: string | undefined) => {
      const reviewPrompts: string[] = [];
      const synthPrompts: string[] = [];
      const config: Config = normalizeConfig({
        cli: {
          codex: { enabled: true, review_models: ["gpt-5"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          ...(customPrompt !== undefined ? { custom_prompt: customPrompt } : {}),
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
          ],
        },
      });

      for await (const _ev of streamReviewMr({
        canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/902",
        baseSha: "base-hcp-1",
        headSha: "head-hcp-1",
        files: [file],
        config,
        cliRunnerOverride: async (req: CliRunRequest) => {
          const stdin = req.stdin ?? "";
          const isSynth = stdin.includes("engineFindings");
          if (isSynth) synthPrompts.push(stdin);
          else reviewPrompts.push(stdin);

          const lines = [
            JSON.stringify({
              type: "finding",
              path: "src/service.ts",
              hunk: 1,
              risk: "high",
              reason: "risky change",
              suggestion: "fix service",
            }),
            JSON.stringify({
              type: "file_reviewed",
              path: "src/service.ts",
              risk: "high",
              summary: "done",
            }),
          ].join("\n") + "\n";
          if (req.outputFile) fs.writeFileSync(req.outputFile, lines, "utf8");
          return { exitCode: 0, stdout: lines, stderr: "" };
        },
      })) {
        // drain stream
      }

      return { reviewPrompts, synthPrompts };
    };

    const def = await runHolisticCase(undefined);
    assert.equal(def.reviewPrompts.length, 1);
    assert.equal(def.synthPrompts.length, 1);
    assert.ok(def.reviewPrompts[0].includes("## Additional User Review Guidelines"));
    assert.ok(def.reviewPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT));
    assert.ok(def.synthPrompts[0].includes("## Additional User Review Guidelines"));
    assert.ok(def.synthPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT));

    const custom = await runHolisticCase("Ensure backward compatibility");
    assert.equal(custom.reviewPrompts.length, 1);
    assert.equal(custom.synthPrompts.length, 1);
    assert.ok(custom.reviewPrompts[0].includes("Ensure backward compatibility"));
    assert.equal(custom.reviewPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT), false);
    assert.ok(custom.synthPrompts[0].includes("Ensure backward compatibility"));
    assert.equal(custom.synthPrompts[0].includes(DEFAULT_MR_CUSTOM_PROMPT), false);

    const disabled = await runHolisticCase("");
    assert.equal(disabled.reviewPrompts.length, 1);
    assert.equal(disabled.synthPrompts.length, 1);
    assert.equal(disabled.reviewPrompts[0].includes("## Additional User Review Guidelines"), false);
    assert.equal(disabled.synthPrompts[0].includes("## Additional User Review Guidelines"), false);
  });

  it("clears persisted engine reviews, syntheses, triages, progress, and comments on forceRefresh non-resume while preserving resume", async () => {
    const home = makeTempDir("baton-mr-force-reset-home-");
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/404";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const b = 1;\n+const b = 2;",
      },
    ];
    const fpA = computeFileFingerprint(mrUrl, files[0]);
    const fpB = computeFileFingerprint(mrUrl, files[1]);
    const config: Config = normalizeConfig({
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "ds",
        funnel: {
          l0_enabled: false,
          l1_enabled: false,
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
      engineApiKeys: { ds: "sk-test-force-reset" },
      hostCookies: {},
      hostTokens: {},
    };

    try {
      // Seed stale persisted artifacts from a previous review run + a user comment
      const staleEngineRes: EngineReviewResult = {
        engineId: "ds",
        engineName: "DeepSeek",
        engineKind: "api-key",
        model: "deepseek-chat",
        items: [
          {
            hunk: 1,
            risk: "high",
            reason: "stale finding",
            suggestion: "stale fix",
          },
        ],
        summary: "stale summary",
        updatedAt: Date.now(),
      };
      store.saveEngineReview({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        isLfs: false,
        result: staleEngineRes,
      });
      store.saveSynthesis({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        isLfs: false,
        result: {
          synthesizerEngineId: "ds",
          synthesizerName: "DeepSeek",
          model: "deepseek-chat",
          items: [
            {
              hunk: 1,
              risk: "high",
              reason: "stale synthesis",
              suggestion: "stale synth fix",
              sources: [{ engineId: "ds", engineName: "DeepSeek", risk: "high" }],
            },
          ],
          inputsHash: computeSynthesisInputsHash("ds", [staleEngineRes]),
          updatedAt: Date.now(),
        },
      });
      store.saveFileTriages(mrUrl, [
        {
          path: "src/a.ts",
          fingerprint: fpA,
          layer: "l1",
          category: "noise",
          priority: "low",
          skipDeepCr: true,
          reason: "stale exclusion",
        },
        {
          path: "src/b.ts",
          fingerprint: fpB,
          layer: "l1",
          category: "real_code",
          priority: "high",
          skipDeepCr: false,
          reason: "stale triage",
        },
      ]);
      store.upsertMrReviewProgress(mrUrl, {
        status: "cancelled",
        headSha: "head-sha-404",
        totalFiles: 2,
        reviewedPaths: ["src/a.ts"],
        remainingCount: 1,
        updatedAt: new Date().toISOString(),
      });
      store.upsertMrComment({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        hunkIndex: 1,
        body: "Keep this user comment",
      });

      // 1) Resume mode must preserve already-persisted state and skip src/a.ts
      const resumedPromptPaths: string[] = [];
      await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base-sha-404",
        headSha: "head-sha-404",
        files,
        resume: true,
        config,
        secrets,
        store,
        fetchOverride: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as {
            messages?: Array<{ content?: string }>;
          };
          const content = body.messages?.[1]?.content ?? "{}";
          if (content.includes("engineFindings")) {
            return new Response(
              JSON.stringify({ choices: [{ message: { content: "" } }] }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          const parsedPrompt = JSON.parse(content) as {
            files?: Array<{ path: string }>;
          };
          for (const f of parsedPrompt.files ?? []) {
            resumedPromptPaths.push(f.path);
          }
          const lines = (parsedPrompt.files ?? [])
            .map((f) =>
              JSON.stringify({
                type: "file_reviewed",
                path: f.path,
                risk: "none",
                summary: "resumed ok",
              }),
            )
            .join("\n") + "\n";
          return new Response(
            JSON.stringify({ choices: [{ message: { content: lines } }] }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        },
      });

      assert.deepEqual(resumedPromptPaths, ["src/b.ts"]);
      assert.equal(store.listFileTriages(mrUrl).length, 2);
      assert.ok(
        store.getEngineReview({
          canonicalUrl: mrUrl,
          path: "src/a.ts",
          fingerprint: fpA,
          engineId: "ds",
        }),
      );
      assert.ok(
        store.getSynthesis({
          canonicalUrl: mrUrl,
          path: "src/a.ts",
          fingerprint: fpA,
        }),
      );
      assert.equal(store.listMrComments(mrUrl).length, 1);
      assert.equal(store.listMrComments(mrUrl)[0].body, "Keep this user comment");

      // 2) Full forceRefresh (!resume) must immediately clear persisted engine reviews,
      // syntheses, triages, progress, and comments before streaming starts so aborting mid-review
      // never resurrects stale state on reload.
      const abortCtrl = new AbortController();
      const forceEvents: ReviewStreamEvent[] = [];
      await assert.rejects(
        async () => {
          for await (const ev of streamReviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base-sha-404",
            headSha: "head-sha-404",
            files,
            forceRefresh: true,
            resume: false,
            config,
            secrets,
            store,
            signal: abortCtrl.signal,
            fetchOverride: async () => {
              abortCtrl.abort(new Error("User cancelled mid-review"));
              throw Object.assign(new Error("aborted"), { name: "AbortError" });
            },
          })) {
            forceEvents.push(ev);
          }
        },
        (err: unknown) => err instanceof Error && err.name === "AbortError",
      );

      assert.deepEqual(store.listEngineReviews({ canonicalUrl: mrUrl }), []);
      assert.deepEqual(store.listSyntheses({ canonicalUrl: mrUrl }), []);
      assert.deepEqual(store.listFileTriages(mrUrl), []);
      const progAfterAbort = store.getMrReviewProgress(mrUrl, "head-sha-404");
      assert.ok(progAfterAbort);
      assert.equal(progAfterAbort.status, "cancelled");
      assert.deepEqual(progAfterAbort.reviewedPaths, []);
      assert.equal(progAfterAbort.remainingCount, 2);
      assert.deepEqual(store.listMrComments(mrUrl), []);
      const syncedEv = forceEvents.find(
        (e): e is Extract<ReviewStreamEvent, { type: "comments_synced" }> =>
          e.type === "comments_synced",
      );
      assert.ok(syncedEv);
      assert.deepEqual(syncedEv.comments, []);
      assert.equal(syncedEv.prunedCommentIds.length, 1);
    } finally {
      store.close();
    }
  });

});
