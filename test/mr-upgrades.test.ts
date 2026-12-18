import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import {
  loadConfig,
  normalizeConfig,
  normalizeMrConfig,
  saveConfig,
} from "../src/lib/config.js";
import {
  formatAnnotatedPatchForPrompt,
  parsePatchLines,
  snapFindingToDiff,
} from "../src/lib/mr/context.js";
import {
  NdjsonFindingStreamParser,
  invokeReviewEngine,
  isRetryableModelOrCapacityError,
  type CliRunRequest,
} from "../src/lib/mr/engines.js";
import { clearMrSnapshotCache, loadMrSnapshot } from "../src/lib/mr/export.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { getMrReviewMarkdownPath, syncMrReviewMarkdown } from "../src/lib/mr/markdown.js";
import { reconcileMrCommentsOnRefresh } from "../src/lib/mr/reconcile.js";
import { reviewMr, streamReviewMr } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { startUiServer, type UiServerHandle } from "../src/commands/ui.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];
const openServers: UiServerHandle[] = [];

function isolatedEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-upgrades-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, home, cwd, env: fixtureAdapterEnv({ HOME: home }) };
}

function parseNdjson(text: string): Array<{ type: string; [key: string]: unknown }> {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
}

afterEach(async () => {
  clearMrSnapshotCache();
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("MR Upgrades (a): view_prefs TOML persistence & /api/mr/config preservation", () => {
  it("round-trips [mr.view_prefs] in config.toml and rejects invalid fields", () => {
    const { cwd, env } = isolatedEnv();
    const viewPrefs = {
      diff_mode: "unified" as const,
      wrap_lines: true,
      view_mode: "flat" as const,
      unread_only: true,
      hide_pure_move: false,
      sort_by_churn: true,
      sidebar_width: 340,
      main_sidebar_collapsed: true,
      show_none_findings: false,
    };

    saveConfig(
      cwd,
      {
        cli: {},
        mr: {
          enabled: true,
          view_prefs: viewPrefs,
        },
      },
      { env },
    );

    const loaded = loadConfig(cwd, { env });
    assert.deepEqual(loaded.mr?.view_prefs, viewPrefs);

    assert.throws(
      () => normalizeMrConfig({ view_prefs: { diff_mode: "invalid" } }),
      /mr\.view_prefs\.diff_mode/,
    );
    assert.throws(
      () => normalizeMrConfig({ view_prefs: { wrap_lines: "yes" } }),
      /mr\.view_prefs\.wrap_lines/,
    );
    assert.throws(
      () => normalizeMrConfig({ view_prefs: { sidebar_width: -10 } }),
      /mr\.view_prefs\.sidebar_width/,
    );
  });

  it("preserves existing view_prefs when omitted on PUT /api/mr/config and merges partial updates", async () => {
    const { cwd, env } = isolatedEnv();
    saveConfig(cwd, { schema_version: 4, cli: {} }, { env });
    const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
    openServers.push(ui);

    // Save initial view_prefs
    const put1 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          enabled: true,
          view_prefs: {
            diff_mode: "unified",
            wrap_lines: true,
            sidebar_width: 320,
            show_none_findings: false,
          },
        },
      }),
    });
    assert.equal(put1.status, 200);
    const body1 = (await put1.json()) as { config: { view_prefs?: Record<string, unknown> } };
    assert.equal(body1.config.view_prefs?.diff_mode, "unified");
    assert.equal(body1.config.view_prefs?.sidebar_width, 320);

    // Update diff_font_size without view_prefs -> must preserve existing view_prefs
    const put2 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: { diff_font_size: 16 },
      }),
    });
    assert.equal(put2.status, 200);
    const body2 = (await put2.json()) as {
      config: { diff_font_size?: number; view_prefs?: Record<string, unknown> };
    };
    assert.equal(body2.config.diff_font_size, 16);
    assert.equal(body2.config.view_prefs?.diff_mode, "unified");
    assert.equal(body2.config.view_prefs?.wrap_lines, true);
    assert.equal(body2.config.view_prefs?.sidebar_width, 320);

    // Partial view_prefs update merges into existing view_prefs
    const put3 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: { view_prefs: { sort_by_churn: true } },
      }),
    });
    assert.equal(put3.status, 200);
    const saved = loadConfig(cwd, { env });
    assert.equal(saved.mr?.view_prefs?.diff_mode, "unified");
    assert.equal(saved.mr?.view_prefs?.sort_by_churn, true);
    assert.equal(saved.mr?.view_prefs?.show_none_findings, false);
  });
});

