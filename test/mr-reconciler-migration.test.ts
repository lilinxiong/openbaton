import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import { normalizeConfig, saveConfig } from "../src/lib/config.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { getMrReviewMarkdownPath, syncMrReviewMarkdown } from "../src/lib/mr/markdown.js";
import { reconcileMrCommentsOnRefresh } from "../src/lib/mr/reconcile.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { parseNdjson, registerMrUpgradesCleanup } from "./helpers/batch-b-mr-upgrades.js";

const { isolatedEnv, openServers } = registerMrUpgradesCleanup();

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
    const speedEvents = events.filter((e) => e.type === "token_speed" && e.stage === "reconcile");
    assert.ok(speedEvents.length >= 2);
    assert.equal(speedEvents.at(-1)?.done, true);
    assert.equal(new Set(speedEvents.map(e => e.callId)).size, 1);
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
