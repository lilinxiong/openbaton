import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import {
  expandMrLfs,
  fetchFileBlob,
  getCachedMrSnapshot,
  invalidateMrCacheForHost,
  loadMrSnapshot,
} from "../src/lib/mr/export.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { collectLocalGitDiff, isPureMoveFile, parseUnifiedDiff } from "../src/lib/mr/git-diff.js";
import {
  fetchGitHubPrMetadata,
  fetchGitHubRawFile,
  fetchGitHubRemoteDiffs,
  githubApiBase,
} from "../src/lib/mr/providers/github.js";
import {
  fetchGitLabMrMetadata,
  fetchGitLabRawFile,
  fetchGitLabRemoteDiffs,
} from "../src/lib/mr/providers/gitlab.js";
import { setHostToken } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { parseMrUrl } from "../src/lib/mr/url.js";
import {
  jsonResponse,
  registerMrProvidersCleanup,
  runGitChecked,
} from "./helpers/batch-b-mr-providers.js";

const { isolated } = registerMrProvidersCleanup();

describe("GitLab and GitHub providers", () => {
  it("fetches GitLab MR metadata, paginated /diffs, /changes fallback, web batch fallback, and raw LFS", async () => {
    const parsed = parseMrUrl("https://gitlab.example.com/group/sub/app/-/merge_requests/15");
    const tokenAuth = {
      host: parsed.host,
      platform: "gitlab" as const,
      method: "host-token" as const,
      token: "glpat-secret",
    };

    const meta = await fetchGitLabMrMetadata(parsed, tokenAuth, {
      fetchImpl: async (url, init) => {
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers["PRIVATE-TOKEN"], "glpat-secret");
        assert.equal(init?.redirect, "manual");
        assert.equal(
          String(url),
          "https://gitlab.example.com/api/v4/projects/group%2Fsub%2Fapp/merge_requests/15",
        );
        return jsonResponse({
          title: "Improve parser",
          web_url: parsed.canonicalUrl,
          diff_refs: { base_sha: "base123", head_sha: "head456" },
          target_branch: "main",
          source_branch: "feat/parser",
        });
      },
    });
    assert.equal(meta.title, "Improve parser");
    assert.equal(meta.base.sha, "base123");
    assert.equal(meta.head.sha, "head456");

    // Paginated /diffs
    const pagedDiffs = await fetchGitLabRemoteDiffs(parsed, tokenAuth, {
      fetchImpl: async (url) => {
        const u = new URL(String(url));
        const page = u.searchParams.get("page");
        if (page === "1") {
          return jsonResponse(
            [{ old_path: "a.ts", new_path: "a.ts", diff: "@@ -1 +1 @@\n-1\n+2" }],
            200,
            { "x-next-page": "2" },
          );
        }
        return jsonResponse(
          [{ old_path: "b.ts", new_path: "b.ts", new_file: true, diff: "@@ -0,0 +1 @@\n+hi" }],
          200,
          { "x-next-page": "" },
        );
      },
    });
    assert.equal(pagedDiffs.length, 2);
    assert.equal(pagedDiffs[1].status, "A");

    // Fallback to /changes when /diffs returns 404
    const changesDiffs = await fetchGitLabRemoteDiffs(parsed, tokenAuth, {
      fetchImpl: async (url) => {
        if (String(url).includes("/diffs")) return new Response("Not Found", { status: 404 });
        return jsonResponse({
          changes: [{ old_path: "c.ts", new_path: "c.ts", deleted_file: true, diff: "@@ -1 +0,0 @@\n-x" }],
        });
      },
    });
    assert.equal(changesDiffs.length, 1);
    assert.equal(changesDiffs[0].status, "D");

    // Browser-cookie fallback to diffs_metadata.json + diffs_batch.json
    const cookieAuth = {
      host: parsed.host,
      platform: "gitlab" as const,
      method: "browser-cookies" as const,
      cookies: [{ name: "_gitlab_session", value: "sess1", domain: parsed.host, path: "/" }],
    };
    const webDiffs = await fetchGitLabRemoteDiffs(parsed, cookieAuth, {
      fetchImpl: async (url, init) => {
        const headers = init?.headers as Record<string, string>;
        assert.match(headers.Cookie, /_gitlab_session=sess1/);
        const s = String(url);
        if (s.includes("/api/v4/")) return new Response("Not Found", { status: 404 });
        if (s.endsWith("diffs_metadata.json")) return jsonResponse({ diff_files: [] });
        return jsonResponse({
          diff_files: [
            {
              old_path: "web.ts",
              new_path: "web.ts",
              added_lines: 1,
              removed_lines: 0,
              highlighted_diff_lines: [
                { type: "match", text: "@@ -1,1 +1,2 @@" },
                { type: null, text: "keep" },
                { type: "new", text: "added" },
              ],
            },
          ],
          pagination: { total_pages: 1 },
        });
      },
    });
    assert.equal(webDiffs.length, 1);
    assert.match(webDiffs[0].patch, /\+added/);

    // Raw file with &lfs=true
    const rawBuf = await fetchGitLabRawFile({
      origin: parsed.origin,
      host: parsed.host,
      projectPath: parsed.projectPath,
      sha: "head456",
      filePath: "dir/file.txt",
      auth: tokenAuth,
      lfs: true,
      fetchImpl: async (url) => {
        assert.match(String(url), /\/repository\/files\/dir%2Ffile\.txt\/raw\?ref=head456&lfs=true$/);
        return new Response("raw-content");
      },
    });
    assert.equal(rawBuf.toString("utf8"), "raw-content");
  });

  it("fetches GitHub & GHE PRs via API and private PRs via browser cookies + .diff", async () => {
    const gheParsed = parseMrUrl("https://ghe.example.org/org/repo/pull/88");
    assert.equal(githubApiBase(gheParsed), "https://ghe.example.org/api/v3");

    const ghParsed = parseMrUrl("https://github.com/octo/repo/pull/12");
    assert.equal(githubApiBase(ghParsed), "https://api.github.com");

    // API with Bearer token
    const tokenAuth = {
      host: gheParsed.host,
      platform: "github" as const,
      method: "host-token" as const,
      token: "ghp_ghe123",
    };
    const apiMeta = await fetchGitHubPrMetadata(gheParsed, tokenAuth, {
      fetchImpl: async (url, init) => {
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers.Authorization, "Bearer ghp_ghe123");
        assert.equal(String(url), "https://ghe.example.org/api/v3/repos/org/repo/pulls/88");
        return jsonResponse({
          title: "GHE PR",
          html_url: gheParsed.canonicalUrl,
          base: { sha: "b111", ref: "main" },
          head: { sha: "h222", ref: "feat" },
        });
      },
    });
    assert.equal(apiMeta.title, "GHE PR");
    assert.equal(apiMeta.base.sha, "b111");

    const apiFiles = await fetchGitHubRemoteDiffs(gheParsed, tokenAuth, {
      fetchImpl: async () =>
        jsonResponse([
          {
            filename: "src/x.ts",
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1 +1 @@\n-a\n+b",
          },
        ]),
    });
    assert.equal(apiFiles.length, 1);
    assert.equal(apiFiles[0].status, "M");

    // Private repo with ONLY browser cookies: API 404 -> HTML + .diff
    const cookieAuth = {
      host: ghParsed.host,
      platform: "github" as const,
      method: "browser-cookies" as const,
      cookies: [{ name: "user_session", value: "ghsess", domain: "github.com", path: "/" }],
    };
    const webMeta = await fetchGitHubPrMetadata(ghParsed, cookieAuth, {
      fetchImpl: async (url, init) => {
        const s = String(url);
        if (s.startsWith("https://api.github.com")) {
          return new Response("Not Found", { status: 404 });
        }
        const headers = init?.headers as Record<string, string>;
        assert.match(headers.Cookie, /user_session=ghsess/);
        return new Response(
          `<html><head><title>Fix bug · Pull Request #12</title></head><body>
            <bdi class="js-issue-title">Fix private bug</bdi>
            <script>{"baseOid":"1111aaaa","headOid":"2222bbbb"}</script>
          </body></html>`,
          { status: 200 },
        );
      },
    });
    assert.equal(webMeta.title, "Fix private bug");
    assert.equal(webMeta.base.sha, "1111aaaa");
    assert.equal(webMeta.head.sha, "2222bbbb");
    assert.equal(webMeta.usedWebCookies, true);

    const webDiffs = await fetchGitHubRemoteDiffs(ghParsed, cookieAuth, {
      preferWebDiff: true,
      fetchImpl: async (url, init) => {
        assert.equal(String(url), "https://github.com/octo/repo/pull/12.diff");
        const headers = init?.headers as Record<string, string>;
        assert.match(headers.Cookie, /user_session=ghsess/);
        return new Response(
          [
            "diff --git a/foo.ts b/foo.ts",
            "index 111..222 100644",
            "--- a/foo.ts",
            "+++ b/foo.ts",
            "@@ -1 +1 @@",
            "-old",
            "+new",
          ].join("\n"),
          { status: 200 },
        );
      },
    });
    assert.equal(webDiffs.length, 1);
    assert.equal(webDiffs[0].plus, 1);
    assert.equal(webDiffs[0].minus, 1);

    // Raw file via Contents API
    const raw = await fetchGitHubRawFile({
      origin: ghParsed.origin,
      host: ghParsed.host,
      projectPath: ghParsed.projectPath,
      sha: "2222bbbb",
      filePath: "src/foo.ts",
      auth: { ...tokenAuth, host: "github.com" },
      fetchImpl: async (url, init) => {
        const headers = init?.headers as Record<string, string>;
        assert.equal(headers.Accept, "application/vnd.github.raw+json");
        assert.equal(
          String(url),
          "https://api.github.com/repos/octo/repo/contents/src/foo.ts?ref=2222bbbb",
        );
        return new Response("export const x = 1;\n");
      },
    });
    assert.equal(raw.toString("utf8"), "export const x = 1;\n");
  });
});