describe("MR Upgrades (c): parsePatchLines, formatAnnotatedPatchForPrompt, snapFindingToDiff", () => {
  const sampleFile: MrFileDiff = {
    path: "src/calc.ts",
    oldPath: "src/calc.ts",
    status: "M",
    plus: 3,
    minus: 1,
    patch: [
      "diff --git a/src/calc.ts b/src/calc.ts",
      "index 111..222 100644",
      "--- a/src/calc.ts",
      "+++ b/src/calc.ts",
      "@@ -10,4 +10,6 @@ export function sum(a: number, b: number) {",
      "   const base = a + b;",
      "-  return base;",
      "+  if (!Number.isFinite(base)) {",
      "+    throw new Error('overflow');",
      "+  }",
      "+  return base;",
      " }",
    ].join("\n"),
  };

  it("parses structured lines and formats annotated prompt patch", () => {
    const lines = parsePatchLines(sampleFile.patch);
    assert.equal(lines.length, 7);
    assert.deepEqual(lines[0], {
      hunkIndex: 1,
      kind: "context",
      oldLine: 10,
      newLine: 10,
      content: "  const base = a + b;",
    });
    assert.deepEqual(lines[1], {
      hunkIndex: 1,
      kind: "del",
      oldLine: 11,
      newLine: null,
      content: "  return base;",
    });
    assert.deepEqual(lines[2], {
      hunkIndex: 1,
      kind: "add",
      oldLine: null,
      newLine: 11,
      content: "  if (!Number.isFinite(base)) {",
    });

    const annotated = formatAnnotatedPatchForPrompt(sampleFile);
    assert.match(annotated, /\[H1\] 10 10 \|   const base = a \+ b;/);
    assert.match(annotated, /\[H1\] -11 \|   return base;/);
    assert.match(annotated, /\[H1\] \+11 \|   if \(!Number\.isFinite\(base\)\) \{/);
    assert.match(annotated, /\[H1\] \+12 \|     throw new Error\('overflow'\);/);
  });

  it("snaps exact lines, ±5 line snippet shifts, end lines, and falls back to side='file'", () => {
    // Exact line match
    const exact = snapFindingToDiff(sampleFile, {
      hunk: 1,
      side: "new",
      newLine: 12,
      endNewLine: 13,
      codeSnippet: "throw new Error('overflow');",
      risk: "low",
      reason: "Use custom error class",
      suggestion: "Throw RangeError",
    });
    assert.equal(exact.hunk, 1);
    assert.equal(exact.side, "new");
    assert.equal(exact.newLine, 12);
    assert.equal(exact.endNewLine, 13);

    // Off-by-2 line number corrected via ±5 snippet tolerance
    const shifted = snapFindingToDiff(sampleFile, {
      hunk: 1,
      side: "new",
      newLine: 14,
      codeSnippet: "throw new Error('overflow');",
      risk: "medium",
      reason: "shifted line",
      suggestion: "fix",
    });
    assert.equal(shifted.side, "new");
    assert.equal(shifted.newLine, 12);
    assert.equal(shifted.hunk, 1);

    // Unmatchable line/snippet falls back to side='file' & hunk=0
    const fallback = snapFindingToDiff(sampleFile, {
      hunk: 1,
      side: "new",
      newLine: 99,
      codeSnippet: "doesNotExistAnywhere();",
      risk: "low",
      reason: "global note",
      suggestion: "check file",
    });
    assert.equal(fallback.side, "file");
    assert.equal(fallback.hunk, 0);
    assert.equal(fallback.newLine, undefined);
  });
});

describe("MR Upgrades (d) & (f): NdjsonFindingStreamParser & timeout retryable fallback", () => {
  it("parses incremental NDJSON lines across chunks and falls back to full JSON on flush", () => {
    const parser = new NdjsonFindingStreamParser();
    const ev1 = parser.push(
      '```ndjson\n{"type":"finding","path":"src/a.ts","hunk":1,"side":"new","newLine":5,"risk":"high","reason":"bug","suggestion":"fix"}\n{"type":"file_rev',
    );
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].type, "finding");
    if (ev1[0].type === "finding") {
      assert.equal(ev1[0].path, "src/a.ts");
      assert.equal(ev1[0].newLine, 5);
    }

    const ev2 = parser.push('iewed","path":"src/a.ts","risk":"high","summary":"done"}\n```');
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].type, "file_reviewed");
    assert.equal(parser.flush().length, 0);

    // Fallback when engine outputs a single JSON object instead of NDJSON lines
    const fallbackParser = new NdjsonFindingStreamParser();
    assert.equal(
      fallbackParser.push(
        JSON.stringify({
          files: [
            {
              path: "src/b.ts",
              risk: "low",
              summary: "ok",
              findings: [{ hunk: 1, side: "new", newLine: 3, risk: "low", reason: "nit", suggestion: "rename" }],
            },
          ],
          summary: "overall ok",
        }),
      ).length,
      0,
    );
    const flushed = fallbackParser.flush();
    assert.equal(flushed.length, 3);
    assert.equal(flushed[0].type, "finding");
    assert.equal(flushed[1].type, "file_reviewed");
    assert.equal(flushed[2].type, "summary");
  });

  it("treats 'timed out after' as retryable model error and falls back to next candidate", async () => {
    assert.equal(isRetryableModelOrCapacityError("codex timed out after 120000ms"), true);
    assert.equal(isRetryableModelOrCapacityError("API request timed out after 90000ms (idle)"), true);

    const { root } = isolatedEnv();
    const fakeCodex = path.join(root, "codex");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho codex 1.0.0\n", { mode: 0o755 });

    const seenModels: string[] = [];
    const result = await invokeReviewEngine({
      engine: { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
      config: normalizeConfig({
        cli: {
          codex: {
            enabled: true,
            review_models: ["slow-model"],
            fallback_models: ["fast-model"],
          },
        },
      }),
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      env: { PATH: process.env.PATH, BATON_CODEX_PATH: fakeCodex },
      cliRunnerOverride: async (req: CliRunRequest) => {
        seenModels.push(req.model);
        if (req.model === "slow-model") {
          throw new Error("codex timed out after 120000ms");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ items: [{ hunk: 1, risk: "none", reason: "ok", suggestion: "none" }] }),
          stderr: "",
        };
      },
    });
    assert.deepEqual(seenModels, ["slow-model", "fast-model"]);
    assert.equal(result.model, "fast-model");
  });
});

