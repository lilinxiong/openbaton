import assert from "node:assert/strict";
import { describe, it } from "bun:test";
import { normalizeConfig } from "../src/lib/config.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { runHolisticEngineClusters } from "../src/lib/mr/reviewer/holistic.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { registerMrFoundationCleanup } from "./helpers/batch-b-mr-foundation.js";

const { isolated } = registerMrFoundationCleanup();

describe("MrReviewRepo legacy cache invalidation", () => {
  it("invalidates legacy empty holistic-mr rows and coderabbit parserVersion < 2 rows while keeping valid caches", async () => {
    const { home } = isolated();
    const store = await openMrStore(home);
    const url = "https://github.com/octocat/repo/pull/101";

    try {
      // 1) Legacy holistic-mr with items: [] and no error -> cache miss
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/empty-holistic.ts",
        fingerprint: "fp-1",
        result: {
          engineId: "codex",
          engineName: "Codex",
          engineKind: "builtin-cli",
          model: "gpt-5.4",
          items: [],
          context: { mode: "holistic-mr", complete: true },
          updatedAt: 100,
        },
      });
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/empty-holistic.ts",
          fingerprint: "fp-1",
          engineId: "codex",
        }),
        null,
      );

      // 2) Valid holistic-mr with risk: "none" item -> cache hit
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/clean-holistic.ts",
        fingerprint: "fp-2",
        result: {
          engineId: "codex",
          engineName: "Codex",
          engineKind: "builtin-cli",
          model: "gpt-5.4",
          items: [
            {
              hunk: 0,
              side: "file",
              risk: "none",
              reason: "No issues found",
              suggestion: "无需修改",
            },
          ],
          context: { mode: "holistic-mr", complete: true },
          updatedAt: 101,
        },
      });
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/clean-holistic.ts",
          fingerprint: "fp-2",
          engineId: "codex",
        })?.items[0]?.risk,
        "none",
      );

      // 3) holistic-mr with error -> NOT treated as legacy empty false-success
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/errored-holistic.ts",
        fingerprint: "fp-3",
        result: {
          engineId: "codex",
          engineName: "Codex",
          engineKind: "builtin-cli",
          model: "gpt-5.4",
          items: [],
          error: "timeout",
          context: { mode: "holistic-mr", complete: false },
          updatedAt: 102,
        },
      });
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/errored-holistic.ts",
          fingerprint: "fp-3",
          engineId: "codex",
        })?.error,
        "timeout",
      );

      // 4) Legacy coderabbit without parserVersion -> cache miss
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/cr-legacy.ts",
        fingerprint: "fp-4",
        result: {
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          engineKind: "plugin",
          model: "coderabbit-cli",
          items: [{ hunk: 0, newLine: 1, risk: "unknown", reason: "old", suggestion: "" }],
          context: { mode: "coderabbit-cli", complete: true },
          updatedAt: 103,
        },
      });
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/cr-legacy.ts",
          fingerprint: "fp-4",
          engineId: "coderabbit",
        }),
        null,
      );

      // 5) Legacy coderabbit with parserVersion: 1 -> cache miss
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/cr-v1.ts",
        fingerprint: "fp-5",
        result: {
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          engineKind: "plugin",
          model: "coderabbit-cli",
          items: [],
          context: { mode: "coderabbit-cli", complete: true, parserVersion: 1 },
          updatedAt: 104,
        },
      });
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/cr-v1.ts",
          fingerprint: "fp-5",
          engineId: "coderabbit",
        }),
        null,
      );

      // 6) Current coderabbit with parserVersion: 2 (even items: []) -> cache hit
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/cr-v2.ts",
        fingerprint: "fp-6",
        result: {
          engineId: "coderabbit",
          engineName: "CodeRabbit Review",
          engineKind: "plugin",
          model: "coderabbit-cli",
          items: [],
          context: { mode: "coderabbit-cli", complete: true, parserVersion: 2 },
          updatedAt: 105,
        },
      });
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/cr-v2.ts",
          fingerprint: "fp-6",
          engineId: "coderabbit",
        })?.context?.parserVersion,
        2,
      );

      // 7) Non-holistic, non-coderabbit empty review remains cached
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/other.ts",
        fingerprint: "fp-7",
        result: {
          engineId: "deepseek-1",
          engineName: "DeepSeek",
          engineKind: "api-key",
          model: "deepseek-chat",
          items: [],
          context: { mode: "single-file", complete: true },
          updatedAt: 106,
        },
      });
      assert.ok(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/other.ts",
          fingerprint: "fp-7",
          engineId: "deepseek-1",
        }),
      );
    } finally {
      store.close();
    }
  });
});