describe("export service: LRU cache, incremental refresh, LFS & blob fetching", () => {
  it("loads hybrid local-git MR snapshots, persists SQLite + incremental refresh stats, and fetches blobs", async () => {
    const { root, home, env } = isolated();
    const repoDir = path.join(root, "repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runGitChecked(["init"], repoDir);
    runGitChecked(["remote", "add", "origin", "https://gitlab.example.com/org/proj.git"], repoDir);

    fs.writeFileSync(path.join(repoDir, "unchanged.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repoDir, "changed.ts"), "export const b = 1;\n");
    runGitChecked(["add", "."], repoDir);
    runGitChecked(["commit", "-m", "base"], repoDir);
    const baseSha = runGitChecked(["rev-parse", "HEAD"], repoDir);

    fs.writeFileSync(path.join(repoDir, "changed.ts"), "export const b = 2;\n");
    fs.writeFileSync(path.join(repoDir, "added.ts"), "export const c = 3;\n");
    runGitChecked(["add", "."], repoDir);
    runGitChecked(["commit", "-m", "head1"], repoDir);
    const headSha1 = runGitChecked(["rev-parse", "HEAD"], repoDir);

    // Also include a remote-only commit check via fetchFileBlob fallback
    fs.writeFileSync(path.join(repoDir, "changed.ts"), "export const b = 3;\n");
    runGitChecked(["add", "."], repoDir);
    runGitChecked(["commit", "-m", "head2"], repoDir);
    const headSha2 = runGitChecked(["rev-parse", "HEAD"], repoDir);

    setHostToken("gitlab.example.com", "glpat-export", home);

    let currentHead = headSha1;
    const mockFetch: typeof fetch = async (url) => {
      const s = String(url);
      if (s.includes("/merge_requests/5") && !s.includes("/diffs")) {
        return jsonResponse({
          title: "Export test MR",
          web_url: "https://gitlab.example.com/org/proj/-/merge_requests/5",
          diff_refs: { base_sha: baseSha, head_sha: currentHead },
        });
      }
      if (s.includes("/repository/files/remote.txt/raw")) {
        return new Response("remote-blob-body");
      }
      throw new Error(`Unexpected fetch: ${s}`);
    };

    const mrUrl = "https://gitlab.example.com/org/proj/-/merge_requests/5";
    const first = await loadMrSnapshot(mrUrl, {
      homeDir: home,
      env,
      workspaceDirs: [root],
      skipCliAuth: true,
      fetchImpl: mockFetch,
      nowMs: 1000,
    });
    assert.equal(first.fromCache, false);
    assert.equal(first.snapshot.source, "hybrid");
    assert.equal(first.repoDir, repoDir);
    assert.equal(first.refreshStats, null);

    // Cache hit within TTL
    const cachedHit = await loadMrSnapshot(mrUrl, {
      homeDir: home,
      env,
      nowMs: 2000,
    });
    assert.equal(cachedHit.fromCache, true);

    // Mark changed.ts as read, then refresh with headSha2 -> changed.ts fingerprint changes so read flag drops!
    const store = await openMrStore(home);
    const changedFile = first.snapshot.files.find((f) => f.path === "changed.ts")!;
    store.markFileRead(
      first.snapshot.canonicalUrl,
      "changed.ts",
      computeFileFingerprint(first.snapshot.canonicalUrl, changedFile),
    );
    const addedFile = first.snapshot.files.find((f) => f.path === "added.ts")!;
    store.markFileRead(
      first.snapshot.canonicalUrl,
      "added.ts",
      computeFileFingerprint(first.snapshot.canonicalUrl, addedFile),
    );
    store.close();

    currentHead = headSha2;
    const refreshed = await loadMrSnapshot(mrUrl, {
      refresh: true,
      homeDir: home,
      env,
      workspaceDirs: [root],
      skipCliAuth: true,
      fetchImpl: mockFetch,
      nowMs: 3000,
    });
    assert.equal(refreshed.fromCache, false);
    assert.deepEqual(refreshed.refreshStats, {
      retainedRead: 1, // added.ts remained unchanged & read; changed.ts dropped
      unchangedCount: 1,
      modifiedCount: 1,
      addedCount: 0,
      removedCount: 0,
    });

    // fetchFileBlob uses local git show first, and falls back to remote raw when missing locally
    const localBlob = await fetchFileBlob(refreshed.snapshot, headSha2, "changed.ts", {
      homeDir: home,
      env,
      skipCliAuth: true,
    });
    assert.equal(localBlob.toString("utf8"), "export const b = 3;\n");

    const remoteBlob = await fetchFileBlob(refreshed.snapshot, headSha2, "remote.txt", {
      homeDir: home,
      env,
      skipCliAuth: true,
      fetchImpl: mockFetch,
    });
    assert.equal(remoteBlob.toString("utf8"), "remote-blob-body");
  });

  it("enforces LRU-4 eviction, 30m TTL, and expandMrLfs", async () => {
    const { home, env } = isolated();
    const lfsBody = "line1\nline2\n";
    const lfsSha = crypto.createHash("sha256").update(lfsBody).digest("hex");

    const makeMockFetch = (id: number): typeof fetch => async (url) => {
      const s = String(url);
      if (s.includes("/pulls/") && s.endsWith("/files?per_page=100&page=1")) {
        return jsonResponse([
          {
            filename: "asset.lfs",
            status: "added",
            additions: 3,
            deletions: 0,
            patch: [
              "@@ -0,0 +1,3 @@",
              "+version https://git-lfs.github.com/spec/v1",
              `+oid sha256:${lfsSha}`,
              `+size ${Buffer.byteLength(lfsBody)}`,
            ].join("\n"),
          },
        ]);
      }
      if (s.includes("/pulls/")) {
        return jsonResponse({
          title: `PR ${id}`,
          base: { sha: `base${id}` },
          head: { sha: `head${id}` },
        });
      }
      if (s.includes("/contents/asset.lfs")) {
        return new Response(lfsBody);
      }
      throw new Error(`Unexpected URL ${s}`);
    };

    for (let i = 1; i <= 5; i++) {
      await loadMrSnapshot(`https://github.com/org/repo/pull/${i}`, {
        homeDir: home,
        env,
        workspaceDirs: [],
        skipCliAuth: true,
        persist: false,
        fetchImpl: makeMockFetch(i),
        nowMs: 1000 + i,
      });
    }

    // Entry 1 should have been evicted by LRU-4
    assert.equal(getCachedMrSnapshot("https://github.com/org/repo/pull/1", 2000), null);
    assert.ok(getCachedMrSnapshot("https://github.com/org/repo/pull/5", 2000));

    // TTL expiration after 30 minutes
    assert.equal(
      getCachedMrSnapshot("https://github.com/org/repo/pull/5", 1005 + 30 * 60 * 1000),
      null,
    );

    // expandMrLfs on cached entry 4
    const expanded = await expandMrLfs(
      "https://github.com/org/repo/pull/4",
      "base4",
      "head4",
      "asset.lfs",
      {
        homeDir: home,
        env,
        skipCliAuth: true,
        fetchImpl: makeMockFetch(4),
        nowMs: 2000,
      },
    );
    assert.equal(expanded.lfs, "expanded");
    assert.equal(expanded.plus, 2);
  });

  it("parses raw unified diff with typechange merge and pure move", () => {
    const raw = [
      "diff --git a/old.txt b/new.txt",
      "similarity index 100%",
      "rename from old.txt",
      "rename to new.txt",
      "diff --git a/sym.txt b/sym.txt",
      "deleted file mode 100644",
      "--- a/sym.txt",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-target",
      "diff --git a/sym.txt b/sym.txt",
      "new file mode 120000",
      "--- /dev/null",
      "+++ b/sym.txt",
      "@@ -0,0 +1 @@",
      "+new.txt",
    ].join("\n");

    const parsed = parseUnifiedDiff(raw);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].status, "R");
    assert.equal(isPureMoveFile(parsed[0]), true);
    assert.equal(parsed[1].status, "M");
    assert.equal(parsed[1].plus, 1);
    assert.equal(parsed[1].minus, 1);
  });

  it("scopes extraHeaders strictly to origin via temp bare config and invalidates cache per host", async () => {
    const { root, home, env } = isolated();
    const repo = path.join(root, "repo");
    fs.mkdirSync(repo, { recursive: true });
    runGitChecked(["init"], repo);
    fs.writeFileSync(path.join(repo, "a.txt"), "hello\n");
    runGitChecked(["add", "."], repo);
    runGitChecked(["commit", "-m", "init"], repo);
    const baseSha = runGitChecked(["rev-parse", "HEAD"], repo);
    const missingHeadSha = "c".repeat(40);

    // Run mock HTTP server in a separate child process + wrap git to inspect argv & config mode without event-loop deadlock
    const { spawn } = await import("node:child_process");
    const logFile = path.join(root, "http-headers.jsonl");
    const argvFile = path.join(root, "git-argv.jsonl");
    const savedConfigFile = path.join(root, "captured-bare-config");
    const serverScript = `
      const fs = require("node:fs");
      const http = require("node:http");
      const logFile = process.argv[1];
      const srv = http.createServer((req, res) => {
        fs.appendFileSync(logFile, JSON.stringify({ headers: req.headers }) + "\\n");
        res.writeHead(401);
        res.end();
      });
      srv.listen(0, "127.0.0.1", () => {
        console.log(JSON.stringify({ port: srv.address().port }));
      });
    `;
    const srvProc = spawn(process.execPath, ["-e", serverScript, logFile], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const { port } = await new Promise<{ port: number }>((resolve, reject) => {
      let buf = "";
      srvProc.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const line = buf.split("\n").find((l) => l.trim().startsWith("{"));
        if (line) {
          resolve(JSON.parse(line) as { port: number });
        }
      });
      srvProc.once("error", reject);
      srvProc.once("exit", (code) => reject(new Error(`Server exited early with ${code}`)));
    });

    const realGitPath = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/git";
    const shimDir = path.join(root, "shim-bin");
    fs.mkdirSync(shimDir, { recursive: true });
    const shimGit = path.join(shimDir, "git");
    fs.writeFileSync(
      shimGit,
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(argvFile)}, JSON.stringify(args) + "\\n");
if (args.includes("fetch")) {
  const cIdx = args.indexOf("-C");
  if (cIdx >= 0 && args[cIdx + 1]) {
    const cfgPath = path.join(args[cIdx + 1], "config");
    if (fs.existsSync(cfgPath)) {
      const mode = fs.statSync(cfgPath).mode & 0o777;
      fs.writeFileSync(${JSON.stringify(savedConfigFile)}, JSON.stringify({ mode, text: fs.readFileSync(cfgPath, "utf8") }));
    }
  }
}
const res = spawnSync(${JSON.stringify(realGitPath)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
      { mode: 0o755 },
    );

    const shimEnv = {
      ...env,
      PATH: `${shimDir}${path.delimiter}${env.PATH ?? process.env.PATH ?? ""}`,
    };

    try {
      assert.throws(() =>
        collectLocalGitDiff(repo, "127.0.0.1", "org/repo", baseSha, missingHeadSha, {
          remoteUrl: `http://127.0.0.1:${port}/org/repo.git`,
          extraHeaders: ["PRIVATE-TOKEN: secret-pat-123"],
          env: shimEnv,
        }),
      );
      const argvLines = fs
        .readFileSync(argvFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean);
      for (const line of argvLines) {
        assert.equal(line.includes("secret-pat-123"), false, "secret token must never appear in git argv");
        assert.equal(line.includes("extraHeader"), false, "http.extraHeader must never appear in git argv");
      }

      const capturedCfg = JSON.parse(fs.readFileSync(savedConfigFile, "utf8")) as {
        mode: number;
        text: string;
      };
      if (process.platform !== "win32") {
        assert.equal(capturedCfg.mode, 0o600);
      }
      assert.ok(capturedCfg.text.includes(`[http "http://127.0.0.1:${port}"]`));
      assert.ok(capturedCfg.text.includes('extraHeader = "PRIVATE-TOKEN: secret-pat-123"'));

      const entries = fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { headers: Record<string, unknown> });
      assert.ok(entries.length >= 1, "expected git fetch to contact origin");
      assert.equal(entries[0].headers["private-token"], "secret-pat-123");
    } finally {
      srvProc.kill("SIGKILL");
    }

    // Verify invalidateMrCacheForHost only evicts entries for the target host
    const makeFetch = (host: string): typeof fetch => async (input) => {
      const s = String(input);
      if (s.includes("/pulls/")) {
        return new Response(
          JSON.stringify({ title: "PR", base: { sha: "b1" }, head: { sha: "h1" } }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } });
    };
    await loadMrSnapshot("https://github.com/org/a/pull/1", {
      homeDir: home,
      env,
      workspaceDirs: [],
      skipCliAuth: true,
      persist: false,
      fetchImpl: makeFetch("github.com"),
      nowMs: 1000,
    });
    await loadMrSnapshot("https://gitlab.example.com/org/b/-/merge_requests/2", {
      homeDir: home,
      env,
      workspaceDirs: [],
      skipCliAuth: true,
      persist: false,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            title: "MR",
            web_url: "https://gitlab.example.com/org/b/-/merge_requests/2",
            diff_refs: { base_sha: "b1", head_sha: "h1" },
            changes: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      nowMs: 1000,
    });
    invalidateMrCacheForHost("github.com");
    assert.equal(getCachedMrSnapshot("https://github.com/org/a/pull/1", 1500), null);
    assert.ok(getCachedMrSnapshot("https://gitlab.example.com/org/b/-/merge_requests/2", 1500));
  });

  it("uses resolved merge-base for hybrid GitHub PR snapshots when target branch has diverged", async () => {
    const { root, home, env } = isolated();
    const repoDir = path.join(root, "gh-proj");
    fs.mkdirSync(repoDir, { recursive: true });
    runGitChecked(["init"], repoDir);
    runGitChecked(["remote", "add", "origin", "https://github.com/org/gh-proj.git"], repoDir);

    fs.writeFileSync(path.join(repoDir, "base.ts"), "export const v = 1;\n");
    runGitChecked(["add", "."], repoDir);
    runGitChecked(["commit", "-m", "fork point"], repoDir);
    const mergeBaseSha = runGitChecked(["rev-parse", "HEAD"], repoDir);
    runGitChecked(["branch", "-M", "main"], repoDir);

    // Advance main with target-only file & edit
    fs.writeFileSync(path.join(repoDir, "target-new.ts"), "export const t = true;\n");
    fs.writeFileSync(path.join(repoDir, "base.ts"), "export const v = 99;\n");
    runGitChecked(["add", "."], repoDir);
    runGitChecked(["commit", "-m", "target advance"], repoDir);
    const targetTipSha = runGitChecked(["rev-parse", "HEAD"], repoDir);

    // Divergent PR branch off fork point
    runGitChecked(["checkout", "-b", "feat/divergent", mergeBaseSha], repoDir);
    fs.writeFileSync(path.join(repoDir, "pr-file.ts"), "export const pr = 1;\n");
    runGitChecked(["add", "."], repoDir);
    runGitChecked(["commit", "-m", "pr change"], repoDir);
    const headSha = runGitChecked(["rev-parse", "HEAD"], repoDir);

    const prUrl = "https://github.com/org/gh-proj/pull/77";
    const metadataBases: string[] = [];
    const load = () => loadMrSnapshot(prUrl, {
      expectedHeadSha: headSha,
      expectedBaseSha: targetTipSha,
      onMeta: meta => metadataBases.push(meta.base.sha),
      homeDir: home,
      env,
      workspaceDirs: [root],
      skipCliAuth: true,
      persist: false,
      nowMs: 5000,
      fetchImpl: async (url) => {
        const s = String(url);
        if (s === "https://api.github.com/repos/org/gh-proj/pulls/77") {
          return jsonResponse({
            title: "Divergent PR",
            html_url: prUrl,
            base: { sha: targetTipSha, ref: "main" },
            head: { sha: headSha, ref: "feat/divergent" },
          });
        }
        throw new Error(`Unexpected fetch: ${s}`);
      },
    });

    const result = await load();
    assert.equal(result.snapshot.source, "hybrid");
    assert.equal(result.snapshot.base.sha, mergeBaseSha);
    // Guard compares provider target SHA; metadata and final local patches use
    // their effective merge base, including if a hybrid result is cached.
    const second = await load();
    assert.equal(second.snapshot.base.sha, mergeBaseSha);
    assert.deepEqual(metadataBases, [mergeBaseSha, mergeBaseSha]);
    assert.deepEqual(
      result.snapshot.files.map((f) => `${f.status}:${f.path}`),
      ["A:pr-file.ts"],
    );

    const oldBaseBlob = await fetchFileBlob(result.snapshot, result.snapshot.base.sha, "base.ts", {
      homeDir: home,
      env,
      skipCliAuth: true,
    });
    assert.equal(oldBaseBlob.toString("utf8"), "export const v = 1;\n");
  });
});