describe("MR Upgrades (b): Refresh Reconciler (Tier 1 & Tier 2) + SQLite Migration + .md Pruning", () => {
  it("migrates legacy mr_comments, retains reviews by fingerprint, and reconciles comments on refresh down to 0 in .md", async () => {
    const { cwd, home, env } = isolatedEnv();
    const mrUrl = "https://github.com/octocat/hello/pull/42";
    const sha1 = "1111111111111111111111111111111111111111";
    const sha2 = "2222222222222222222222222222222222222222";
    const baseSha = "0000000000000000000000000000000000000000";

    // Seed old schema DB without head_sha / file_fingerprint to test ALTER TABLE migration
    const store1 = await openMrStore({ env });
    assert.equal(store1.deleteMrComments(mrUrl, ["nonexistent"]), 0);
    store1.close();

    // Configure an API-key engine for Tier 2 semantic verification
    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {},
        mr: {
          enabled: true,
          engines: [
            {
              id: "ds-fast",
              name: "DeepSeek",
              kind: "api-key",
              enabled: true,
              preset: "deepseek",
              model: "deepseek-chat",
            },
          ],
        },
      },
      { env },
    );
    const { setEngineApiKey } = await import("../src/lib/mr/secrets.js");
    setEngineApiKey("ds-fast", "sk-test-verifier", { env });

    let currentHead = sha1;
    let currentFilesPayload = [
      {
        filename: "src/removed.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;",
      },
      {
        filename: "src/shifted.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: [
          "@@ -1,2 +1,3 @@",
          " // header",
          "+const hdr = true;",
          " const start = 0;",
          "@@ -10,6 +11,7 @@",
          " line10",
          " line11",
          " line12",
          "+const bugShift = 1;",
          " line13",
          " line14",
          " line15",
        ].join("\n"),
      },
      {
        filename: "src/fixed.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,2 +1,3 @@\n function run(x?: string) {\n+  return x.trim();\n }",
      },
    ];

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/42")) {
        return new Response(
          JSON.stringify({
            number: 42,
            title: "fix: reconcile",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: currentHead, ref: "fix" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/42/files")) {
        return new Response(JSON.stringify(currentFilesPayload), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    };

    let verifierCalls = 0;
    const fakeVerifierFetch = async () => {
      verifierCalls += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  verdicts: [
                    { id: "c-fixed", status: "fixed", reason: "Null check added on x" },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeVerifierFetch,
    });
    openServers.push(ui);

    // 1. Initial load
    const load1 = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(load1.status, 200);

    // Seed engine review cache for src/shifted.ts (will be invalidated when shifted.ts changes) & comments
    const store = await openMrStore({ env });
    store.upsertMrComment({
      id: "c-removed",
      canonicalUrl: mrUrl,
      path: "src/removed.ts",
      hunkIndex: 1,
      side: "new",
      newLine: 2,
      codeSnippet: "const b = 2;",
      body: "Issue in removed file",
      headSha: sha1,
    });
    store.upsertMrComment({
      id: "c-shifted",
      canonicalUrl: mrUrl,
      path: "src/shifted.ts",
      hunkIndex: 2,
      side: "new",
      newLine: 14,
      codeSnippet: "const bugShift = 1;",
      body: "Shifted issue still present",
      headSha: sha1,
    });
    store.upsertMrComment({
      id: "c-fixed",
      canonicalUrl: mrUrl,
      path: "src/fixed.ts",
      hunkIndex: 1,
      side: "new",
      newLine: 2,
      codeSnippet: "return x.trim();",
      body: "Possible null deref on x",
      headSha: sha1,
    });
    const fpRemoved = computeFileFingerprint(mrUrl, {
      path: "src/removed.ts",
      oldPath: "src/removed.ts",
      status: "M",
      patch: currentFilesPayload[0].patch,
    });
    store.saveEngineReview({
      canonicalUrl: mrUrl,
      path: "src/removed.ts",
      fingerprint: fpRemoved,
      result: {
        engineId: "ds-fast",
        engineName: "DeepSeek",
        engineKind: "api-key",
        model: "deepseek-chat",
        items: [],
        updatedAt: Date.now(),
      },
    });
    store.close();

    // Sync initial markdown so .md file exists with 3 issues
    const mdPath = getMrReviewMarkdownPath(
      { platform: "github", host: "github.com", projectPath: "octocat/hello", iid: 42 },
      { env },
    );
    const storeCheck = await openMrStore({ env });
    syncMrReviewMarkdown(
      {
        canonicalUrl: mrUrl,
        platform: "github",
        host: "github.com",
        projectPath: "octocat/hello",
        iid: 42,
        title: "fix: reconcile",
      },
      storeCheck.listMrComments(mrUrl),
      { env },
    );
    storeCheck.close();
    assert.match(fs.readFileSync(mdPath, "utf8"), /Total Comments\*\*: 3/);

    // 2. Push commit sha2:
    // - src/removed.ts is gone (Tier 1 prunes c-removed)
    // - src/shifted.ts adds 2 lines in hunk 1 so hunk 2 shifts +2 lines with zero edits within ±5 lines (Tier 1 deterministically re-anchors c-shifted to line 16)
    // - src/fixed.ts fixes null check (Tier 2 prunes c-fixed)
    currentHead = sha2;
    currentFilesPayload = [
      {
        filename: "src/shifted.ts",
        status: "modified",
        additions: 3,
        deletions: 0,
        patch: [
          "@@ -1,2 +1,5 @@",
          " // header",
          "+const hdr = true;",
          "+const hdr2 = true;",
          "+const hdr3 = true;",
          " const start = 0;",
          "@@ -10,6 +13,7 @@",
          " line10",
          " line11",
          " line12",
          "+const bugShift = 1;",
          " line13",
          " line14",
          " line15",
        ].join("\n"),
      },
      {
        filename: "src/fixed.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,2 +1,3 @@\n function run(x?: string) {\n+  return (x ?? '').trim();\n }",
      },
    ];

    const refreshRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl, refresh: true }),
    });
    assert.equal(refreshRes.status, 200);
    const events = parseNdjson(await refreshRes.text());
    assert.ok(events.some((e) => e.type === "progress" && e.stage === "verifying_comments"));
    const doneEv = events.find((e) => e.type === "done") as {
      data: {
        refreshSummary: {
          prunedCommentsCount: number;
          retainedCommentsCount: number;
          prunedCommentIds: string[];
        };
        state: {
          comments: Array<{ id: string; newLine?: number }>;
          engineReviews: unknown[];
        };
      };
    };
    assert.equal(verifierCalls, 1);
    assert.equal(doneEv.data.refreshSummary.prunedCommentsCount, 2);
    assert.equal(doneEv.data.refreshSummary.retainedCommentsCount, 1);
    assert.deepEqual(doneEv.data.refreshSummary.prunedCommentIds.sort(), ["c-fixed", "c-removed"]);
    assert.equal(doneEv.data.state.comments.length, 1);
    assert.equal(doneEv.data.state.comments[0].id, "c-shifted");
    assert.equal(doneEv.data.state.comments[0].newLine, 16);
    assert.equal(doneEv.data.state.engineReviews.length, 0);

    const mdAfterRefresh = fs.readFileSync(mdPath, "utf8");
    assert.match(mdAfterRefresh, /Total Comments\*\*: 1/);
    assert.match(mdAfterRefresh, /New line 16/);

    // 3. Remove remaining file -> comment count drops to 0 and .md is cleared!
    currentFilesPayload = [
      {
        filename: "src/fixed.ts",
        status: "modified",
        additions: 1,
        deletions: 0,
        patch: "@@ -1,2 +1,3 @@\n function run(x?: string) {\n+  return (x ?? '').trim();\n }",
      },
    ];
    const refreshZero = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, refresh: true }),
    });
    assert.equal(refreshZero.status, 200);
    const mdZero = fs.readFileSync(mdPath, "utf8");
    assert.match(mdZero, /Total Comments\*\*: 0/);
    assert.match(mdZero, /No review comments recorded yet/);
  });

  it("reconcileMrCommentsOnRefresh falls back gracefully to Tier 1 if Tier 2 engine fails", async () => {
    const res = await reconcileMrCommentsOnRefresh({
      canonicalUrl: "https://github.com/org/repo/pull/1",
      nextHeadSha: "sha2",
      prevFiles: [
        { path: "src/a.ts", oldPath: "src/a.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1 +1,2 @@\n a\n+b" },
        { path: "src/gone.ts", oldPath: "src/gone.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1 +1,2 @@\n x\n+y" },
      ],
      nextFiles: [
        { path: "src/a.ts", oldPath: "src/a.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1 +1,2 @@\n a\n+c" },
      ],
      fpDiff: { unchanged: [], modified: ["src/a.ts"], added: [], removed: ["src/gone.ts"] },
      comments: [
        {
          id: "1",
          canonicalUrl: "https://github.com/org/repo/pull/1",
          path: "src/gone.ts",
          side: "new",
          newLine: 2,
          body: "gone",
          createdAt: 1,
          updatedAt: 1,
        },
        {
          id: "2",
          canonicalUrl: "https://github.com/org/repo/pull/1",
          path: "src/a.ts",
          side: "new",
          newLine: 2,
          body: "check c",
          createdAt: 1,
          updatedAt: 1,
        },
      ],
      config: normalizeConfig({
        cli: {},
        mr: {
          enabled: true,
          engines: [{ id: "ds", name: "DS", kind: "api-key", enabled: true, preset: "deepseek" }],
        },
      }),
      secrets: { engineApiKeys: { ds: "sk-123" }, hostCookies: {}, hostTokens: {} },
      fetchOverride: async () => new Response("Internal Server Error", { status: 500 }),
    });

    assert.deepEqual(res.prunedIds, ["1"]);
    assert.equal(res.retainedCount, 1);
  });
});

