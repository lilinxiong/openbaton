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

describe("MR hunk parsing, splitting, and merging", () => {
  it("parses multi-hunk unified patches including zero-count and omitted-count headers", () => {
    const patch = [
      "diff --git a/src/demo.ts b/src/demo.ts",
      "index 1111111..2222222 100644",
      "--- a/src/demo.ts",
      "+++ b/src/demo.ts",
      "@@ -0,0 +1,2 @@",
      "+const a = 1;",
      "+const b = 2;",
      "@@ -10 +12,0 @@ function foo() {",
      "-oldLine();",
      "\\ No newline at end of file",
    ].join("\n");

    const hunks = parsePatchHunks(patch);
    assert.equal(hunks.length, 2);
    assert.deepEqual(
      {
        index: hunks[0].index,
        oldStart: hunks[0].oldStart,
        oldCount: hunks[0].oldCount,
        newStart: hunks[0].newStart,
        newCount: hunks[0].newCount,
      },
      { index: 1, oldStart: 0, oldCount: 0, newStart: 1, newCount: 2 },
    );
    assert.deepEqual(
      {
        index: hunks[1].index,
        oldStart: hunks[1].oldStart,
        oldCount: hunks[1].oldCount,
        newStart: hunks[1].newStart,
        newCount: hunks[1].newCount,
      },
      { index: 2, oldStart: 10, oldCount: 1, newStart: 12, newCount: 0 },
    );
    assert.match(hunks[1].text, /No newline at end of file/);
  });

  it("splits oversized hunks on newline boundaries with context only on part 1 and never repeats a hunk in one batch", () => {
    const longLines = Array.from({ length: 180 }, (_, idx) => `+const value_${idx} = "${"x".repeat(500)}";`).join("\n");
    const hunks = parsePatchHunks(
      `@@ -1,1 +1,180 @@\n-const init = 0;\n${longLines}`,
    );
    const batches = buildHunkBatches(hunks, { 1: "新版原文\n1: function demo() {" }, {
      filePath: "src/big.ts",
    });

    assert.ok(batches.length >= 2, `Expected multiple batches, got ${batches.length}`);
    for (const batch of batches) {
      assert.ok(batch.length <= MAX_HUNKS_PER_BATCH);
      const hunkIds = batch.map((b) => b.hunk);
      assert.equal(new Set(hunkIds).size, hunkIds.length);
      assert.ok(Buffer.byteLength(JSON.stringify({ path: "src/big.ts", hunks: batch }), "utf8") <= INPUT_BYTES + 4096);
    }

    const parts = batches.flat();
    assert.equal(parts[0].part, 1);
    assert.equal(parts[0].totalParts, parts.length);
    assert.ok(parts[0].context?.includes("function demo()"));
    for (let i = 1; i < parts.length; i += 1) {
      assert.equal(parts[i].part, i + 1);
      assert.equal(parts[i].totalParts, parts.length);
      assert.equal(parts[i].context, undefined);
      assert.ok(parts[i - 1].text.endsWith("\n"), "Expected split at newline boundary");
    }
  });

  it("packs multiple small hunks up to MAX_HUNKS_PER_BATCH", () => {
    const patch = Array.from({ length: 15 }, (_, idx) =>
      `@@ -${idx * 10 + 1},1 +${idx * 10 + 1},1 @@\n-a\n+b`,
    ).join("\n");
    const hunks = parsePatchHunks(patch);
    const batches = buildHunkBatches(hunks);
    assert.equal(batches.length, 2);
    assert.equal(batches[0].length, MAX_HUNKS_PER_BATCH);
    assert.equal(batches[1].length, 3);
  });

  it("merges multi-part results using max risk severity and numbered reasons/suggestions", () => {
    const merged = mergePartResults([
      { hunk: 1, risk: "none", reason: "No issue", suggestion: "Keep as is" },
      { hunk: 1, risk: "low", reason: "Minor leak", suggestion: "Close handle" },
      { hunk: 1, risk: "high", reason: "SQL injection", suggestion: "Use params" },
    ]);
    assert.equal(merged.risk, "high");
    assert.doesNotMatch(merged.reason, /第 1 段/);
    assert.match(merged.reason, /第 2 段：Minor leak/);
    assert.match(merged.reason, /第 3 段：SQL injection/);
    assert.match(merged.suggestion, /第 3 段：Use params/);

    const allNone = mergePartResults([
      { hunk: 2, risk: "none", reason: "Checked A", suggestion: "None needed" },
      { hunk: 2, risk: "none", reason: "Checked B", suggestion: "None needed" },
    ]);
    assert.equal(allNone.risk, "none");
    assert.match(allNone.reason, /第 1 段：Checked A/);
    assert.match(allNone.reason, /第 2 段：Checked B/);
  });
});

