import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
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
import { DEFAULT_MR_SHORTCUTS, loadConfig, normalizeConfig, saveConfig } from "../src/lib/config.js";
import { getCachedMrSnapshot, loadMrSnapshot } from "../src/lib/mr/export.js";
import { inspectLocalRepoAlignment } from "../src/lib/mr/git-diff.js";
import { reviewMrFile } from "../src/lib/mr/reviewer.js";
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

describe("MR HTTP API routes (/api/mr/*) review & load-balance", () => {
  it("loads MR, handles 401 AUTH_REQUIRED, tracks read files, and expands LFS", async () => {
    const { cwd, env } = isolatedEnv();
    let requireAuth = true;

    const fakeFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (requireAuth) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.includes("/api/v4/projects/") && url.endsWith("/merge_requests/42")) {
        return new Response(
          JSON.stringify({
            iid: 42,
            title: "feat: test mr",
            web_url: "https://gitlab.example.com/team/app/-/merge_requests/42",
            diff_refs: {
              base_sha: "1111111111111111111111111111111111111111",
              head_sha: "2222222222222222222222222222222222222222",
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/merge_requests/42/diffs")) {
        return new Response(
          JSON.stringify([
            {
              old_path: "src/index.ts",
              new_path: "src/index.ts",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
              diff: "@@ -1,2 +1,3 @@\n const a = 1;\n+const b = 2;\n export { a };",
            },
            {
              old_path: "assets/data.txt",
              new_path: "assets/data.txt",
              new_file: false,
              renamed_file: false,
              deleted_file: false,
              diff: [
                "@@ -1,3 +1,3 @@",
                "-version https://git-lfs.github.com/spec/v1",
                "-oid sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "-size 0",
                "+version https://git-lfs.github.com/spec/v1",
                "+oid sha256:b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9",
                "+size 11",
              ].join("\n"),
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repository/files/assets%2Fdata.txt/raw?ref=1111111111111111111111111111111111111111")) {
        return new Response("", { status: 200 });
      }
      if (url.includes("/repository/files/assets%2Fdata.txt/raw?ref=2222222222222222222222222222222222222222")) {
        return new Response("hello world", { status: 200 });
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

    const mrUrl = "https://gitlab.example.com/team/app/-/merge_requests/42";
    const authFailRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(authFailRes.status, 401);
    const authFailJson = (await authFailRes.json()) as {
      error: string;
      host: string;
      platform: string;
      loginUrl: string;
      canonicalUrl: string;
    };
    assert.equal(authFailJson.error, "AUTH_REQUIRED");
    assert.equal(authFailJson.host, "gitlab.example.com");
    assert.equal(authFailJson.platform, "gitlab");
    assert.equal(authFailJson.loginUrl, "https://gitlab.example.com/users/sign_in");
    assert.equal(authFailJson.canonicalUrl, mrUrl);

    // Unlock auth and load MR
    requireAuth = false;
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loaded = (await loadRes.json()) as {
      snapshot: { title: string; base: { sha: string }; head: { sha: string }; files: Array<{ path: string }> };
      fingerprints: Record<string, string>;
      markdownPath: string;
      state: {
        readFiles: Array<{ path: string }>;
        engineReviews: unknown[];
        syntheses: unknown[];
        comments: unknown[];
      };
      refreshSummary: unknown;
      repoFound: boolean;
    };
    assert.equal(loaded.snapshot.title, "feat: test mr");
    assert.equal(loaded.snapshot.files.length, 2);
    assert.ok(loaded.fingerprints["src/index.ts"]);
    assert.equal(loaded.repoFound, false);
    assert.ok(loaded.markdownPath.startsWith(mrReviewsDir({ env })));
    assert.ok(loaded.markdownPath.endsWith("gitlab.example.com-team-app-mr-42.md"));
    assert.deepEqual(loaded.state.comments, []);

    // Mark file read
    const readRes = await fetch(`${ui.origin}/api/mr/read`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        path: "src/index.ts",
        fingerprint: loaded.fingerprints["src/index.ts"],
        read: true,
      }),
    });
    assert.equal(readRes.status, 200);
    const readJson = (await readRes.json()) as { ok: boolean; readFiles: Array<{ path: string }> };
    assert.equal(readJson.ok, true);
    assert.equal(readJson.readFiles.length, 1);
    assert.equal(readJson.readFiles[0]?.path, "src/index.ts");

    // Expand LFS file
    const lfsRes = await fetch(`${ui.origin}/api/mr/lfs`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha: loaded.snapshot.base.sha,
        headSha: loaded.snapshot.head.sha,
        path: "assets/data.txt",
      }),
    });
    assert.equal(lfsRes.status, 200);
    const lfsJson = (await lfsRes.json()) as {
      file: { path: string; lfs?: string; patch: string };
      fingerprint: string;
    };
    assert.equal(lfsJson.file.lfs, "expanded");
    assert.match(lfsJson.file.patch, /\+hello world/);
    assert.ok(lfsJson.fingerprint.length === 64);

    // Verify pointer fingerprint stability across LFS expand, review, and reload
    assert.equal(lfsJson.fingerprint, loaded.fingerprints["assets/data.txt"]);

    // History now visible in GET /api/mr/config
    const cfgRes = await fetch(`${ui.origin}/api/mr/config`, {
      headers: { "X-Baton-Token": ui.token },
    });
    const cfgJson = (await cfgRes.json()) as { history: Array<{ canonicalUrl: string }> };
    assert.equal(cfgJson.history.length, 1);
    assert.equal(cfgJson.history[0]?.canonicalUrl, mrUrl);

    // Auth mutations must invalidate cached MR snapshot for that host
    assert.ok(getCachedMrSnapshot(mrUrl));
    const authTokenRes = await fetch(`${ui.origin}/api/mr/auth/token`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ host: "gitlab.example.com", token: "glpat-rotated-token" }),
    });
    assert.equal(authTokenRes.status, 200);
    assert.equal(getCachedMrSnapshot(mrUrl), null);
  });

  it("rotates load_balance engines across consecutive POST /api/mr/review requests and keeps LFS pointer fingerprint", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/lb/pull/5";
    const lfsBody = "hello lfs world\n";
    const lfsSha = "86e5c57f3751f49770e0a0090fc01b8609d55a07a0e292ef2a4fc8a8414fb94e";
    // Compute exact sha256 for lfsBody
    const { createHash } = await import("node:crypto");
    const exactSha = createHash("sha256").update(lfsBody).digest("hex");
    assert.notEqual(exactSha, lfsSha);
    const lfsPointerPatch = [
      "@@ -0,0 +1,3 @@",
      "+version https://git-lfs.github.com/spec/v1",
      `+oid sha256:${exactSha}`,
      `+size ${Buffer.byteLength(lfsBody)}`,
    ].join("\n");

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/lb/pulls/5")) {
        return new Response(
          JSON.stringify({
            number: 5,
            title: "feat: lb + lfs",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/lb/pulls/5/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/a.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;",
            },
            {
              filename: "assets/data.txt",
              status: "added",
              additions: 3,
              deletions: 0,
              patch: lfsPointerPatch,
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/lb/contents/assets/data.txt")) {
        return new Response(lfsBody, { status: 200 });
      }
      if (url.includes("/repos/octocat/lb/contents/")) {
        return new Response("const a = 1;\nconst b = 2;\n", { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    const calledModels: string[] = [];
    const fakeReviewFetch: typeof fetch = async (_input, init) => {
      const payload = JSON.parse(String(init?.body ?? "{}")) as { model?: string };
      calledModels.push(payload.model ?? "unknown");
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [{ hunk: 1, risk: "low", reason: "ok", suggestion: "none" }],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {},
        mr: {
          enabled: true,
          mode: "load_balance",
          synthesizer_enabled: false,
          engines: [
            {
              id: "eng-1",
              name: "Engine 1",
              kind: "api-key",
              enabled: true,
              protocol: "openai-compatible",
              preset: "deepseek",
              baseUrl: "https://api.deepseek.com/v1",
              model: "model-1",
            },
            {
              id: "eng-2",
              name: "Engine 2",
              kind: "api-key",
              enabled: true,
              protocol: "openai-compatible",
              preset: "kimi",
              baseUrl: "https://api.moonshot.cn/v1",
              model: "model-2",
            },
          ],
        },
      },
      { env },
    );

    const { setEngineApiKey } = await import("../src/lib/mr/secrets.js");
    setEngineApiKey("eng-1", "sk-test-1", { env });
    setEngineApiKey("eng-2", "sk-test-2", { env });

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch as never,
    });
    openServers.push(ui);

    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loaded = (await loadRes.json()) as {
      fingerprints: Record<string, string>;
      snapshot: { base: { sha: string }; head: { sha: string } };
    };

    const review1 = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/a.ts",
      }),
    });
    assert.equal(review1.status, 200);
    await review1.text();

    const review2 = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "assets/data.txt",
        isLfs: true,
      }),
    });
    assert.equal(review2.status, 200);
    await review2.text();

    assert.deepEqual(calledModels, ["model-1", "model-2"]);

    // Reload MR and ensure LFS review was stored under the stable pointer fingerprint
    const reloadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, refresh: true }),
    });
    assert.equal(reloadRes.status, 200);
    const reloaded = (await reloadRes.json()) as {
      fingerprints: Record<string, string>;
      state: {
        engineReviews: Array<{ path: string; fingerprint: string; isLfs: boolean; engineId: string }>;
      };
    };
    const lfsReview = reloaded.state.engineReviews.find((r) => r.path === "assets/data.txt");
    assert.ok(lfsReview);
    assert.equal(lfsReview.isLfs, true);
    assert.equal(lfsReview.fingerprint, reloaded.fingerprints["assets/data.txt"]);
  });

  it("streams NDJSON events from POST /api/mr/review and aborts on disconnect & server shutdown", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/hello/pull/9";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/9")) {
        return new Response(
          JSON.stringify({
            number: 9,
            title: "fix: null check",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "fix" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/9/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/app.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,2 +1,3 @@\n export function hi(name?: string) {\n+  if (!name) return '';\n   return name;\n }",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes(`/repos/octocat/hello/contents/`)) {
        return new Response("export function hi(name?: string) {\n  return name;\n}\n", {
          status: 200,
        });
      }
      return new Response("Not found", { status: 404 });
    };

    let reviewCalls = 0;
    let holdAbortSignal: AbortSignal | undefined;
    let holdMode = false;

    const fakeReviewFetch = async (url: string, init?: RequestInit) => {
      reviewCalls += 1;
      if (holdMode) {
        holdAbortSignal = init?.signal ?? undefined;
        return await new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
            },
            { once: true },
          );
        });
      }
      const isSynth = String(init?.body || "").includes("Final Review Synthesizer");
      const content = JSON.stringify({
        items: [
          isSynth && reviewCalls >= 3
            ? {
                hunk: 1,
                verdict: "rejected",
                risk: "low",
                sourceEngines: ["DeepSeek"],
                reason: "重评后确认为误报",
                suggestion: "无需修改",
              }
            : {
                hunk: 1,
                risk: "low",
                reason: isSynth ? "综合结论：空值已拦截" : "空值边界检查",
                suggestion: "可补充单元测试",
              },
        ],
      });
      return new Response(
        JSON.stringify({
          choices: [{ message: { content } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      reviewPingIntervalMs: 100,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrReviewFetchOverride: fakeReviewFetch,
    });
    openServers.push(ui);

    // Configure an api-key engine + synthesizer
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
          synthesizer_enabled: true,
          synthesizer_engine_id: "ds-synth",
          engines: [
            {
              id: "ds-synth",
              name: "DeepSeek",
              kind: "api-key",
              enabled: true,
              preset: "deepseek",
              model: "deepseek-chat",
            },
          ],
        },
        engineApiKeys: {
          "ds-synth": "sk-test-1234567890",
        },
      }),
    });

    // Load PR first
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);

    // Stream review NDJSON
    const reviewRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
      }),
    });
    assert.equal(reviewRes.status, 200);
    assert.match(reviewRes.headers.get("content-type") || "", /application\/x-ndjson/);
    assert.equal(reviewRes.headers.get("cache-control"), "no-store");

    const events = parseNdjson(await reviewRes.text());
    const types = events.map((e) => e.type);
    assert.equal(types[0], "ping");
    assert.ok(types.includes("engine_batch"));
    assert.ok(types.includes("engine_done"));
    assert.ok(types.includes("synthesis_start"));
    assert.ok(types.includes("synthesis_done"));
    assert.ok(types.includes("done"));
    assert.equal(reviewCalls, 2);

    // forceSynthesis reuses cached engine review and re-runs synthesis only
    const synthOnlyRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
        forceSynthesis: true,
      }),
    });
    assert.equal(synthOnlyRes.status, 200);
    const synthOnlyEvents = parseNdjson(await synthOnlyRes.text());
    const synthOnlyTypes = synthOnlyEvents.map((e) => e.type);
    assert.ok(synthOnlyTypes.includes("engine_cached"));
    assert.ok(synthOnlyTypes.includes("synthesis_start"));
    assert.ok(synthOnlyTypes.includes("synthesis_done"));
    assert.equal(reviewCalls, 3);
    const resynthDone = synthOnlyEvents.find((e) => e.type === "synthesis_done") as
      | { result?: { items: Array<{ verdict?: string; risk: string; originalRisk?: string; sourceEngines?: string[] }> } }
      | undefined;
    assert.equal(resynthDone?.result?.items[0]?.verdict, "rejected");
    assert.equal(resynthDone?.result?.items[0]?.risk, "none");
    assert.equal(resynthDone?.result?.items[0]?.originalRisk, "low");
    assert.deepEqual(resynthDone?.result?.items[0]?.sourceEngines, ["DeepSeek"]);

    // Test client disconnect aborts in-flight review cleanly
    holdMode = true;
    const disconnectBody = JSON.stringify({
      canonicalUrl: mrUrl,
      baseSha,
      headSha,
      path: "src/app.ts",
      force: true,
    });
    let disconnectRes: http.IncomingMessage | null = null;
    const disconnectReq = http.request(
      new URL("/api/mr/review", ui.origin),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(disconnectBody),
          "X-Baton-Token": ui.token,
        },
      },
      (res) => {
        disconnectRes = res;
        res.on("error", () => {
          // Ignore expected stream error after destroy
        });
        res.resume();
      },
    );
    const disconnectClosed = new Promise<void>((resolve) => {
      disconnectReq.on("error", () => resolve());
      disconnectReq.on("close", () => resolve());
    });
    disconnectReq.end(disconnectBody);

    for (let i = 0; i < 200 && !holdAbortSignal; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(holdAbortSignal, "expected in-flight review fetch to start for disconnect test");
    assert.equal(holdAbortSignal.aborted, false);
    const firstHoldSignal = holdAbortSignal;
    disconnectReq.destroy();
    (disconnectRes as http.IncomingMessage | null)?.destroy();
    await disconnectClosed;
    for (let i = 0; i < 200 && !firstHoldSignal.aborted; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(firstHoldSignal.aborted, true);

    // Test server shutdown aborts in-flight review
    holdAbortSignal = undefined;
    const inflightController = new AbortController();
    const inflightPromise = fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Baton-Token": ui.token,
      },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        baseSha,
        headSha,
        path: "src/app.ts",
        force: true,
      }),
      signal: inflightController.signal,
    }).catch(() => null);

    // Wait briefly until fakeReviewFetch receives the signal
    for (let i = 0; i < 200 && !holdAbortSignal; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(holdAbortSignal, "expected in-flight review fetch to start");
    assert.equal(holdAbortSignal.aborted, false);

    await ui.close();
    assert.equal(holdAbortSignal.aborted, true);
    inflightController.abort();
    await inflightPromise;
  });

  it("reviewMrFile forwards forceSynthesis: true to bypass synthesis cache while reusing cached L2 reviews", async () => {
    const { env } = isolatedEnv();
    const store = await openMrStore({ env });
    try {
      const cfg = normalizeConfig({
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "ds",
          engines: [{ id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true }],
        },
      });
      const file = { path: "src/fs.ts", oldPath: "src/fs.ts", status: "M", plus: 1, minus: 0, patch: "@@ -1,1 +1,2 @@\n a\n+b" };
      let calls = 0;
      const fetchOverride = async (_u: string, init?: RequestInit) => {
        calls += 1;
        const isSynth = String(init?.body ?? "").includes("Final Review Synthesizer");
        const content = JSON.stringify({
          items: [
            isSynth
              ? { hunk: 1, verdict: calls > 2 ? "rejected" : "adopted", risk: "medium", reason: `synth-${calls}`, suggestion: "s" }
              : { hunk: 1, risk: "medium", reason: "l2", suggestion: "s" },
          ],
        });
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      };
      const baseOpts = {
        canonicalUrl: "https://github.com/octocat/hello/pull/90",
        baseSha: "b1",
        headSha: "h1",
        file,
        fingerprint: "fp-fs",
        config: cfg,
        secrets: { engineApiKeys: { ds: "sk-1" }, hostCookies: {}, hostTokens: {} },
        store,
        fetchOverride,
      };
      const first = await reviewMrFile(baseOpts);
      assert.equal(calls, 2);
      assert.equal(first.synthesis?.items[0]?.verdict, "adopted");
      const second = await reviewMrFile({ ...baseOpts, forceSynthesis: true });
      assert.equal(calls, 3);
      assert.equal(second.synthesis?.items[0]?.verdict, "rejected");
      assert.equal(second.synthesis?.items[0]?.risk, "none");
      assert.equal(second.synthesis?.items[0]?.originalRisk, "medium");
    } finally {
      store.close();
    }
  });
});
