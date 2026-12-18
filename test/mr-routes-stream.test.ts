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

describe("MR HTTP API routes (/api/mr/*) comments & NDJSON streaming", () => {
  it("supports MR comments CRUD routes and auto-syncs ~/.baton/mr-reviews/*.md", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/hello/pull/15";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/15")) {
        return new Response(
          JSON.stringify({
            number: 15,
            title: "feat: comments & markdown",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/comments" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/15/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/app.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const x = 1;\n+export const y = 2;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
    });
    openServers.push(ui);

    // Load MR first to populate history & get markdownPath
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loadJson = (await loadRes.json()) as { markdownPath: string };
    assert.equal(
      loadJson.markdownPath,
      path.join(mrReviewsDir({ env }), "github.com-octocat-hello-pr-15.md"),
    );

    // Force export with 0 comments
    const exportEmptyRes = await fetch(`${ui.origin}/api/mr/comments/export`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ canonicalUrl: mrUrl }),
    });
    assert.equal(exportEmptyRes.status, 200);
    const exportEmptyJson = (await exportEmptyRes.json()) as {
      ok: boolean;
      markdownPath: string;
      commentCount: number;
    };
    assert.equal(exportEmptyJson.ok, true);
    assert.equal(exportEmptyJson.commentCount, 0);
    assert.equal(fs.existsSync(exportEmptyJson.markdownPath), true);

    // Add inline line comment
    const createRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/app.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        codeSnippet: "export const y = 2;",
        body: "Rename y to something descriptive",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "medium",
      }),
    });
    assert.equal(createRes.status, 200);
    const createJson = (await createRes.json()) as {
      ok: boolean;
      comment: { id: string; body: string };
      comments: Array<{ id: string }>;
      markdownPath: string;
    };
    assert.equal(createJson.ok, true);
    assert.equal(createJson.comments.length, 1);
    const mdAfterCreate = fs.readFileSync(createJson.markdownPath, "utf8");
    assert.match(mdAfterCreate, /feat: comments & markdown/);
    assert.match(mdAfterCreate, /Rename y to something descriptive/);
    assert.match(mdAfterCreate, /Codex \(Synthesis\) \(gpt-5\.3-codex\)/);

    // Edit existing comment
    const editRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        id: createJson.comment.id,
        canonicalUrl: mrUrl,
        path: "src/app.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 2,
        codeSnippet: "export const y = 2;",
        body: "Rename y to retryLimitMs",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "medium",
      }),
    });
    assert.equal(editRes.status, 200);
    const mdAfterEdit = fs.readFileSync(createJson.markdownPath, "utf8");
    assert.match(mdAfterEdit, /Rename y to retryLimitMs/);
    assert.doesNotMatch(mdAfterEdit, /Rename y to something descriptive/);

    // Add second (file-level) comment, then delete first via query param and second via JSON body
    const createSecondRes = await fetch(`${ui.origin}/api/mr/comments`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/app.ts",
        side: "file",
        body: "Document exported constants",
      }),
    });
    assert.equal(createSecondRes.status, 200);
    const createSecondJson = (await createSecondRes.json()) as {
      comment: { id: string };
      comments: Array<{ id: string }>;
    };
    assert.equal(createSecondJson.comments.length, 2);

    // Reload MR and verify state.comments includes both
    const reloadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(reloadRes.status, 200);
    const reloadJson = (await reloadRes.json()) as { state: { comments: Array<{ id: string }> } };
    assert.equal(reloadJson.state.comments.length, 2);

    const del1 = await fetch(
      `${ui.origin}/api/mr/comments/${encodeURIComponent(createJson.comment.id)}?canonicalUrl=${encodeURIComponent(mrUrl)}`,
      {
        method: "DELETE",
        headers: { "X-Baton-Token": ui.token },
      },
    );
    assert.equal(del1.status, 200);
    const del1Json = (await del1.json()) as { ok: boolean; comments: Array<{ id: string }> };
    assert.equal(del1Json.ok, true);
    assert.equal(del1Json.comments.length, 1);

    const del2 = await fetch(
      `${ui.origin}/api/mr/comments/${encodeURIComponent(createSecondJson.comment.id)}`,
      {
        method: "DELETE",
        headers: {
          "Content-Type": "application/json",
          "X-Baton-Token": ui.token,
        },
        body: JSON.stringify({ canonicalUrl: mrUrl }),
      },
    );
    assert.equal(del2.status, 200);
    const del2Json = (await del2.json()) as { ok: boolean; comments: Array<{ id: string }> };
    assert.equal(del2Json.comments.length, 0);
    const mdAfterDeletes = fs.readFileSync(createJson.markdownPath, "utf8");
    assert.match(mdAfterDeletes, /Total Comments\*\*: 0/);
    assert.match(mdAfterDeletes, /No review comments recorded yet/);
  });

  it("emits immediate and periodic NDJSON ping keepalives on /api/mr/review and streamMrReview ignores ping cleanly", async () => {
    const http = await import("node:http");
    const { createMrRouteHandler } = await import("../src/commands/ui-mr-routes.js");
    const { streamMrReview } = await import("../ui/src/api.ts");
    const { cwd, env } = isolatedEnv();
    const baseSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";
    const mrUrl = "https://github.com/octocat/hello/pull/19";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/19")) {
        return new Response(
          JSON.stringify({
            number: 19,
            title: "feat: ping keepalive",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/19/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/ping.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n export const ok = true;\n+export const ping = 1;",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/contents/")) {
        return new Response("export const ok = true;\n", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const slowReviewFetch = async () => {
      await new Promise((r) => setTimeout(r, 90));
      const content = JSON.stringify({
        items: [{ hunk: 1, risk: "none", reason: "looks good", suggestion: "no action needed" }],
      });
      return new Response(
        JSON.stringify({ choices: [{ message: { content } }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const activeAbortControllers = new Set<AbortController>();
    const handleMrRoute = createMrRouteHandler({
      cwd,
      env,
      activeAbortControllers,
      fetchImpl: fakeGitHubFetch,
      reviewFetchOverride: slowReviewFetch as never,
      reviewPingIntervalMs: 25,
    });

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || "/", "http://127.0.0.1");
      try {
        const handled = await handleMrRoute(url.pathname, req.method || "GET", req, res);
        if (!handled) {
          res.writeHead(404).end();
        }
      } catch (err) {
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
        }
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const origin = `http://127.0.0.1:${addr.port}`;

    try {
      const putRes = await fetch(`${origin}/api/mr/config`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mr: {
            enabled: true,
            mode: "cross_review",
            synthesizer_enabled: false,
            engines: [
              {
                id: "ds-ping",
                name: "DeepSeek",
                kind: "api-key",
                enabled: true,
                preset: "deepseek",
                model: "deepseek-chat",
              },
            ],
          },
          engineApiKeys: { "ds-ping": "sk-ping-12345678" },
        }),
      });
      assert.equal(putRes.status, 200);

      const loadRes = await fetch(`${origin}/api/mr/load`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: mrUrl }),
      });
      assert.equal(loadRes.status, 200);

      // 1) Raw /api/mr/review stream emits immediate ping + periodic pings while in-flight
      const rawReviewRes = await fetch(`${origin}/api/mr/review`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          canonicalUrl: mrUrl,
          baseSha,
          headSha,
          path: "src/ping.ts",
        }),
      });
      assert.equal(rawReviewRes.status, 200);
      const rawEvents = parseNdjson(await rawReviewRes.text());
      assert.equal(rawEvents[0]?.type, "ping");
      const pingCount = rawEvents.filter((e) => e.type === "ping").length;
      assert.ok(pingCount >= 2, `expected immediate + periodic pings (>=2), got ${pingCount}`);
      assert.equal(rawEvents.at(-1)?.type, "done");

      // 2) streamMrReview skips all ping lines cleanly (both chunked lines and trailing tail)
      const originalFetch = globalThis.fetch;
      const forwardedEvents: Array<{ type: string }> = [];
      try {
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const target = typeof input === "string" && input.startsWith("/") ? `${origin}${input}` : input;
          return await originalFetch(target, init);
        }) as typeof fetch;

        await streamMrReview(
          "",
          {
            canonicalUrl: mrUrl,
            baseSha,
            headSha,
            path: "src/ping.ts",
            force: true,
          },
          {
            onEvent: (ev) => {
              forwardedEvents.push(ev);
            },
          },
        );
      } finally {
        globalThis.fetch = originalFetch;
      }

      assert.equal(forwardedEvents.some((e) => e.type === "ping"), false);
      assert.ok(forwardedEvents.some((e) => e.type === "engine_batch"));
      assert.ok(forwardedEvents.some((e) => e.type === "engine_done"));
      assert.equal(forwardedEvents.at(-1)?.type, "done");

      // 3) Also verify trailing ping without newline is ignored by streamMrReview
      const tailEvents: Array<{ type: string }> = [];
      const originalFetch2 = globalThis.fetch;
      try {
        globalThis.fetch = (async () =>
          new Response(
            '{"type":"ping"}\n{"type":"done","engines":[],"synthesis":null}\n{"type":"ping"}',
            { status: 200, headers: { "Content-Type": "application/x-ndjson" } },
          )) as typeof fetch;

        await streamMrReview(
          "tok",
          { canonicalUrl: mrUrl, baseSha, headSha, path: "src/ping.ts" },
          { onEvent: (ev) => tailEvents.push(ev) },
        );
      } finally {
        globalThis.fetch = originalFetch2;
      }
      assert.deepEqual(tailEvents.map((e) => e.type), ["done"]);
    } finally {
      for (const ac of activeAbortControllers) ac.abort();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("streams progressive NDJSON events on POST /api/mr/load, handles auth_required & abort, and preserves JSON mode", async () => {
    const { cwd, env } = isolatedEnv();
    const mrUrl = "https://gitlab.example.com/team/stream/-/merge_requests/88";
    const baseSha = "1111111111111111111111111111111111111111";
    const headSha = "2222222222222222222222222222222222222222";
    let requireAuth = false;
    let fetchedPages = 0;

    // Seed an existing comment in SQLite so the early `meta` event surfaces it immediately
    const seedStore = await openMrStore({ env });
    seedStore.upsertMrComment({
      canonicalUrl: mrUrl,
      path: "src/page1.ts",
      side: "file",
      body: "Existing review comment",
    });
    seedStore.close();

    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (init?.signal?.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
      if (requireAuth) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.includes("/api/v4/projects/") && url.endsWith("/merge_requests/88")) {
        return new Response(
          JSON.stringify({
            iid: 88,
            title: "feat: progressive ndjson load",
            web_url: mrUrl,
            diff_refs: { base_sha: baseSha, head_sha: headSha },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/merge_requests/88/diffs")) {
        const parsed = new URL(url);
        const page = Number(parsed.searchParams.get("page") || "1");
        fetchedPages += 1;
        if (page === 1) {
          return new Response(
            JSON.stringify([
              {
                old_path: "src/page1.ts",
                new_path: "src/page1.ts",
                diff: "@@ -1,1 +1,2 @@\n const p1 = 1;\n+const p1b = 2;",
              },
            ]),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json",
                "x-next-page": "2",
                "x-total": "2",
              },
            },
          );
        }
        return new Response(
          JSON.stringify([
            {
              old_path: "src/page2.ts",
              new_path: "src/page2.ts",
              diff: "@@ -1,1 +1,2 @@\n const p2 = 1;\n+const p2b = 2;",
            },
          ]),
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "x-total": "2",
            },
          },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeFetch,
    });
    openServers.push(ui);

    // 1) Raw NDJSON stream emits ping -> progress -> meta -> files_chunk -> done
    const ndjsonRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/x-ndjson",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(ndjsonRes.status, 200);
    assert.match(ndjsonRes.headers.get("content-type") ?? "", /application\/x-ndjson/);
    const events = parseNdjson(await ndjsonRes.text());
    assert.equal(events[0]?.type, "ping");
    const types = events.map((e) => e.type);
    const metaIdx = types.indexOf("meta");
    const firstChunkIdx = types.indexOf("files_chunk");
    const doneIdx = types.indexOf("done");
    assert.ok(types.includes("progress"));
    assert.ok(metaIdx > 0);
    assert.ok(firstChunkIdx > metaIdx);
    assert.equal(doneIdx, types.length - 1);

    const metaEvent = events[metaIdx] as {
      meta: { title: string; canonicalUrl: string };
      markdownPath: string;
      state: { comments: Array<{ body: string }> };
    };
    assert.equal(metaEvent.meta.title, "feat: progressive ndjson load");
    assert.equal(metaEvent.meta.canonicalUrl, mrUrl);
    assert.ok(metaEvent.markdownPath.endsWith(".md"));
    assert.equal(metaEvent.state.comments[0]?.body, "Existing review comment");

    const chunkEvents = events.filter((e) => e.type === "files_chunk") as Array<{
      files: Array<{ path: string }>;
      loadedCount: number;
      totalCount?: number;
    }>;
    assert.equal(chunkEvents.length, 2);
    assert.equal(chunkEvents[0]?.files[0]?.path, "src/page1.ts");
    assert.equal(chunkEvents[0]?.loadedCount, 1);
    assert.equal(chunkEvents[0]?.totalCount, 2);
    assert.equal(chunkEvents[1]?.files[0]?.path, "src/page2.ts");
    assert.equal(chunkEvents[1]?.loadedCount, 2);

    const doneEvent = events[doneIdx] as {
      data: { snapshot: { files: Array<{ path: string }> }; fingerprints: Record<string, string> };
    };
    assert.equal(doneEvent.data.snapshot.files.length, 2);
    assert.ok(doneEvent.data.fingerprints["src/page1.ts"]);
    assert.ok(doneEvent.data.fingerprints["src/page2.ts"]);

    // 2) streamLoadMr frontend client consumes NDJSON and ignores ping
    const { streamLoadMr, extractMrAuthRequiredPayload } = await import("../ui/src/api.ts");
    const originalFetch = globalThis.fetch;
    const clientEvents: string[] = [];
    try {
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = typeof input === "string" && input.startsWith("/") ? `${ui.origin}${input}` : input;
        return await originalFetch(target, init);
      }) as typeof fetch;

      const res = await streamLoadMr(ui.token, mrUrl, {
        refresh: true,
        onEvent: (ev) => clientEvents.push(ev.type),
      });
      assert.equal(res.snapshot.files.length, 2);
      assert.equal(clientEvents.includes("ping"), false);
      assert.ok(clientEvents.includes("meta"));
      assert.ok(clientEvents.includes("files_chunk"));
      assert.equal(clientEvents.at(-1), "done");

      // 3) auth_required over NDJSON throws ApiHttpError(401)
      requireAuth = true;
      let caughtAuth: unknown = null;
      try {
        await streamLoadMr(ui.token, mrUrl, { refresh: true });
      } catch (err) {
        caughtAuth = err;
      }
      const authPayload = extractMrAuthRequiredPayload(caughtAuth);
      assert.ok(authPayload);
      assert.equal(authPayload.host, "gitlab.example.com");
      assert.equal(authPayload.canonicalUrl, mrUrl);
    } finally {
      globalThis.fetch = originalFetch;
    }

    // 4) Non-NDJSON POST /api/mr/load remains backwards-compatible plain JSON
    requireAuth = false;
    const jsonRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(jsonRes.status, 200);
    assert.match(jsonRes.headers.get("content-type") ?? "", /application\/json/);
    const jsonBody = (await jsonRes.json()) as { snapshot: { files: unknown[] } };
    assert.equal(jsonBody.snapshot.files.length, 2);

    // 5) AbortSignal aborts loadMrSnapshot promptly between pages
    fetchedPages = 0;
    const ac = new AbortController();
    await assert.rejects(
      () =>
        loadMrSnapshot(mrUrl, {
          refresh: true,
          env,
          skipCliAuth: true,
          persist: false,
          fetchImpl: fakeFetch,
          signal: ac.signal,
          onFilesChunk: () => {
            ac.abort();
          },
        }),
      (err: Error) => err.name === "AbortError" || ac.signal.aborted,
    );
    assert.equal(fetchedPages, 1);
  });

});