describe("MR hunk context extraction", () => {
  it("extracts +-30 lines and enclosing declaration from local git repo with 1900/4000 caps", async () => {
    const repo = makeTempDir("baton-mr-ctx-repo-");
    runGit(repo, ["init"]);

    const baseLines: string[] = [
      "export async function processOrders(items: string[]) {",
      ...Array.from({ length: 49 }, (_, i) => `  const step_${i} = ${i};`),
      "  const target = 'old';",
      ...Array.from({ length: 40 }, (_, i) => `  const after_${i} = ${i};`),
      "}",
    ];
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "src", "orders.ts"), `${baseLines.join("\n")}\n`, "utf8");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "base"]);
    const baseSha = runGit(repo, ["rev-parse", "HEAD"]);

    const headLines = [...baseLines];
    headLines[50] = "  const target = 'new';";
    fs.writeFileSync(path.join(repo, "src", "orders.ts"), `${headLines.join("\n")}\n`, "utf8");
    runGit(repo, ["add", "."]);
    runGit(repo, ["commit", "-m", "head"]);
    const headSha = runGit(repo, ["rev-parse", "HEAD"]);

    const patch = runGit(repo, ["diff", baseSha, headSha, "--", "src/orders.ts"]);
    const file: MrFileDiff = {
      path: "src/orders.ts",
      oldPath: "src/orders.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch,
    };

    const ctx = await extractHunkContexts({
      file,
      baseSha,
      headSha,
      repoDir: repo,
    });

    assert.equal(ctx.mode, "source-context");
    assert.equal(ctx.complete, true);
    assert.ok(ctx.perHunk[1]);
    assert.match(ctx.perHunk[1], /旧版原文/);
    assert.match(ctx.perHunk[1], /新版原文/);
    assert.match(ctx.perHunk[1], /1: export async function processOrders/);
    assert.ok(ctx.perHunk[1].length <= 4000);
  });

  it("falls back to fetchRemoteBlob, skips LFS files, and rejects binary/oversized blobs", async () => {
    const file: MrFileDiff = {
      path: "app.py",
      oldPath: "app.py",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -2,1 +2,1 @@\n-x = 1\n+x = 2",
    };

    const remoteCtx = await extractHunkContexts({
      file,
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async (sha) =>
        sha === "aaa1111"
          ? "def run():\n    x = 1\n    return x\n"
          : "def run():\n    x = 2\n    return x\n",
    });
    assert.equal(remoteCtx.mode, "source-context");
    assert.equal(remoteCtx.complete, true);
    assert.match(remoteCtx.perHunk[1], /1: def run\(\):/);

    const binaryCtx = await extractHunkContexts({
      file,
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async () => Buffer.from([0x61, 0x00, 0x62]),
    });
    assert.equal(binaryCtx.mode, "diff-only");
    assert.equal(binaryCtx.complete, false);
    assert.deepEqual(binaryCtx.perHunk, {});

    const oversizedCtx = await extractHunkContexts({
      file,
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async () => Buffer.alloc(4 * 1024 * 1024 + 1, 0x61),
    });
    assert.equal(oversizedCtx.mode, "diff-only");
    assert.equal(oversizedCtx.complete, false);

    const lfsCtx = await extractHunkContexts({
      file: { ...file, isLfsPointer: true },
      baseSha: "aaa1111",
      headSha: "bbb2222",
      fetchRemoteBlob: async () => {
        throw new Error("Should not fetch blobs for LFS");
      },
    });
    assert.deepEqual(
      { mode: lfsCtx.mode, complete: lfsCtx.complete, perHunk: lfsCtx.perHunk },
      { mode: "diff-only", complete: true, perHunk: {} },
    );
  });
});