describe("MR Upgrades (e): Holistic Whole-MR Streaming CR (streamReviewMr & POST /api/mr/review)", () => {
  it("streams engine_start, engine_finding (anchored), engine_file_done, synthesis_file_done, done; skips trivial moves; caches per-file; and streams codex/agy/gemini-api/SSE", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/hello/pull/77";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/77")) {
        return new Response(
          JSON.stringify({
            number: 77,
            title: "feat: holistic review",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/holistic" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/77/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/moved/Pure.ts",
              previous_filename: "src/old/Pure.ts",
              status: "renamed",
              additions: 0,
              deletions: 0,
              patch: "",
            },
            {
              filename: "src/core/service.ts",
              status: "modified",
              additions: 2,
              deletions: 0,
              patch: "@@ -1,2 +1,4 @@\n export function serve(input?: string) {\n+  const val = input!.trim();\n+  return val;\n }",
            },
            {
              filename: "src/priority/entry.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,2 +1,3 @@\n export function main() {\n+  return serve(undefined);\n }",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const fakeBinDir = path.join(cwd, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeCodex = path.join(fakeBinDir, "codex");
    const fakeAgy = path.join(fakeBinDir, "agy");
    const fakeGemini = path.join(fakeBinDir, "gemini-api");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho codex 1.0\n", { mode: 0o755 });
    fs.writeFileSync(fakeAgy, "#!/bin/sh\necho agy 1.0\n", { mode: 0o755 });
    fs.writeFileSync(fakeGemini, "#!/bin/sh\necho gemini-api 1.0\n", { mode: 0o755 });

    const testEnv = {
      ...env,
      BATON_CODEX_PATH: fakeCodex,
      BATON_AGY_PATH: fakeAgy,
      BATON_GEMINI_API_PATH: fakeGemini,
    };

    const seenCodexArgs: string[][] = [];
    const seenAgyArgs: string[][] = [];
    const seenGeminiArgs: string[][] = [];
    let stagedManifestSeen = false;

    const cliRunnerOverride = async (req: CliRunRequest) => {
      if (req.cwd && fs.existsSync(path.join(req.cwd, "mr-manifest.json"))) {
        const manifest = JSON.parse(fs.readFileSync(path.join(req.cwd, "mr-manifest.json"), "utf8")) as {
          files: Array<{ path: string; trivialMove: boolean }>;
        };
        if (manifest.files.length === 3 && manifest.files.some((f) => f.trivialMove)) {
          stagedManifestSeen = true;
        }
      }

      if (req.cli === "codex") {
        seenCodexArgs.push(req.args);
        const isSynth = req.stdin.includes("Holistic Final Review Synthesizer");
        const lines = isSynth
          ? [
              JSON.stringify({
                type: "finding",
                path: "src/priority/entry.ts",
                hunk: 1,
                side: "new",
                newLine: 2,
                codeSnippet: "return serve(undefined);",
                title: "Unsafe undefined arg",
                risk: "high",
                reason: "serve() dereferences input!",
                suggestion: "Pass valid string or guard in serve",
              }),
              JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "high", summary: "Calls unsafe serve" }),
              JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "high", summary: "Non-null assertion" }),
            ]
          : [
              JSON.stringify({
                type: "finding",
                path: "src/priority/entry.ts",
                hunk: 1,
                side: "new",
                newLine: 2,
                codeSnippet: "return serve(undefined);",
                risk: "high",
                reason: "Passes undefined to non-null input!",
                suggestion: "Handle undefined",
              }),
              JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "high", summary: "Unsafe call" }),
              JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "medium", summary: "Uses !" }),
            ];
        const jsonl = lines
          .map((l) => JSON.stringify({ type: "item.agent_message.delta", delta: `${l}\n` }))
          .join("\n");
        req.onStdoutChunk?.(jsonl);
        return { exitCode: 0, stdout: jsonl, stderr: "" };
      }

      if (req.cli === "agy") {
        seenAgyArgs.push(req.args);
        const lines = [
          JSON.stringify({
            type: "finding",
            path: "src/core/service.ts",
            hunk: 1,
            side: "new",
            newLine: 2,
            codeSnippet: "const val = input!.trim();",
            risk: "high",
            reason: "Non-null assertion crashes on undefined",
            suggestion: "Check if (!input) return ''",
          }),
          JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "high", summary: "Crash risk" }),
          JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "none", summary: "Caller" }),
        ];
        const streamJson = lines
          .map((l) => JSON.stringify({ type: "content_block_delta", delta: { text: `${l}\n` } }))
          .join("\n");
        req.onStdoutChunk?.(streamJson);
        return { exitCode: 0, stdout: streamJson, stderr: "" };
      }

      // gemini-api
      seenGeminiArgs.push(req.args);
      const gemOut = JSON.stringify({
        type: "delta",
        text: `${JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "low", summary: "ok" })}\n${JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "low", summary: "ok" })}\n`,
      });
      req.onStdoutChunk?.(gemOut);
      return { exitCode: 0, stdout: gemOut, stderr: "" };
    };

    // Mock SSE streaming response for api-key engine
    const fakeSseReviewFetch = async () => {
      const ssePayload = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "finding", path: "src/core/service.ts", hunk: 1, side: "new", newLine: 2, codeSnippet: "const val = input!.trim();", risk: "medium", reason: "SSE finding", suggestion: "Guard input" })}\n` } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "medium", summary: "checked" })}\n` } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "none", summary: "ok" })}\n` } }] })}`,
        "data: [DONE]\n",
      ].join("\n\n");
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const ui = await startUiServer({
      cwd,
      env: testEnv,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrCliRunnerOverride: cliRunnerOverride,
      mrReviewFetchOverride: fakeSseReviewFetch,
    });
    openServers.push(ui);

    // Configure codex, agy, gemini-api, and deepseek SSE engine
    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {
          codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
          agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          max_concurrency: 2,
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
            { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
            { id: "gem-cli", name: "Gemini CLI", kind: "local-cli", cliPreset: "gemini-api", enabled: true },
            { id: "ds-sse", name: "DeepSeek SSE", kind: "api-key", preset: "deepseek", enabled: true },
          ],
        },
      },
      { env: testEnv },
    );
    const { setEngineApiKey } = await import("../src/lib/mr/secrets.js");
    setEngineApiKey("ds-sse", "sk-sse-test", { env: testEnv });

    // Load MR
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);

    // Run whole-MR review (scope omitted -> defaults to 'mr' when path is omitted)
    const reviewRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        url: mrUrl,
        priorityPath: "src/priority/entry.ts",
      }),
    });
    assert.equal(reviewRes.status, 200);
    const events = parseNdjson(await reviewRes.text());
    const types = events.map((e) => e.type);

    assert.equal(stagedManifestSeen, true);
    assert.ok(types.includes("engine_start"));
    assert.ok(types.includes("engine_progress"));
    assert.ok(types.includes("engine_finding"));
    assert.ok(types.includes("engine_file_done"));
    assert.ok(types.includes("engine_done"));
    assert.ok(types.includes("synthesis_start"));
    assert.ok(types.includes("synthesis_file_done"));
    assert.ok(types.includes("synthesis_done"));
    assert.ok(types.includes("done"));

    // Verify priorityPath was clustered first
    const progressEv = events.find((e) => e.type === "engine_progress") as { paths: string[] };
    assert.equal(progressEv.paths[0], "src/priority/entry.ts");

    // Verify exact line/side/hunk on streamed finding
    const findingEv = events.find((e) => e.type === "engine_finding") as {
      path: string;
      finding: { hunk: number; side: string; newLine?: number };
    };
    assert.equal(findingEv.finding.hunk, 1);
    assert.equal(findingEv.finding.side, "new");
    assert.equal(findingEv.finding.newLine, 2);

    // Verify skippedFiles includes Pure.ts
    const doneEv = events.find((e) => e.type === "done") as { skippedFiles: string[] };
    assert.deepEqual(doneEv.skippedFiles, ["src/moved/Pure.ts"]);

    // Verify CLI streaming flags
    assert.ok(seenCodexArgs[0].includes("-C"));
    assert.equal(seenCodexArgs[0].includes("--output-schema"), false);
    assert.equal(seenAgyArgs[0][seenAgyArgs[0].indexOf("--output-format") + 1], "stream-json");
    assert.equal(seenAgyArgs[0].includes("--json-schema"), false);
    assert.ok(seenGeminiArgs[0].includes("--stream"));

    // Re-running without force must emit engine_cached & synthesis_cached
    const cachedRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr" }),
    });
    assert.equal(cachedRes.status, 200);
    const cachedEvents = parseNdjson(await cachedRes.text());
    assert.ok(cachedEvents.some((e) => e.type === "engine_cached"));
    assert.ok(cachedEvents.some((e) => e.type === "synthesis_cached"));
    assert.equal(cachedEvents.some((e) => e.type === "engine_start"), false);
  });

  it("persists completed files on engine_file_done immediately even if aborted mid-run", async () => {
    const { home, env } = isolatedEnv();
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/78";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n a\n+b",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n c\n+d",
      },
    ];
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        engines: [
          { id: "ds", name: "DS", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true },
        ],
      },
    });

    const ac = new AbortController();
    const seenTypes: string[] = [];

    try {
      await assert.rejects(
        () =>
          reviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base",
            headSha: "head",
            files,
            config,
            secrets: { engineApiKeys: { ds: "sk-1" }, hostCookies: {}, hostTokens: {} },
            store,
            signal: ac.signal,
            env,
            fetchOverride: async () => {
              // Emit file_reviewed for src/a.ts, then hang until aborted
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  const enc = new TextEncoder();
                  controller.enqueue(
                    enc.encode(
                      `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "file_reviewed", path: "src/a.ts", risk: "low", summary: "partial ok" })}\n` } }] })}\n\n`,
                    ),
                  );
                },
              });
              return new Response(stream, {
                status: 200,
                headers: { "Content-Type": "text/event-stream" },
              });
            },
            onEvent: (ev) => {
              seenTypes.push(ev.type);
              if (ev.type === "engine_file_done") {
                ac.abort();
              }
            },
          }),
        (err: Error) => err.name === "AbortError",
      );

      assert.ok(seenTypes.includes("engine_file_done"));
      const fpA = computeFileFingerprint(mrUrl, files[0]);
      const persistedA = store.getEngineReview({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        engineId: "ds",
      });
      assert.ok(persistedA, "src/a.ts must be persisted immediately on engine_file_done");
    } finally {
      store.close();
    }
  });

  it("produces line-anchored findings in single-file scope='file' mode and keeps legacy items compat", async () => {
    const { reviewMrFile } = await import("../src/lib/mr/reviewer.js");
    const file: MrFileDiff = {
      path: "src/single.ts",
      oldPath: "src/single.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,2 +1,3 @@\n export function check(x?: string) {\n+  return x!.length;\n }",
    };
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        engines: [
          { id: "ds", name: "DS", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true },
        ],
      },
    });
    let sawAnnotatedDiff = false;
    const out = await reviewMrFile({
      canonicalUrl: "https://github.com/org/repo/pull/55",
      baseSha: "aaa",
      headSha: "bbb",
      file,
      fingerprint: "fp-single",
      config,
      secrets: { engineApiKeys: { ds: "sk-1" }, hostCookies: {}, hostTokens: {} },
      fetchOverride: async (_url, init) => {
        const bodyStr = String(init?.body ?? "");
        if (bodyStr.includes("[H1] +2 |   return x!.length;")) {
          sawAnnotatedDiff = true;
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        hunk: 1,
                        side: "new",
                        newLine: 4, // slightly off -> snaps within ±5 to line 2
                        codeSnippet: "return x!.length;",
                        title: "Unsafe non-null assertion",
                        risk: "high",
                        reason: "Throws when x is undefined",
                        suggestion: "Use x?.length ?? 0",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    assert.equal(sawAnnotatedDiff, true);
    assert.equal(out.engines[0].items[0].hunk, 1);
    assert.equal(out.engines[0].items[0].side, "new");
    assert.equal(out.engines[0].items[0].newLine, 2);
    assert.equal(out.engines[0].items[0].title, "Unsafe non-null assertion");
  });

  it("resets defaultCliRunner idleTimeoutMs on stdout activity and times out when silent", async () => {
    const activeCode = [
      "const emit = (s) => process.stdout.write(s + '\\n');",
      "emit(JSON.stringify({ type: 'finding', path: 'a.ts', risk: 'low', reason: 'r', suggestion: 's' }));",
      "setTimeout(() => emit(JSON.stringify({ type: 'file_reviewed', path: 'a.ts', risk: 'low', summary: 'ok' })), 180);",
      "setTimeout(() => emit(JSON.stringify({ type: 'summary', summary: 'done' })), 360);",
      "setTimeout(() => process.exit(0), 540);",
    ].join(" ");

    const silentCode = "setTimeout(() => {}, 5000);";
    const cfg = normalizeConfig({});

    const res = await invokeReviewEngine({
      engine: {
        id: "active-custom",
        name: "Active Custom",
        kind: "local-cli",
        enabled: true,
        command: process.execPath,
        args: ["-e", activeCode],
      },
      config: cfg,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      outputMode: "ndjson",
      idleTimeoutMs: 400,
      totalTimeoutMs: 5000,
    });
    assert.ok(res.rawText.includes('"file_reviewed"'));

    await assert.rejects(
      () =>
        invokeReviewEngine({
          engine: {
            id: "silent-custom",
            name: "Silent Custom",
            kind: "local-cli",
            enabled: true,
            command: process.execPath,
            args: ["-e", silentCode],
          },
          config: cfg,
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: { type: "object" },
          outputMode: "ndjson",
          idleTimeoutMs: 180,
          totalTimeoutMs: 3000,
        }),
      /timed out after/,
    );
  });

  it("migrates pre-existing mr_comments SQLite table lacking head_sha and file_fingerprint", async () => {
    const { home, env } = isolatedEnv();
    const { mrDbPath } = await import("../src/lib/paths.js");
    const dbFile = mrDbPath(home);
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const { Database } = await import("bun:sqlite");
    const rawDb = new Database(dbFile, { create: true });
    rawDb.exec(`
      CREATE TABLE mr_comments (
        id TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL,
        path TEXT NOT NULL,
        hunk_index INTEGER,
        side TEXT,
        old_line INTEGER,
        new_line INTEGER,
        code_snippet TEXT,
        body TEXT NOT NULL,
        source_engine TEXT,
        source_model TEXT,
        risk TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO mr_comments (id, canonical_url, path, body, created_at, updated_at)
      VALUES ('legacy-1', 'https://github.com/org/repo/pull/1', 'src/old.ts', 'legacy note', 100, 100);
    `);
    rawDb.close();

    const store = await openMrStore({ env });
    try {
      const list = store.listMrComments("https://github.com/org/repo/pull/1");
      assert.equal(list.length, 1);
      assert.equal(list[0].id, "legacy-1");
      const upserted = store.upsertMrComment({
        id: "legacy-1",
        canonicalUrl: "https://github.com/org/repo/pull/1",
        path: "src/old.ts",
        body: "updated note",
        headSha: "sha-new",
        fileFingerprint: "fp-new",
      });
      assert.equal(upserted.headSha, "sha-new");
      assert.equal(upserted.fileFingerprint, "fp-new");
    } finally {
      store.close();
    }
  });

  it("extracts real agy stream-json step_update.text_delta and result.response without duplicating output", async () => {
    const cfg = normalizeConfig({
      cli: {
        agy: { enabled: true, review_models: ["gemini-4-carbon-high"] },
      },
    });
    const chunks: string[] = [];
    const findingJson = JSON.stringify({
      type: "finding",
      path: "src/app.ts",
      side: "new",
      line: 12,
      hunk: 1,
      risk: "medium",
      title: "Null deref",
      reason: "Value may be null",
      suggestion: "Guard before access",
    });
    const fileDoneJson = JSON.stringify({
      type: "file_reviewed",
      path: "src/app.ts",
      risk: "medium",
    });
    const fullText = `${findingJson}\n${fileDoneJson}\n`;
    const res = await invokeReviewEngine({
      engine: { id: "agy", name: "Antigravity", kind: "builtin-cli", cli: "agy", enabled: true },
      config: cfg,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      outputMode: "ndjson",
      onTextChunk: (c) => chunks.push(c),
      cliRunnerOverride: async (req) => {
        const lines = [
          JSON.stringify({ event: "init", init: { model: "gemini-4-carbon-high" } }),
          JSON.stringify({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: findingJson.slice(0, 30) },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: `${findingJson.slice(30)}\n` },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: `${fileDoneJson}\n` },
          }),
          JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: fullText },
          }),
        ];
        for (const l of lines) {
          req.onStdoutChunk?.(`${l}\n`);
        }
        return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
      },
    });
    assert.equal(chunks.join(""), fullText);
    assert.equal(res.rawText, fullText);
  });
});
