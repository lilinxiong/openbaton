import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import {
  buildCookieHeader,
  fetchNoRedirect,
  MrAuthRequiredError,
  resolveHostAuth,
} from "../src/lib/mr/auth.js";
import {
  clearMrSnapshotCache,
  expandMrLfs,
  fetchFileBlob,
  getCachedMrSnapshot,
  invalidateMrCacheForHost,
  loadMrSnapshot,
} from "../src/lib/mr/export.js";
import {
  computeFileFingerprint,
  diffFileFingerprints,
} from "../src/lib/mr/fingerprint.js";
import {
  collectLocalGitDiff,
  findLocalRepo,
  isPureMoveFile,
  normalizeGitRemoteUrl,
  parseUnifiedDiff,
} from "../src/lib/mr/git-diff.js";
import {
  expandLfsFile,
  isLfsPointerPatch,
  MAX_LFS_BYTES,
  parseLfsPointerPatch,
} from "../src/lib/mr/lfs.js";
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
import { setHostCookies, setHostToken } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { parseMrUrl } from "../src/lib/mr/url.js";
import { fixtureAdapterEnv } from "./home.js";

const tempDirs: string[] = [];

function isolated() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-providers-"));
  tempDirs.push(root);
  const home = path.join(root, "home");
  const cwd = path.join(root, "cwd");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return {
    root,
    home,
    cwd,
    env: fixtureAdapterEnv({
      HOME: home,
      PATH: process.env.PATH ?? "",
      GITLAB_TOKEN: "",
      GITLAB_HOST: "",
      GITHUB_TOKEN: "",
      GH_TOKEN: "",
      GH_HOST: "",
    }),
  };
}

