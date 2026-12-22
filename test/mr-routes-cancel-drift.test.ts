import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import { run } from "../src/cli.js";
import { parseMrArgs, runMr } from "../src/commands/mr.js";
import {
  parseUiArgs,
  runUi,
  startUiServer,
  type PickDirectoryRequest,
} from "../src/commands/ui.js";
import { DEFAULT_MR_SHORTCUTS, loadConfig, saveConfig } from "../src/lib/config.js";
import { getCachedMrSnapshot, loadMrSnapshot } from "../src/lib/mr/export.js";
import { inspectLocalRepoAlignment } from "../src/lib/mr/git-diff.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { SWIFT_APP_SOURCE } from "../src/lib/macos-app.js";
import { mrReviewsDir, mrSecretsPath } from "../src/lib/paths.js";
import { renderUiPage } from "../src/ui/page.js";
import {
  isolatedEnv,
  openServers,
  parseNdjson,
  registerMrRoutesTestCleanup,
  tempDirs,
} from "./helpers/batch-a-mr-routes.js";

registerMrRoutesTestCleanup();

describe("MR HTTP API routes (/api/mr/*) cancel, checkpoint, and config drift", () => {
  it("cancels in-flight MR review via POST /api/mr/review/cancel, persists checkpoint, returns reviewProgress on /api/mr/load, and resumes remaining files", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha1 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const headSha2 = "cccccccccccccccccccccccccccccccccccccccc";
    let activeHeadSha = headSha1;
    const mrUrl = "https://github.com/octocat/hello/pull/101";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/101")) {
        return new Response(
          JSON.stringify({
            number: 101,
            title: "feat: cancel and resume",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: activeHeadSha, ref: "feat/cancel" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/101/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/a.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const a2 = 2;",
            },
            {
              filename: "src/b.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const b = 1;\n+export const b2 = 2;",
            },
            {
              filename: "src/c.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const c2 = 2;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    let mode: "partial_hang" | "complete" = "partial_hang";
    const reviewedPromptPaths: string[][] = [];
    const fakeReviewFetch = async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ content?: string }>;
      };
      const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
        files: Array<{ path: string }>;
      };
      reviewedPromptPaths.push(promptObj.files.map((f) => f.path));

      if (mode === "partial_hang") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const enc = new TextEncoder();
            const lines =
              [
                JSON.stringify({
                  type: "finding",
                  path: "src/a.ts",
                  hunk: 1,
                  risk: "medium",
                  reason: "src/a.ts existing finding",
                  suggestion: "keep me on resume",
                }),
                JSON.stringify({
                  type: "file_reviewed",
                  path: "src/a.ts",
                  risk: "medium",
                  summary: "a done",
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
      }

      const ndjson =
        promptObj.files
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
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch,
    });
    openServers.push(ui);

    await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        mr: {
          enabled: true,
          mode: "cross_review",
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
        engineApiKeys: { ds: "sk-test-1234567890" },
      }),
    });

    // Load MR initially (no progress yet)
    const loadInitial = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadInitial.status, 200);
    const loadInitialJson = (await loadInitial.json()) as { reviewProgress?: unknown };
    assert.equal(loadInitialJson.reviewProgress ?? null, null);

    // (a) Start whole-MR review and cancel once src/a.ts finishes
    const reviewRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        url: mrUrl,
        scope: "mr",
        reviewId: "rev-route-1",
      }),
    });
    assert.equal(reviewRes.status, 200);
    const reader = reviewRes.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const firstRunEvents: Array<Record<string, unknown>> = [];
    let cancelSent = false;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const ev = JSON.parse(trimmed) as Record<string, unknown>;
        firstRunEvents.push(ev);
        if (ev.type === "engine_file_done" && ev.path === "src/a.ts" && !cancelSent) {
          cancelSent = true;
          const cancelRes = await fetch(`${ui.origin}/api/mr/review/cancel`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
            body: JSON.stringify({ reviewId: "rev-route-1" }),
          });
          assert.equal(cancelRes.status, 200);
          assert.deepEqual(await cancelRes.json(), { ok: true, cancelled: true });
        }
      }
    }
    if (buffer.trim()) {
      firstRunEvents.push(JSON.parse(buffer.trim()) as Record<string, unknown>);
    }

    assert.equal(cancelSent, true);
    const cancelledEvent = firstRunEvents.find((e) => e.type === "cancelled") as
      | {
          type: string;
          reviewedCount: number;
          totalFiles: number;
          remainingCount: number;
          progress?: { status: string; reviewedPaths: string[]; remainingCount: number };
        }
      | undefined;
    assert.ok(cancelledEvent, "expected cancelled NDJSON event before stream close");
    assert.equal(cancelledEvent.reviewedCount, 1);
    assert.equal(cancelledEvent.totalFiles, 3);
    assert.equal(cancelledEvent.remainingCount, 2);
    assert.equal(cancelledEvent.progress?.status, "cancelled");
    assert.deepEqual(cancelledEvent.progress?.reviewedPaths, ["src/a.ts"]);
    assert.equal(
      firstRunEvents.some((e) => e.type === "error"),
      false,
      "cancelled review must not emit error event",
    );

    // Cancelling non-existent review returns { ok: true, cancelled: false }
    const noopCancelRes = await fetch(`${ui.origin}/api/mr/review/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ reviewId: "rev-route-1" }),
    });
    assert.equal(noopCancelRes.status, 200);
    assert.deepEqual(await noopCancelRes.json(), { ok: true, cancelled: false });

    const staleRetry = await fetch(`${ui.origin}/api/mr/review/retry`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ reviewId: "rev-route-1", engineId: "provider:ds" }),
    });
    assert.equal(staleRetry.status, 409);

    // (c) /api/mr/load (both JSON and NDJSON) returns reviewProgress for same headSha
    const loadCheckpointRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadCheckpointRes.status, 200);
    const loadCheckpoint = (await loadCheckpointRes.json()) as {
      reviewProgress?: {
        status: string;
        headSha: string;
        totalFiles: number;
        reviewedPaths: string[];
        remainingCount: number;
      } | null;
    };
    assert.equal(loadCheckpoint.reviewProgress?.status, "cancelled");
    assert.equal(loadCheckpoint.reviewProgress?.headSha, headSha1);
    assert.equal(loadCheckpoint.reviewProgress?.totalFiles, 3);
    assert.deepEqual(loadCheckpoint.reviewProgress?.reviewedPaths, ["src/a.ts"]);
    assert.equal(loadCheckpoint.reviewProgress?.remainingCount, 2);

    const loadNdjsonRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadNdjsonRes.status, 200);
    const loadNdjsonEvents = parseNdjson(await loadNdjsonRes.text());
    const loadDoneEv = loadNdjsonEvents.find((e) => e.type === "done") as
      | { data?: { reviewProgress?: { status: string; remainingCount: number } } }
      | undefined;
    assert.equal(loadDoneEv?.data?.reviewProgress?.status, "cancelled");
    assert.equal(loadDoneEv?.data?.reviewProgress?.remainingCount, 2);

    // (b) Resume review with resume: true skips src/a.ts and preserves earlier findings
    mode = "complete";
    const resumeRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        url: mrUrl,
        scope: "mr",
        resume: true,
        reviewId: "rev-route-2",
      }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeEvents = parseNdjson(await resumeRes.text());
    assert.ok(resumeEvents.some((e) => e.type === "done"));
    assert.deepEqual([...reviewedPromptPaths[1]].sort(), ["src/b.ts", "src/c.ts"]);

    // Preserved src/a.ts finding + completed progress on /api/mr/load
    const loadAfterResumeRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    const loadAfterResume = (await loadAfterResumeRes.json()) as {
      state: {
        engineReviews: Array<{ path: string; result: { items: Array<{ reason: string }> } }>;
      };
      reviewProgress?: { status: string; remainingCount: number; reviewedPaths: string[] } | null;
    };
    assert.equal(loadAfterResume.reviewProgress?.status, "completed");
    assert.equal(loadAfterResume.reviewProgress?.remainingCount, 0);
    assert.deepEqual([...(loadAfterResume.reviewProgress?.reviewedPaths ?? [])].sort(), [
      "src/a.ts",
      "src/b.ts",
      "src/c.ts",
    ]);
    const aReview = loadAfterResume.state.engineReviews.find((r) => r.path === "src/a.ts");
    assert.equal(aReview?.result.items[0]?.reason, "src/a.ts existing finding");

    // (c) When headSha changes on refresh, /api/mr/load returns reviewProgress: null
    activeHeadSha = headSha2;
    const loadNewShaRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, refresh: true }),
    });
    assert.equal(loadNewShaRes.status, 200);
    const loadNewSha = (await loadNewShaRes.json()) as { reviewProgress?: unknown };
    assert.equal(loadNewSha.reviewProgress ?? null, null);
  });

  it("returns currentReviewConfigSnapshot, reviewDrift on /api/mr/load, preserves sourceEngineId, and runs incremental update & full comment cleanup over HTTP", async () => {
    const { cwd, env } = isolatedEnv();
    const mrUrl = "https://github.com/octocat/hello/pull/808";
    const baseSha = "8".repeat(40);
    const headSha = "9".repeat(40);

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/pulls/808")) {
        return new Response(
          JSON.stringify({
            title: "Incremental Route PR",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/inc" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/pulls/808/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/one.ts",
              status: "modified",
              additions: 1,
              deletions: 1,
              patch: "@@ -1,1 +1,1 @@\n-export const one = 1;\n+export const one = 2;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const reviewRequests: string[] = [];
    const fakeReviewFetch = async (url: string, init?: RequestInit) => {
      reviewRequests.push(url);
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        messages?: Array<{ content?: string }>;
      };
      const promptObj = JSON.parse(body.messages?.[1]?.content ?? "{}") as {
        files: Array<{ path: string }>;
      };
      const ndjson = promptObj.files
        .flatMap((f) => [
          JSON.stringify({
            type: "finding",
            path: f.path,
            hunk: 1,
            side: "new",
            newLine: 1,
            risk: "medium",
            reason: "route issue",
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

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch,
    });
    openServers.push(ui);

    // 1. Configure ds engine and check GET /api/mr/config returns currentReviewConfigSnapshot
    const putCfg1 = await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: false,
          funnel: { l0_enabled: false, l1_enabled: false, filter_categories: [] },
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
        engineApiKeys: { ds: "sk-route-ds-123456" },
      }),
    });
    assert.equal(putCfg1.status, 200);
    const getCfg = (await (
      await fetch(`${ui.origin}/api/mr/config`, { headers: { "X-Baton-Token": ui.token } })
    ).json()) as {
      currentReviewConfigSnapshot?: { engines: Array<{ id: string; model: string | null }> };
    };
    assert.deepEqual(getCfg.currentReviewConfigSnapshot?.engines, [
      { id: "ds", model: "deepseek-chat" },
    ]);

    // 2. Load MR before first review -> lastReviewConfigSnapshot: null, reviewDrift: null
    const load1 = (await (
      await fetch(`${ui.origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
        body: JSON.stringify({ url: mrUrl }),
      })
    ).json()) as {
      lastReviewConfigSnapshot?: unknown;
      currentReviewConfigSnapshot?: { engines: Array<{ id: string }> };
      reviewDrift?: unknown;
    };
    assert.equal(load1.lastReviewConfigSnapshot ?? null, null);
    assert.equal(load1.reviewDrift ?? null, null);
    assert.equal(load1.currentReviewConfigSnapshot?.engines[0]?.id, "ds");

    // Mark file read to verify incremental update preserves readFiles
    await fetch(`${ui.origin}/api/mr/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/one.ts",
        fingerprint: "fp-placeholder",
        read: true,
      }),
    });

    // 3. Initial whole-MR review saves snapshot
    const rev1Res = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr" }),
    });
    assert.equal(rev1Res.status, 200);
    const rev1Events = parseNdjson(await rev1Res.text());
    assert.ok(rev1Events.some((e) => e.type === "done" && Boolean(e.reviewConfigSnapshot)));

    // 4. Adopt comment with sourceEngineId
    const commentRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/one.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 1,
        body: "route issue",
        sourceEngine: "DeepSeek",
        sourceEngineId: "ds",
        risk: "medium",
      }),
    });
    assert.equal(commentRes.status, 200);
    const commentJson = (await commentRes.json()) as {
      comment: { sourceEngineId?: string };
    };
    assert.equal(commentJson.comment.sourceEngineId, "ds");

    // 5. Change MR config (remove ds, add custom openai engine) -> /api/mr/load reports reviewDrift
    await fetch(`${ui.origin}/api/mr/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        mr: {
          engines: [
            {
              id: "oai",
              name: "OpenAI",
              kind: "api-key",
              preset: "openai",
              model: "gpt-4.1-mini",
              enabled: true,
            },
          ],
        },
        engineApiKeys: { oai: "sk-route-oai-123456" },
      }),
    });

    const load2 = (await (
      await fetch(`${ui.origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
        body: JSON.stringify({ url: mrUrl }),
      })
    ).json()) as {
      lastReviewConfigSnapshot?: { engines: Array<{ id: string }> } | null;
      reviewDrift?: {
        hasDrift: boolean;
        changes: string[];
        addedEngineIds: string[];
        removedEngineIds: string[];
      } | null;
    };
    assert.equal(load2.lastReviewConfigSnapshot?.engines[0]?.id, "ds");
    assert.equal(load2.reviewDrift?.hasDrift, true);
    assert.deepEqual(load2.reviewDrift?.addedEngineIds, ["oai"]);
    assert.deepEqual(load2.reviewDrift?.removedEngineIds, ["ds"]);

    // 6. Incremental update via POST /api/mr/review { incremental: true } prunes ds review & comment, keeps readFiles, clears drift
    const revIncRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr", incremental: true }),
    });
    assert.equal(revIncRes.status, 200);
    const revIncEvents = parseNdjson(await revIncRes.text());
    assert.ok(revIncEvents.some((e) => e.type === "reviews_pruned"));
    const incSynced = revIncEvents.find((e) => e.type === "comments_synced") as
      | { comments: unknown[]; prunedCommentIds: string[] }
      | undefined;
    assert.ok(incSynced);
    assert.equal(incSynced.comments.length, 0);
    assert.equal(incSynced.prunedCommentIds.length, 1);

    const load3 = (await (
      await fetch(`${ui.origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
        body: JSON.stringify({ url: mrUrl }),
      })
    ).json()) as {
      state: { readFiles: unknown[]; comments: unknown[] };
      reviewDrift?: { hasDrift: boolean } | null;
    };
    assert.equal(load3.reviewDrift?.hasDrift, false);
    assert.equal(load3.state.readFiles.length, 1);
    assert.equal(load3.state.comments.length, 0);

    // 7. Full force re-review via POST /api/mr/review { force: true } clears newly added comment
    await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/one.ts",
        side: "file",
        body: "Will be cleared by full force",
      }),
    });
    const revFullRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr", force: true }),
    });
    assert.equal(revFullRes.status, 200);
    const revFullEvents = parseNdjson(await revFullRes.text());
    const fullSynced = revFullEvents.find((e) => e.type === "comments_synced") as
      | { comments: unknown[]; prunedCommentIds: string[] }
      | undefined;
    assert.ok(fullSynced);
    assert.equal(fullSynced.comments.length, 0);
    assert.equal(fullSynced.prunedCommentIds.length, 1);
  });
});
