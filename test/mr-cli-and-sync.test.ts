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

describe("baton mr CLI, --tab/--mr flags, bootstrap, and local sync", () => {
  it("parses baton ui --tab/--mr and baton mr [url] arguments", () => {
    assert.deepEqual(
      parseUiArgs(["--tab", "__mr__", "--mr", "https://gitlab.example.com/a/b/-/merge_requests/1"]),
      {
        tab: "__mr__",
        mr: "https://gitlab.example.com/a/b/-/merge_requests/1",
      },
    );
    assert.deepEqual(parseUiArgs(["--tab", "mr"]), { tab: "__mr__" });
    assert.deepEqual(parseUiArgs(["--tab", "insights"]), { tab: "__insights__" });
    assert.deepEqual(parseUiArgs(["--tab", "settings"]), { tab: "__settings__" });
    assert.deepEqual(parseUiArgs(["--tab", "about"]), { tab: "__about__" });
    assert.throws(() => parseUiArgs(["--tab", "  "]), /--tab must not be empty/);
    assert.throws(() => parseUiArgs(["--mr", "  "]), /--mr must not be empty/);

    assert.deepEqual(parseMrArgs([]), { uiArgs: [] });
    assert.deepEqual(
      parseMrArgs([
        "https://github.com/owner/repo/pull/12",
        "--port",
        "4567",
        "--foreground",
      ]),
      {
        url: "https://github.com/owner/repo/pull/12",
        uiArgs: ["--port", "4567", "--foreground"],
      },
    );
    assert.throws(() => parseMrArgs(["not-a-mr-url"]), /Invalid MR\/PR URL/);
    assert.throws(
      () =>
        parseMrArgs([
          "https://github.com/a/b/pull/1",
          "https://github.com/a/b/pull/2",
        ]),
      /unknown argument/,
    );
  });

  it("injects initialMrUrl and activeTab into renderUiPage and serves them via baton mr / baton ui", async () => {
    const html = renderUiPage({
      token: "tok",
      version: "2.8.3",
      initialActiveTab: "__mr__",
      initialMrUrl: "https://gitlab.example.com/g/p/-/merge_requests/7",
    });
    assert.ok(html.includes(`"activeTab":"__mr__"`));
    assert.ok(html.includes(`"initialMrUrl":"https://gitlab.example.com/g/p/-/merge_requests/7"`));

    const { cwd, env } = isolatedEnv();
    let launchedUrl = "";
    let fetchPromise: Promise<string> | null = null;
    const stdoutLines: string[] = [];

    const code = await runMr(
      ["https://github.com/octocat/hello/pull/9", "--foreground"],
      {
        cwd,
        env,
        stdout: { write: (s) => stdoutLines.push(s) },
        idleGraceMs: 50,
        startupGraceMs: 2000,
        heartbeatIntervalMs: 0,
        launchAppWindow: (url) => {
          launchedUrl = url;
          fetchPromise = fetch(url).then(async (res) => {
            assert.equal(res.status, 200);
            const text = await res.text();
            const parsed = new URL(url);
            const esUrl = `${parsed.origin}/api/events?token=${encodeURIComponent(
              parsed.searchParams.get("token") || "",
            )}`;
            const ac = new AbortController();
            const sseRes = await fetch(esUrl, { signal: ac.signal });
            assert.equal(sseRes.status, 200);
            ac.abort();
            return text;
          });
          return {
            browser: "fake-browser",
            source: "option",
            args: [],
            userDataDir: cwd,
            child: { on: () => {}, removeListener: () => {}, unref: () => {} } as never,
          };
        },
      },
    );

    assert.equal(code, 0);
    assert.ok(launchedUrl.startsWith("http://127.0.0.1:"));
    const servedHtml = await fetchPromise!;
    assert.ok(servedHtml.includes(`"activeTab":"__mr__"`));
    assert.ok(servedHtml.includes(`"initialMrUrl":"https://github.com/octocat/hello/pull/9"`));
    assert.match(stdoutLines.join(""), /OpenBaton UI listening/);

    // Verify help output mentions baton mr and baton ui --tab/--mr
    const helpOut: string[] = [];
    const helpCode = await run(["help"], { stdout: { write: (s) => helpOut.push(s) } });
    assert.equal(helpCode, 0);
    assert.match(helpOut.join(""), /baton mr \[URL\]/);
    assert.match(helpOut.join(""), /--tab TAB.*--mr URL/);

    // Also verify runUi with --tab/--mr works
    let uiLaunchedHtml = "";
    const uiCode = await runUi(
      ["--tab", "__mr__", "--mr", "https://gitlab.example.com/a/b/-/merge_requests/3", "--foreground"],
      {
        cwd,
        env,
        stdout: { write: () => {} },
        idleGraceMs: 50,
        startupGraceMs: 2000,
        heartbeatIntervalMs: 0,
        launchAppWindow: (url) => {
          void fetch(url).then(async (r) => {
            uiLaunchedHtml = await r.text();
            const parsed = new URL(url);
            const ac = new AbortController();
            await fetch(`${parsed.origin}/api/events?token=${encodeURIComponent(parsed.searchParams.get("token") || "")}`, {
              signal: ac.signal,
            }).catch(() => {});
            ac.abort();
          });
          return {
            browser: "fake-browser",
            source: "option",
            args: [],
            userDataDir: cwd,
            child: { on: () => {}, removeListener: () => {}, unref: () => {} } as never,
          };
        },
      },
    );
    assert.equal(uiCode, 0);
    assert.ok(uiLaunchedHtml.includes(`"activeTab":"__mr__"`));
    assert.ok(uiLaunchedHtml.includes(`"initialMrUrl":"https://gitlab.example.com/a/b/-/merge_requests/3"`));
  });


  it("includes openbatonAuth login window & cookie bridge in OpenBatonApp.swift", () => {
    assert.ok(SWIFT_APP_SOURCE.includes('name: "openbatonAuth"'));
    assert.ok(SWIFT_APP_SOURCE.includes('message.frameInfo.securityOrigin.host == "127.0.0.1"'));
    assert.ok(SWIFT_APP_SOURCE.includes("WKWebsiteDataStore.default().httpCookieStore"));
    assert.ok(SWIFT_APP_SOURCE.includes("openbaton:auth-result"));
    assert.ok(SWIFT_APP_SOURCE.includes("createWebViewWith"));
    assert.ok(SWIFT_APP_SOURCE.includes("width: 1240, height: 800"));
    assert.ok(SWIFT_APP_SOURCE.includes("width: 900, height: 620"));
    assert.equal(SWIFT_APP_SOURCE.includes('doneButton.keyEquivalent = "\\r"'), false);
  });

  it("supports POST /api/pick-directory with auth, validation, cancelled, and picked path", async () => {
    const { cwd, env } = isolatedEnv();
    const calls: PickDirectoryRequest[] = [];
    let nextResult = { ok: true, cancelled: false, path: "/Users/dev/workspace/openbaton" };

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      pickDirectoryFn: (req) => {
        calls.push(req);
        return nextResult;
      },
    });
    openServers.push(ui);

    // Requires auth token
    const unauth = await fetch(`${ui.origin}/api/pick-directory`, { method: "POST" });
    assert.equal(unauth.status, 401);

    // Rejects wrong method
    const badMethod = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "GET",
      headers: { "X-Baton-Token": ui.token },
    });
    assert.equal(badMethod.status, 405);

    // Rejects invalid field type
    const badPrompt = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ prompt: 123 }),
    });
    assert.equal(badPrompt.status, 400);

    // Picks directory and forwards prompt + defaultPath
    const pickedRes = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ prompt: "Choose repo", defaultPath: "/Users/dev/workspace" }),
    });
    assert.equal(pickedRes.status, 200);
    assert.deepEqual(await pickedRes.json(), {
      ok: true,
      cancelled: false,
      path: "/Users/dev/workspace/openbaton",
    });
    assert.deepEqual(calls[0], { prompt: "Choose repo", defaultPath: "/Users/dev/workspace" });

    // Cancelled picker returns cancelled: true, path: null
    nextResult = { ok: true, cancelled: true, path: null };
    const cancelledRes = await fetch(`${ui.origin}/api/pick-directory`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({}),
    });
    assert.equal(cancelledRes.status, 200);
    assert.deepEqual(await cancelledRes.json(), { ok: true, cancelled: true, path: null });
  });

  it("inspects local repo alignment and executes confirmed git pull --rebase via POST /api/mr/local-sync (dirty 409, clean 200, conflict auto-abort 409)", async () => {
    const { cwd, env } = isolatedEnv();
    const runGitCmd = (dir: string, args: string[]): string => {
      const res = spawnSync("git", ["-C", dir, ...args], {
        env: {
          ...env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_AUTHOR_NAME: "Tester",
          GIT_AUTHOR_EMAIL: "tester@example.com",
          GIT_COMMITTER_NAME: "Tester",
          GIT_COMMITTER_EMAIL: "tester@example.com",
        },
        encoding: "utf8",
      });
      if (res.status !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
      }
      return res.stdout.trim();
    };

    const workspaceRoot = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-ws-"));
    const originBare = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-origin-"));
    const peerClone = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-peer-"));
    tempDirs.push(workspaceRoot, originBare, peerClone);

    const localRepo = path.join(workspaceRoot, "app");
    runGitCmd(originBare, ["init", "--bare", "-b", "main"]);

    // Seed initial main + feat/sync commit 1
    runGitCmd(peerClone, ["init", "-b", "main"]);
    runGitCmd(peerClone, ["remote", "add", "origin", originBare]);
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 1;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "base"]);
    const baseSha = runGitCmd(peerClone, ["rev-parse", "HEAD"]);
    runGitCmd(peerClone, ["push", "origin", "main"]);

    runGitCmd(peerClone, ["checkout", "-b", "feat/sync"]);
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 2;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "feat 1"]);
    const sha1 = runGitCmd(peerClone, ["rev-parse", "HEAD"]);
    runGitCmd(peerClone, ["push", "origin", "feat/sync"]);

    // Local repo checks out feat/sync at sha1
    fs.mkdirSync(localRepo, { recursive: true });
    runGitCmd(workspaceRoot, ["clone", originBare, "app"]);
    runGitCmd(localRepo, ["checkout", "feat/sync"]);

    // Peer pushes commit 2 (sha2) to origin feat/sync so localRepo is behind
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 2;\nexport const extra = 1;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "feat 2"]);
    const sha2 = runGitCmd(peerClone, ["rev-parse", "HEAD"]);
    runGitCmd(peerClone, ["push", "origin", "feat/sync"]);

    // Direct unit checks for inspectLocalRepoAlignment
    assert.equal(inspectLocalRepoAlignment({ repoDir: null }).state, "not_found");
    assert.equal(
      inspectLocalRepoAlignment({
        repoDir: localRepo,
        sourceBranch: "feat/sync",
        remoteHeadSha: sha1,
        env,
      }).state,
      "aligned",
    );
    assert.equal(
      inspectLocalRepoAlignment({
        repoDir: localRepo,
        sourceBranch: "feat/sync",
        remoteHeadSha: sha2,
        env,
      }).state,
      "behind_or_diverged",
    );
    assert.equal(
      inspectLocalRepoAlignment({
        repoDir: localRepo,
        sourceBranch: "other-branch",
        remoteHeadSha: sha2,
        env,
      }).state,
      "other_branch",
    );

    // Point localRepo origin to GitLab URL and use a PATH git shim to map fetch/pull URLs to file://originBare
    runGitCmd(localRepo, ["remote", "set-url", "origin", "https://gitlab.example.com/team/app.git"]);
    const realGitPath = spawnSync("which", ["git"], { encoding: "utf8" }).stdout.trim() || "/usr/bin/git";
    const shimBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-sync-gitshim-"));
    tempDirs.push(shimBinDir);
    const shimGit = path.join(shimBinDir, "git");
    fs.writeFileSync(
      shimGit,
      `#!${process.execPath}
const { spawnSync } = require("node:child_process");
let args = process.argv.slice(2);
if (args.includes("fetch") || args.includes("pull")) {
  args = [
    "-c",
    ${JSON.stringify(`url.file://${originBare}.insteadOf=https://gitlab.example.com/team/app.git`)},
    ...args,
  ];
}
const res = spawnSync(${JSON.stringify(realGitPath)}, args, { stdio: "inherit" });
process.exit(res.status ?? 1);
`,
      { mode: 0o755 },
    );
    const syncEnv: NodeJS.ProcessEnv = {
      ...env,
      PATH: `${shimBinDir}${path.delimiter}${env.PATH ?? process.env.PATH ?? ""}`,
    };

    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {},
        mr: {
          enabled: true,
          workspace_dirs: [workspaceRoot],
        },
      },
      { env: syncEnv },
    );

    const mrUrl = "https://gitlab.example.com/team/app/-/merge_requests/55";
    const fakeFetch: typeof fetch = (async (input: RequestInfo | URL) => {
      const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (u.endsWith("/merge_requests/55")) {
        return new Response(
          JSON.stringify({
            title: "feat: local sync",
            web_url: mrUrl,
            source_branch: "feat/sync",
            target_branch: "main",
            diff_refs: { base_sha: baseSha, head_sha: sha2 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    }) as typeof fetch;

    const ui = await startUiServer({
      cwd,
      env: syncEnv,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeFetch,
    });
    openServers.push(ui);

    // Load MR -> snapshot includes localRepoStatus: behind_or_diverged
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);
    const loadJson = (await loadRes.json()) as {
      snapshot: { localRepoStatus?: { state: string; localHeadSha?: string; remoteHeadSha?: string } };
    };
    assert.equal(loadJson.snapshot.localRepoStatus?.state, "behind_or_diverged");
    assert.equal(loadJson.snapshot.localRepoStatus?.localHeadSha, sha1);
    assert.equal(loadJson.snapshot.localRepoStatus?.remoteHeadSha, sha2);

    // Dirty working tree -> 409 { ok: false, dirty: true } without mutating repo
    fs.writeFileSync(path.join(localRepo, "untracked.tmp"), "dirty", "utf8");
    const dirtyRes = await fetch(`${ui.origin}/api/mr/local-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ canonicalUrl: mrUrl, action: "pull_rebase" }),
    });
    assert.equal(dirtyRes.status, 409);
    const dirtyJson = (await dirtyRes.json()) as { ok: boolean; dirty?: boolean; error?: string };
    assert.equal(dirtyJson.ok, false);
    assert.equal(dirtyJson.dirty, true);
    assert.equal(runGitCmd(localRepo, ["rev-parse", "HEAD"]), sha1);

    // Clean tree -> 200 { ok: true, localRepoStatus: { state: 'aligned' } }, cache invalidated
    fs.rmSync(path.join(localRepo, "untracked.tmp"));
    const syncOkRes = await fetch(`${ui.origin}/api/mr/local-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ canonicalUrl: mrUrl, action: "pull_rebase" }),
    });
    assert.equal(syncOkRes.status, 200);
    const syncOkJson = (await syncOkRes.json()) as {
      ok: boolean;
      localRepoStatus: { state: string; localHeadSha?: string };
    };
    assert.equal(syncOkJson.ok, true);
    assert.equal(syncOkJson.localRepoStatus.state, "aligned");
    assert.equal(syncOkJson.localRepoStatus.localHeadSha, sha2);
    assert.equal(runGitCmd(localRepo, ["rev-parse", "HEAD"]), sha2);
    assert.equal(getCachedMrSnapshot(mrUrl), null);

    // Conflicting commit on both sides -> 409 { ok: false, conflicted: true } and automatic rebase --abort
    fs.writeFileSync(path.join(peerClone, "app.ts"), "export const v = 999;\n", "utf8");
    runGitCmd(peerClone, ["add", "."]);
    runGitCmd(peerClone, ["commit", "-m", "remote conflict"]);
    runGitCmd(peerClone, ["push", "origin", "feat/sync"]);

    fs.writeFileSync(path.join(localRepo, "app.ts"), "export const v = 888;\n", "utf8");
    runGitCmd(localRepo, ["add", "."]);
    runGitCmd(localRepo, ["commit", "-m", "local conflict"]);
    const localConflictSha = runGitCmd(localRepo, ["rev-parse", "HEAD"]);

    const conflictRes = await fetch(`${ui.origin}/api/mr/local-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        canonicalUrl: mrUrl,
        action: "pull_rebase",
        sourceBranch: "feat/sync",
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictJson = (await conflictRes.json()) as {
      ok: boolean;
      conflicted?: boolean;
      error?: string;
    };
    assert.equal(conflictJson.ok, false);
    assert.equal(conflictJson.conflicted, true);
    // Rebase was aborted cleanly: no leftover rebase state, clean working tree, HEAD preserved
    assert.equal(runGitCmd(localRepo, ["rev-parse", "HEAD"]), localConflictSha);
    assert.equal(runGitCmd(localRepo, ["status", "--porcelain"]), "");
    const gitDir = runGitCmd(localRepo, ["rev-parse", "--git-dir"]);
    assert.equal(fs.existsSync(path.join(localRepo, gitDir, "rebase-merge")), false);
    assert.equal(fs.existsSync(path.join(localRepo, gitDir, "rebase-apply")), false);
  });

});
