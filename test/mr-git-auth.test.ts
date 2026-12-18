import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import {
  buildCookieHeader,
  fetchNoRedirect,
  MrAuthRequiredError,
  resolveHostAuth,
} from "../src/lib/mr/auth.js";
import {
  computeFileFingerprint,
  diffFileFingerprints,
} from "../src/lib/mr/fingerprint.js";
import {
  collectLocalGitDiff,
  findLocalRepo,
  isPureMoveFile,
  normalizeGitRemoteUrl,
} from "../src/lib/mr/git-diff.js";
import {
  expandLfsFile,
  isLfsPointerPatch,
  MAX_LFS_BYTES,
  parseLfsPointerPatch,
} from "../src/lib/mr/lfs.js";
import { setHostCookies, setHostToken } from "../src/lib/mr/secrets.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { parseMrUrl } from "../src/lib/mr/url.js";
import { registerMrProvidersCleanup, runGitChecked } from "./helpers/batch-b-mr-providers.js";

const { isolated } = registerMrProvidersCleanup();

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

  it("resolves git merge-base for divergent GitHub PRs locally and via temp bare repo deepening", () => {
    const { root } = isolated();
    const upstream = path.join(root, "gh-upstream.git");
    const work = path.join(root, "gh-work");
    const localClone = path.join(root, "gh-local-clone");

    runGitChecked(["init", "--bare", upstream]);
    runGitChecked(["clone", upstream, work]);

    fs.writeFileSync(path.join(work, "shared.txt"), "base-v1\n");
    fs.writeFileSync(path.join(work, "keep.txt"), "keep-v1\n");
    runGitChecked(["add", "."], work);
    runGitChecked(["commit", "-m", "fork point"], work);
    const mergeBaseSha = runGitChecked(["rev-parse", "HEAD"], work);
    runGitChecked(["branch", "-M", "main"], work);
    runGitChecked(["push", "-u", "origin", "main"], work);

    // Clone before main and PR diverge so localClone lacks both targetTipSha and headSha
    runGitChecked(["clone", upstream, localClone]);

    // Advance target branch (main) past fork point
    fs.writeFileSync(path.join(work, "target-only.txt"), "added on main\n");
    fs.writeFileSync(path.join(work, "shared.txt"), "main-v2\n");
    runGitChecked(["add", "."], work);
    runGitChecked(["commit", "-m", "target branch advance"], work);
    const targetTipSha = runGitChecked(["rev-parse", "HEAD"], work);
    runGitChecked(["push", "origin", "main"], work);

    // Branch PR off fork point (mergeBaseSha) without merging targetTipSha
    runGitChecked(["checkout", "-b", "feat/pr", mergeBaseSha], work);
    fs.writeFileSync(path.join(work, "keep.txt"), "keep-pr\n");
    fs.writeFileSync(path.join(work, "pr-only.txt"), "added in pr\n");
    runGitChecked(["add", "."], work);
    runGitChecked(["commit", "-m", "pr commit"], work);
    const headSha = runGitChecked(["rev-parse", "HEAD"], work);
    runGitChecked(["push", "origin", `${headSha}:refs/pull/42/head`], work);

    // Direct local diff must compare mergeBase..headSha and never emit target-only reversions
    const direct = collectLocalGitDiff(work, "github.com", "org/repo", targetTipSha, headSha, {
      platform: "github",
    });
    assert.equal(direct.usedTempBareRepo, false);
    assert.equal(direct.resolvedBaseSha, mergeBaseSha);
    const directPaths = direct.files.map((f) => `${f.status}:${f.path}`).sort();
    assert.deepEqual(directPaths, ["A:pr-only.txt", "M:keep.txt"]);

    // Temp bare repo fallback must deepen beyond --depth=1 so merge-base resolves cleanly
    const fetched = collectLocalGitDiff(
      localClone,
      "github.com",
      "org/repo",
      targetTipSha,
      headSha,
      {
        platform: "github",
        fallbackRefs: ["refs/pull/42/head"],
        targetBranch: "main",
      },
    );
    assert.equal(fetched.usedTempBareRepo, true);
    assert.equal(fetched.resolvedBaseSha, mergeBaseSha);
    const fetchedPaths = fetched.files.map((f) => `${f.status}:${f.path}`).sort();
    assert.deepEqual(fetchedPaths, ["A:pr-only.txt", "M:keep.txt"]);
  });
});
