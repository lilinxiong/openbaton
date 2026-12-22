import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "bun:test";
import { readmeNotes } from "../src/lib/mr/git/review-init.js";
import { createGitProgressParser, runGit, type GitProgress } from "../src/lib/mr/git/exec.js";
import { requestMrRepositoryPreparation, type MrPreparationStatus } from "../src/lib/mr/git/repo-preparation.js";
import { setCachedMrSnapshot, type SnapshotCacheEntry } from "../src/lib/mr/export/snapshot-cache.js";

const host = "preparation.example.test";
const url = `https://${host}/group/project/-/merge_requests/1`;

function cached(head: string): SnapshotCacheEntry {
  return {
    snapshot: {
      url, canonicalUrl: url, host, platform: "gitlab", projectPath: "group/project", iid: 1,
      title: "Test", webUrl: url, base: { sha: head }, head: { sha: head, ref: "feature" },
      files: [], fetchedAt: Date.now(), source: "remote-api",
    },
    auth: { host, platform: "gitlab", method: "host-token", token: "fixture" },
    repoDir: null, origin: `https://${host}`, loginUrl: `https://${host}/users/sign_in`, cachedAt: Date.now(),
  };
}

async function waitForJob(poll: () => MrPreparationStatus): Promise<MrPreparationStatus> {
  for (let i = 0; i < 400; i++) {
    const status = poll();
    if (status.state !== "preparing") return status;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for preparation fixture");
}

it("clones the SSH MR in the configured workspace and updates the cached repository", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-preparation-"));
  try {
    const workspace = path.join(root, "workspace");
    const origin = path.join(root, "origin");
    fs.mkdirSync(origin);
    const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: `git@${host}:group/project.git` };
    const git = (...args: string[]) => {
      const result = runGit(["-C", origin, ...args], { env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "user.email", "fixture@example.test");
    git("config", "user.name", "Fixture");
    fs.writeFileSync(path.join(origin, "file.txt"), "fixture\n");
    git("add", ".");
    git("commit", "-m", "fixture");
    git("switch", "-c", "feature");
    git("update-ref", "refs/merge-requests/1/head", "HEAD");
    const sha = git("rev-parse", "HEAD");
    git("switch", "main");
    const entry = cached(sha);
    setCachedMrSnapshot(url, entry);
    const poll = () => requestMrRepositoryPreparation(entry, [workspace], env);
    assert.deepEqual(poll(), { state: "preparing", stage: "discover" });
    assert.equal(poll().state, "preparing");
    const result = await waitForJob(poll);
    assert.equal(result.state, "ready", result.error);
    assert.equal(result.stage, "done");
    assert.equal(result.percent, undefined);
    assert.equal(result.progressKind, undefined);
    assert.equal(result.localRepoStatus?.localHeadSha, sha);
    assert.equal(entry.repoDir, path.join(workspace, "project"));
    assert.equal(fs.readFileSync(path.join(entry.repoDir!, "file.txt"), "utf8"), "fixture\n");
    assert.deepEqual(fs.readdirSync(workspace), ["project"]);
    // Keep discovery independent of the SSH insteadOf transport used by this fixture.
    assert.equal(runGit(["-C", entry.repoDir!, "remote", "set-url", "origin",
      `https://${host}/group/project.git`], { env }).status, 0);
    const hookDirectory = path.join(root, "hooks");
    const hookMarker = path.join(root, "hook-ran");
    fs.mkdirSync(hookDirectory);
    for (const hook of ["post-checkout", "pre-rebase"]) {
      fs.writeFileSync(path.join(hookDirectory, hook), '#!/bin/sh\nprintf ran > "$BATON_TEST_HOOK_MARKER"\n', { mode: 0o700 });
    }
    const hookEnv = { ...env, BATON_TEST_HOOK_MARKER: hookMarker };
    const checkoutGit = (...args: string[]) => runGit(["-C", entry.repoDir!, ...args], { env: hookEnv });
    assert.equal(checkoutGit("config", "core.hooksPath", hookDirectory).status, 0);
    assert.equal(checkoutGit("switch", "feature").status, 0);
    assert.equal(fs.readFileSync(hookMarker, "utf8"), "ran");
    fs.unlinkSync(hookMarker);
    git("switch", "feature");
    fs.writeFileSync(path.join(origin, "README.md"), "# Repo\n## Setup\nmake init\n## Other\nignored");
    git("add", ".");
    git("commit", "-m", "new revision");
    git("update-ref", "refs/merge-requests/1/head", "HEAD");
    const updated = cached(git("rev-parse", "HEAD"));
    setCachedMrSnapshot(url, updated);
    const next = await waitForJob(() => requestMrRepositoryPreparation(updated, [workspace], hookEnv));
    assert.equal(next.state, "ready", next.error);
    assert.equal(next.localRepoStatus?.localHeadSha, updated.snapshot.head.sha);
    assert.deepEqual(next.notes, ["README.md\n# Repo\n## Setup\nmake init\n## Other\nignored"]);
    assert.equal(entry.repoDir, updated.repoDir);
    assert.equal(fs.existsSync(hookMarker), false);
    assert.equal(checkoutGit("config", "--local", "--get", "core.hooksPath").stdout.trim(), hookDirectory);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("disables repository preparation without a configured workspace or authenticated host", () => {
  const entry = cached("a".repeat(40));
  assert.equal(requestMrRepositoryPreparation(entry, []).state, "disabled");
  entry.auth.method = "none";
  assert.equal(requestMrRepositoryPreparation(entry, ["/tmp"]).state, "disabled");
});

it("preserves a dirty repository in the configured workspace", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-preparation-dirty-"));
  try {
    const repo = path.join(root, "project");
    fs.mkdirSync(repo);
    const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args: string[]) => {
      const result = runGit(["-C", repo, ...args], { env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
    git("remote", "add", "origin", `git@${host}:group/project.git`);
    fs.writeFileSync(path.join(repo, "file.txt"), "committed\n");
    git("add", ".");
    git("commit", "-m", "fixture");
    const sha = git("rev-parse", "HEAD");
    fs.writeFileSync(path.join(repo, "file.txt"), "local edits\n");
    const entry = cached(sha);
    setCachedMrSnapshot(url, entry);
    const result = await waitForJob(() => requestMrRepositoryPreparation(entry, [root], env));
    assert.equal(result.state, "error");
    assert.match(result.error!, /uncommitted changes/);
    assert.equal(git("branch", "--show-current"), "main");
    assert.equal(git("rev-parse", "HEAD"), sha);
    assert.equal(fs.readFileSync(path.join(repo, "file.txt"), "utf8"), "local edits\n");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("revalidates the head before reusing a remote-first diff", async () => {
  const { loadMrSnapshot, invalidateMrSnapshotCache } = await import("../src/lib/mr/export.js");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-remote-first-"));
  const target = url + "2";
  let head = "a".repeat(40);
  let diffs = 0;
  const load = () => loadMrSnapshot(target, {
    cwd: root, env: { HOME: root }, auth: cached(head).auth, remoteFirst: true, persist: false,
    fetchImpl: async (input) => {
      if (String(input).includes("/diffs")) {
        diffs++;
        return Response.json([{ old_path: "a", new_path: "a", diff: "@@ -1 +1 @@\n-a\n+b" }]);
      }
      return Response.json({ title: "MR", web_url: target, source_branch: "feature",
        target_branch: "main", diff_refs: { base_sha: "b".repeat(40), head_sha: head } });
    },
  });
  try {
    assert.equal((await load()).fromCache, false);
    assert.equal((await load()).fromCache, true);
    head = "c".repeat(40);
    assert.equal((await load()).snapshot.head.sha, head);
    assert.equal(diffs, 2);
  } finally {
    invalidateMrSnapshotCache(target);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("checks out a fork MR named like the clone's default branch without tracking the target branch", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-preparation-fork-"));
  try {
    const workspace = path.join(root, "workspace");
    const origin = path.join(root, "origin");
    fs.mkdirSync(origin);
    const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`, GIT_CONFIG_VALUE_0: `git@${host}:group/project.git` };
    const git = (...args: string[]) => {
      const result = runGit(["-C", origin, ...args], { env });
      assert.equal(result.status, 0, result.stderr);
      return result.stdout.trim();
    };
    git("init", "-b", "main");
    git("config", "user.email", "fixture@example.test");
    git("config", "user.name", "Fixture");
    fs.writeFileSync(path.join(origin, "file.txt"), "base\n");
    git("add", ".");
    git("commit", "-m", "base");
    git("switch", "-c", "fork-head");
    fs.writeFileSync(path.join(origin, "file.txt"), "fork\n");
    git("commit", "-am", "fork change");
    git("update-ref", "refs/merge-requests/1/head", "HEAD");
    const sha = git("rev-parse", "HEAD");
    git("switch", "main");
    git("branch", "-D", "fork-head");
    fs.writeFileSync(path.join(origin, "file.txt"), "target\n");
    git("commit", "-am", "divergent target change");
    const entry = cached(sha);
    entry.snapshot.head.ref = "main";
    setCachedMrSnapshot(url, entry);
    const result = await waitForJob(() => requestMrRepositoryPreparation(entry, [workspace], env));
    assert.equal(result.state, "ready", result.error);
    assert.equal(result.localRepoStatus?.localHeadSha, sha);
    assert.equal(result.localRepoStatus?.currentBranch, "main");
    assert.equal(fs.readFileSync(path.join(entry.repoDir!, "file.txt"), "utf8"), "fork\n");
    const upstream = runGit(["-C", entry.repoDir!, "rev-parse", "--abbrev-ref", "main@{upstream}"], { env });
    assert.notEqual(upstream.status, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it("parses numeric progress across chunk boundaries without forwarding raw Git output", () => {
  const progress: GitProgress[] = [];
  const parse = createGitProgressParser(value => progress.push(value));
  parse("remote: private metadata\nReceiving obj");
  parse("ects: 12% (12/100)\rReceiving objects: 100% (100/100)\rResolving deltas: ");
  parse("40% (4/10)\nUpdating files: 111% (invalid)\rUpdating files: 70% (7/10)\r");
  parse("Downloading LFS objects: 33% (1/3)\nsecret token 100%\nChecking out files: 100% (10/10)\n");
  assert.deepEqual(progress, [
    { percent: 12, progressKind: "receiving" },
    { percent: 100, progressKind: "receiving" },
    { percent: 40, progressKind: "resolving" },
    { percent: 70, progressKind: "checkout" },
    { percent: 33, progressKind: "lfs" },
    { percent: 100, progressKind: "checkout" },
  ]);
});


it("preserves README text without setup headings and bounds large documents at valid UTF-8 boundaries", () => {
  const raw = "A plain-text README\nInstructions follow.\n";
  assert.deepEqual(readmeNotes("README.txt", raw), ["README.txt\n" + raw]);
  const long = "a".repeat(128 * 1024 - 1) + "中" + "more content";
  const [note] = readmeNotes("README.md", long);
  assert.equal(note, "README.md\n" + "a".repeat(128 * 1024 - 1) + "\n\n[README truncated at 128 KiB]");
});