describe("Holistic review 0-event fail-closed", () => {
  it("throws instead of persisting items: [] when stream emits 0 structured events", async () => {
    const { home, env } = isolated();
    const store = await openMrStore(home);
    const canonicalUrl = "https://github.com/octocat/repo/pull/102";
    const file: MrFileDiff = {
      path: "src/foo.ts",
      oldPath: "src/foo.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = 2;",
    };
    const fp = computeFileFingerprint(canonicalUrl, file);
    const config = normalizeConfig({ cli: {}, mr: { enabled: true } });
    const sseText = (text: string) =>
      new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } },
      );

    try {
      const emitted: string[] = [];
      await assert.rejects(
        () =>
          runHolisticEngineClusters({
            engine: {
              id: "ds",
              name: "DeepSeek",
              kind: "api-key",
              protocol: "openai-compatible",
              preset: "deepseek",
              baseUrl: "https://api.deepseek.com/v1",
              model: "deepseek-chat",
              candidateModels: ["deepseek-chat"],
              available: true,
              enabled: true,
            },
            mrMeta: { canonicalUrl, title: "test", baseSha: "b1", headSha: "h1", files: [file] },
            dirtyFiles: [
              {
                file,
                fingerprint: fp,
                isLfs: false,
                annotatedPatch: file.patch,
                patchBytes: Buffer.byteLength(file.patch, "utf8"),
              },
            ],
            stageDir: home,
            config,
            secrets: { engineApiKeys: { ds: "sk-test" }, hostCookies: {}, hostTokens: {} },
            store,
            timeoutMs: 5000,
            idleTimeoutMs: 5000,
            totalTimeoutMs: 5000,
            env,
            fetchOverride: async () => sseText("plain prose without any ndjson events\n"),
            emit: (ev) => {
              emitted.push(ev.type);
            },
          }),
        /0 structured review events/i,
      );
      assert.equal(emitted.includes("engine_file_done"), false);
      assert.equal(store.listEngineReviews({ canonicalUrl }).length, 0);

      // With a valid file_reviewed event, succeeds and persists risk: "none"
      const okResults = await runHolisticEngineClusters({
        engine: {
          id: "ds",
          name: "DeepSeek",
          kind: "api-key",
          protocol: "openai-compatible",
          preset: "deepseek",
          baseUrl: "https://api.deepseek.com/v1",
          model: "deepseek-chat",
          candidateModels: ["deepseek-chat"],
          available: true,
          enabled: true,
        },
        mrMeta: { canonicalUrl, title: "test", baseSha: "b1", headSha: "h1", files: [file] },
        dirtyFiles: [
          {
            file,
            fingerprint: fp,
            isLfs: false,
            annotatedPatch: file.patch,
            patchBytes: Buffer.byteLength(file.patch, "utf8"),
          },
        ],
        stageDir: home,
        config,
        secrets: { engineApiKeys: { ds: "sk-test" }, hostCookies: {}, hostTokens: {} },
        store,
        timeoutMs: 5000,
        idleTimeoutMs: 5000,
        totalTimeoutMs: 5000,
        env,
        fetchOverride: async () =>
          sseText(
            `${JSON.stringify({ type: "file_reviewed", path: "src/foo.ts", risk: "none", summary: "ok" })}\n`,
          ),
        emit: () => {},
      });
      assert.equal(okResults.length, 1);
      assert.equal(okResults[0].items.length, 1);
      assert.equal(okResults[0].items[0].risk, "none");
    } finally {
      store.close();
    }
  });
});