function runGitChecked(args: string[], cwd?: string): string {
  const res = spawnSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

afterEach(() => {
  clearMrSnapshotCache();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseMrUrl", () => {
  it("parses gitlab.com and self-hosted GitLab URLs with nested subgroups", () => {
    const parsed = parseMrUrl(
      "https://GitLab.SelfHosted.org:8443/org/team/sub/my-app/-/merge_requests/42/diffs?view=parallel#note_9",
    );
    assert.deepEqual(parsed, {
      platform: "gitlab",
      host: "gitlab.selfhosted.org:8443",
      origin: "https://gitlab.selfhosted.org:8443",
      projectPath: "org/team/sub/my-app",
      iid: 42,
      canonicalUrl: "https://gitlab.selfhosted.org:8443/org/team/sub/my-app/-/merge_requests/42",
      webUrl: "https://gitlab.selfhosted.org:8443/org/team/sub/my-app/-/merge_requests/42",
      loginUrl: "https://gitlab.selfhosted.org:8443/users/sign_in",
    });
  });

  it("parses github.com and GitHub Enterprise PR URLs and strips suffixes", () => {
    const gh = parseMrUrl("https://github.com/octocat/hello-world/pull/101/files?w=1#diff-abc");
    assert.deepEqual(gh, {
      platform: "github",
      host: "github.com",
      origin: "https://github.com",
      projectPath: "octocat/hello-world",
      iid: 101,
      canonicalUrl: "https://github.com/octocat/hello-world/pull/101",
      webUrl: "https://github.com/octocat/hello-world/pull/101",
      loginUrl: "https://github.com/login",
    });

    const ghe = parseMrUrl("http://ghe.internal.example/platform/core/pull/7/commits");
    assert.equal(ghe.platform, "github");
    assert.equal(ghe.canonicalUrl, "http://ghe.internal.example/platform/core/pull/7");
    assert.equal(ghe.loginUrl, "http://ghe.internal.example/login");
  });

  it("rejects non-http(s) URLs, embedded userinfo, and invalid paths", () => {
    assert.throws(() => parseMrUrl(""), /empty/);
    assert.throws(() => parseMrUrl("file:///tmp/repo/-/merge_requests/1"), /Unsupported URL scheme/);
    assert.throws(() => parseMrUrl("ssh://git@gitlab.com/a/b/-/merge_requests/1"), /Unsupported URL scheme/);
    assert.throws(() => parseMrUrl("https://user:pass@gitlab.com/a/b/-/merge_requests/1"), /userinfo/);
    assert.throws(() => parseMrUrl("https://token@github.com/a/b/pull/1"), /userinfo/);
    assert.throws(() => parseMrUrl("https://gitlab.com/a/../b/-/merge_requests/1"), /Invalid GitLab project path/);
    assert.throws(() => parseMrUrl("https://github.com/a/b/pull/0"), /Unrecognized/);
    assert.throws(() => parseMrUrl("https://gitlab.com/onlyone/-/merge_requests/5"), /Invalid GitLab project path/);
  });
});

describe("MR auth, cookies, and no-redirect fetch", () => {
  it("filters cookies by domain, path, expiry, and secure flag", () => {
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const header = buildCookieHeader(
      [
        { name: "root_sess", value: "v1", domain: "gitlab.example.com", path: "/" },
        { name: "api_sess", value: "v2", domain: ".example.com", path: "/api", expires: nowSec + 60 },
        { name: "prefix_trap", value: "bad", domain: "example.com", path: "/apiv4" },
        { name: "expired", value: "old", domain: "gitlab.example.com", path: "/", expires: nowSec - 1 },
        { name: "expired_ms", value: "oldms", domain: "gitlab.example.com", path: "/", expires: nowMs - 1000 },
        { name: "wrong_suffix", value: "bad", domain: "evil-gitlab.example.com", path: "/" },
        { name: "sec_only", value: "s", domain: "gitlab.example.com", path: "/", secure: true },
      ],
      "gitlab.example.com:8443",
      "/api/v4/projects",
      { nowMs },
    );
    // Longest path (/api) comes first, expired & non-matching excluded
    assert.equal(header, "api_sess=v2; root_sess=v1; sec_only=s");

    const httpOnlyHeader = buildCookieHeader(
      [{ name: "sec", value: "s", domain: "gitlab.example.com", path: "/", secure: true }],
      "gitlab.example.com",
      "/",
      { nowMs, isHttps: false },
    );
    assert.equal(httpOnlyHeader, "");
  });

  it("resolves auth in order: browser cookies -> host token -> env var -> CLI fallback", () => {
    const { home, env } = isolated();
    const host = "gitlab.example.com";

    // (d) CLI fallback when nothing else exists
    const cliAuth = resolveHostAuth(host, "gitlab", {
      homeDir: home,
      env,
      cliRunner: (cmd, args) => {
        assert.equal(cmd, "glab");
        assert.deepEqual(args, ["config", "get", "token", "--host", host]);
        return { status: 0, stdout: "glab-cli-token\n" };
      },
    });
    assert.equal(cliAuth.method, "cli-token");
    assert.equal(cliAuth.token, "glab-cli-token");

    // Platform isolation: GITHUB_TOKEN must NOT be used for gitlab
    const envWrongPlatform = { ...env, GITHUB_TOKEN: "ghp_wrong" };
    assert.equal(
      resolveHostAuth(host, "gitlab", { homeDir: home, env: envWrongPlatform, skipCli: true }).method,
      "none",
    );

    // (c) Matching platform env token
    const envRightPlatform = { ...env, GITLAB_TOKEN: "glpat-env-123" };
    const envAuth = resolveHostAuth(host, "gitlab", {
      homeDir: home,
      env: envRightPlatform,
      skipCli: true,
    });
    assert.equal(envAuth.method, "env-token");
    assert.equal(envAuth.token, "glpat-env-123");

    // (b) Stored host token overrides env token
    setHostToken(host, "glpat-stored-456", home);
    const tokenAuth = resolveHostAuth(host, "gitlab", {
      homeDir: home,
      env: envRightPlatform,
      skipCli: true,
    });
    assert.equal(tokenAuth.method, "host-token");
    assert.equal(tokenAuth.token, "glpat-stored-456");

    // (a) Browser cookies take top priority
    setHostCookies(
      host,
      [{ name: "_gitlab_session", value: "cookie-abc", domain: host, path: "/" }],
      { platform: "gitlab", homeDir: home },
    );
    const cookieAuth = resolveHostAuth(host, "gitlab", {
      homeDir: home,
      env: envRightPlatform,
      skipCli: true,
    });
    assert.equal(cookieAuth.method, "browser-cookies");
    assert.equal(cookieAuth.cookies?.length, 1);

    // GitHub CLI fallback check + safe failure when CLI throws/missing
    const ghCliAuth = resolveHostAuth("ghe.example.org", "github", {
      homeDir: home,
      env,
      cliRunner: (cmd, args) => {
        assert.equal(cmd, "gh");
        assert.deepEqual(args, ["auth", "token", "--hostname", "ghe.example.org"]);
        return { status: 0, stdout: "gho_cli_token\n" };
      },
    });
    assert.equal(ghCliAuth.method, "cli-token");
    assert.equal(ghCliAuth.token, "gho_cli_token");

    const safeFail = resolveHostAuth("ghe.example.org", "github", {
      homeDir: home,
      env: { ...env, PATH: "" },
    });
    assert.equal(safeFail.method, "none");
  });

  it("never follows redirects and throws MrAuthRequiredError on 401/403 or login redirect", async () => {
    let seenRedirectMode: RequestRedirect | undefined;
    await assert.rejects(
      () =>
        fetchNoRedirect("https://gitlab.example.com/api/v4/projects/a%2Fb/merge_requests/1", {
          platform: "gitlab",
          canonicalUrl: "https://gitlab.example.com/a/b/-/merge_requests/1",
          fetchImpl: async (_input, init) => {
            seenRedirectMode = init?.redirect;
            return new Response("", {
              status: 302,
              headers: { location: "https://gitlab.example.com/users/sign_in" },
            });
          },
        }),
      (err: unknown) =>
        err instanceof MrAuthRequiredError &&
        err.host === "gitlab.example.com" &&
        err.platform === "gitlab" &&
        err.loginUrl === "https://gitlab.example.com/users/sign_in" &&
        err.canonicalUrl === "https://gitlab.example.com/a/b/-/merge_requests/1",
    );
    assert.equal(seenRedirectMode, "manual");

    await assert.rejects(
      () =>
        fetchNoRedirect("https://github.com/org/repo/pull/5", {
          platform: "github",
          canonicalUrl: "https://github.com/org/repo/pull/5",
          fetchImpl: async () => new Response("Forbidden", { status: 403 }),
        }),
      (err: unknown) =>
        err instanceof MrAuthRequiredError &&
        err.loginUrl === "https://github.com/login" &&
        err.status === 403,
    );

    await assert.rejects(
      () =>
        fetchNoRedirect("https://github.com/org/repo/pull/5", {
          platform: "github",
          fetchImpl: async () =>
            new Response("", {
              status: 301,
              headers: { location: "https://evil.example.net/steal" },
            }),
        }),
      /Refused HTTP 301 redirect/,
    );
  });
});

describe("fingerprinting", () => {
  it("computes SHA-256 fingerprints and diffs incremental file changes", () => {
    const url = "https://gitlab.example.com/a/b/-/merge_requests/10";
    const fileA: MrFileDiff = {
      path: "src/a.ts",
      oldPath: "src/a.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1 +1 @@\n-old\n+new",
    };
    const expected = crypto
      .createHash("sha256")
      .update(JSON.stringify([url, "src/a.ts", "src/a.ts", "M", "@@ -1 +1 @@\n-old\n+new"]))
      .digest("hex");
    assert.equal(computeFileFingerprint(url, fileA), expected);

    const prev = [
      { ...fileA, fingerprint: expected },
      { path: "src/mod.ts", oldPath: "src/mod.ts", status: "M", plus: 1, minus: 0, patch: "p1" },
      { path: "src/del.ts", oldPath: "src/del.ts", status: "D", plus: 0, minus: 2, patch: "p2" },
    ];
    const next = [
      { ...fileA },
      { path: "src/mod.ts", oldPath: "src/mod.ts", status: "M", plus: 2, minus: 0, patch: "p1-changed" },
      { path: "src/add.ts", oldPath: "src/add.ts", status: "A", plus: 5, minus: 0, patch: "p3" },
    ];
    assert.deepEqual(diffFileFingerprints(prev, next, url), {
      unchanged: ["src/a.ts"],
      modified: ["src/mod.ts"],
      added: ["src/add.ts"],
      removed: ["src/del.ts"],
    });
  });
});

describe("local git discovery, exact diff, bare-repo fallback, and LFS", () => {
  it("normalizes git remotes and discovers matching local repos", () => {
    assert.deepEqual(normalizeGitRemoteUrl("git@gitlab.example.com:team/sub/repo.git"), {
      host: "gitlab.example.com",
      hostname: "gitlab.example.com",
      projectPath: "team/sub/repo",
    });
    assert.deepEqual(normalizeGitRemoteUrl("ssh://git@ghe.internal:2222/org/app.git"), {
      host: "ghe.internal:2222",
      hostname: "ghe.internal",
      projectPath: "org/app",
    });

    const { root, home, env } = isolated();
    const ws = path.join(home, "work");
    const repoDir = path.join(ws, "nested", "my-repo");
    fs.mkdirSync(repoDir, { recursive: true });
    runGitChecked(["init"], repoDir);
    runGitChecked(["remote", "add", "origin", "https://gitlab.example.com/team/sub/my-repo.git"], repoDir);

    const found = findLocalRepo("gitlab.example.com", "team/sub/my-repo", ["~/work"], undefined, { env });
    assert.equal(found, repoDir);

    const foundViaCwd = findLocalRepo("gitlab.example.com", "team/sub/my-repo", [], path.join(ws, "nested"), { env });
    assert.equal(foundViaCwd, repoDir);

    assert.equal(findLocalRepo("gitlab.example.com", "other/repo", [root], undefined, { env }), null);
  });

  it("ranks multiple workspace_dirs matches to prefer checkout aligned with sourceBranch and headSha", () => {
    const { root, env } = isolated();
    const upstream = path.join(root, "upstream.git");
    const ws1 = path.join(root, "ws-1");
    const ws2 = path.join(root, "ws-2");
    const repo1 = path.join(ws1, "app");
    const repo2 = path.join(ws2, "app");
    fs.mkdirSync(ws1, { recursive: true });
    fs.mkdirSync(ws2, { recursive: true });

    runGitChecked(["init", "--bare", upstream]);
    runGitChecked(["clone", upstream, repo1]);
    fs.writeFileSync(path.join(repo1, "file.txt"), "base\n", "utf8");
    runGitChecked(["add", "."], repo1);
    runGitChecked(["commit", "-m", "base"], repo1);
    runGitChecked(["branch", "-M", "main"], repo1);
    runGitChecked(["push", "-u", "origin", "main"], repo1);
    runGitChecked(["remote", "set-url", "origin", "https://gitlab.example.com/team/app.git"], repo1);

    runGitChecked(["clone", upstream, repo2]);
    runGitChecked(["checkout", "-b", "feat/mr-target"], repo2);
    fs.writeFileSync(path.join(repo2, "file.txt"), "feature\n", "utf8");
    runGitChecked(["add", "."], repo2);
    runGitChecked(["commit", "-m", "feat"], repo2);
    const headSha = runGitChecked(["rev-parse", "HEAD"], repo2);
    runGitChecked(["remote", "set-url", "origin", "https://gitlab.example.com/team/app.git"], repo2);

    // Without branch/SHA hints, scan order returns ws-1
    assert.equal(
      findLocalRepo("gitlab.example.com", "team/app", [ws1, ws2], undefined, { env }),
      repo1,
    );

    // With branch + headSha hints, prefers ws-2 checkout aligned with the MR
    assert.equal(
      findLocalRepo("gitlab.example.com", "team/app", [ws1, ws2], undefined, {
        env,
        sourceBranch: "feat/mr-target",
        headSha,
      }),
      repo2,
    );

    // When neither is on sourceBranch, prefers checkout whose HEAD matches headSha
    runGitChecked(["checkout", "--detach", headSha], repo2);
    assert.equal(
      findLocalRepo("gitlab.example.com", "team/app", [ws1, ws2], undefined, {
        env,
        sourceBranch: "other-branch",
        headSha,
      }),
      repo2,
    );
  });

  it("collects exact diff including pure moves, typechange T->M, LFS pointers, and bare-repo fetch fallback", async () => {
    const { root } = isolated();
    const upstream = path.join(root, "upstream.git");
    const work = path.join(root, "work");
    const localClone = path.join(root, "local-clone");

    runGitChecked(["init", "--bare", upstream]);
    runGitChecked(["clone", upstream, work]);

    const oldLfsContent = "alpha\nbeta\ngamma\n";
    const newLfsContent = "alpha\nbeta-edited\ngamma\ndelta\n";
    const oldLfsSha = crypto.createHash("sha256").update(oldLfsContent).digest("hex");
    const newLfsSha = crypto.createHash("sha256").update(newLfsContent).digest("hex");

    const oldPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${oldLfsSha}\nsize ${Buffer.byteLength(oldLfsContent)}\n`;
    const newPointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${newLfsSha}\nsize ${Buffer.byteLength(newLfsContent)}\n`;

    fs.writeFileSync(path.join(work, "keep.txt"), "hello\nworld\n");
    fs.writeFileSync(path.join(work, "move.txt"), "unchanged content\nline 2\n");
    fs.writeFileSync(path.join(work, "type.txt"), "regular file\n");
    fs.writeFileSync(path.join(work, "data.lfs"), oldPointer);
    runGitChecked(["add", "."], work);
    runGitChecked(["commit", "-m", "base"], work);
    const baseSha = runGitChecked(["rev-parse", "HEAD"], work);
    runGitChecked(["push", "origin", "HEAD:main"], work);

    // Clone into localClone BEFORE adding head commit, so headSha is missing locally!
    runGitChecked(["clone", upstream, localClone]);

    // Now create head commit in work & push to upstream (headSha not in localClone)
    fs.writeFileSync(path.join(work, "keep.txt"), "hello\nupdated\n");
    fs.writeFileSync(path.join(work, "added.txt"), "brand new\n");
    fs.renameSync(path.join(work, "move.txt"), path.join(work, "moved.txt"));
    fs.unlinkSync(path.join(work, "type.txt"));
    fs.symlinkSync("moved.txt", path.join(work, "type.txt"));
    fs.writeFileSync(path.join(work, "data.lfs"), newPointer);
    runGitChecked(["add", "-A"], work);
    runGitChecked(["commit", "-m", "head"], work);
    const headSha = runGitChecked(["rev-parse", "HEAD"], work);
    runGitChecked(["push", "origin", "HEAD:refs/merge-requests/12/head"], work);

    // Direct diff on `work` (both SHAs present locally)
    const direct = collectLocalGitDiff(work, "gitlab.example.com", "a/b", baseSha, headSha);
    assert.equal(direct.usedTempBareRepo, false);

    const byPath = new Map(direct.files.map((f) => [f.path, f]));
    assert.equal(byPath.get("added.txt")?.status, "A");
    assert.equal(byPath.get("keep.txt")?.status, "M");
    assert.equal(byPath.get("moved.txt")?.status, "R");
    assert.equal(byPath.get("moved.txt")?.oldPath, "move.txt");
    assert.equal(isPureMoveFile(byPath.get("moved.txt")!), true);
    assert.equal(byPath.get("type.txt")?.status, "M");
    assert.match(byPath.get("type.txt")!.patch, /deleted file mode/);
    assert.match(byPath.get("type.txt")!.patch, /new file mode 120000/);
    assert.equal(byPath.get("data.lfs")?.isLfsPointer, true);

    // Bare-repo fallback on `localClone` (missing headSha locally)
    const fetched = collectLocalGitDiff(localClone, "gitlab.example.com", "a/b", baseSha, headSha, {
      fallbackRefs: ["refs/merge-requests/12/head"],
    });
    assert.equal(fetched.usedTempBareRepo, true);
    assert.equal(fetched.files.length, direct.files.length);

    // Expand LFS file using local media dir for old object and remote fallback for new object
    const gitCommonDir = runGitChecked(["rev-parse", "--git-common-dir"], work);
    const lfsObjDir = path.join(work, gitCommonDir, "lfs", "objects", oldLfsSha.slice(0, 2), oldLfsSha.slice(2, 4));
    fs.mkdirSync(lfsObjDir, { recursive: true });
    fs.writeFileSync(path.join(lfsObjDir, oldLfsSha), oldLfsContent);

    const expanded = await expandLfsFile({
      repoDir: work,
      baseSha,
      headSha,
      file: byPath.get("data.lfs")!,
      fetchRemoteRaw: async (sha) => {
        assert.equal(sha, headSha);
        return Buffer.from(newLfsContent, "utf8");
      },
    });
    assert.equal(expanded.lfs, "expanded");
    assert.equal(expanded.plus, 2);
    assert.equal(expanded.minus, 1);
    assert.match(expanded.patch, /\+beta-edited/);
    assert.match(expanded.patch, /\+delta/);
  });

  it("validates LFS pointers strictly and rejects oversized, corrupt, or binary LFS blobs", async () => {
    const validSha = "a".repeat(64);
    const oversizedPatch = [
      "diff --git a/big.txt b/big.txt",
      "--- /dev/null",
      "+++ b/big.txt",
      "@@ -0,0 +1,3 @@",
      "+version https://git-lfs.github.com/spec/v1",
      `+oid sha256:${validSha}`,
      `+size ${MAX_LFS_BYTES + 1}`,
    ].join("\n");
    assert.equal(parseLfsPointerPatch(oversizedPatch), null);
    assert.equal(isLfsPointerPatch(oversizedPatch), false);

    assert.equal(
      parseLfsPointerPatch("@@ -1 +1 @@\n-not lfs\n+also not lfs"),
      null,
    );

    const content = "hello\x00world";
    const binSha = crypto.createHash("sha256").update(content).digest("hex");
    const binFile: MrFileDiff = {
      path: "bin.dat",
      oldPath: "bin.dat",
      status: "A",
      plus: 3,
      minus: 0,
      patch: [
        "@@ -0,0 +1,3 @@",
        "+version https://git-lfs.github.com/spec/v1",
        `+oid sha256:${binSha}`,
        `+size ${Buffer.byteLength(content)}`,
      ].join("\n"),
    };
    await assert.rejects(
      () =>
        expandLfsFile({
          baseSha: "111",
          headSha: "222",
          file: binFile,
          fetchRemoteRaw: async () => Buffer.from(content),
        }),
      /binary|NUL/,
    );

    await assert.rejects(
      () =>
        expandLfsFile({
          baseSha: "111",
          headSha: "222",
          file: binFile,
          fetchRemoteRaw: async () => Buffer.from("short"),
        }),
      /size mismatch/,
    );

    await assert.rejects(
      () =>
        expandLfsFile({
          baseSha: "111",
          headSha: "222",
          file: binFile,
          fetchRemoteRaw: async () => Buffer.from("wrong-bytes"),
        }),
      /SHA-256 mismatch/,
    );

    const invalidUtf8 = Buffer.from([0xff, 0xfe, 0xfd]);
    const utf8Sha = crypto.createHash("sha256").update(invalidUtf8).digest("hex");
    await assert.rejects(
      () =>
        expandLfsFile({
          baseSha: "111",
          headSha: "222",
          file: {
            ...binFile,
            patch: [
              "@@ -0,0 +1,3 @@",
              "+version https://git-lfs.github.com/spec/v1",
              `+oid sha256:${utf8Sha}`,
              `+size ${invalidUtf8.byteLength}`,
            ].join("\n"),
          },
          fetchRemoteRaw: async () => invalidUtf8,
        }),
      /not valid UTF-8/,
    );
  });
});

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
});
