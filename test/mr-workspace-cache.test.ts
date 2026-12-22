import fs from "node:fs";
import path from "node:path";
import { expect, test } from "bun:test";
import { clearMrSnapshotCache, loadMrSnapshot } from "../src/lib/mr/export.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { runGit } from "../src/lib/mr/git/exec.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { registerMrProvidersCleanup } from "./helpers/batch-b-mr-providers.js";

const { isolated } = registerMrProvidersCleanup();

test("reopening the same revisions retains the persisted exact diff instead of replacing it with a partial preview", async () => {
  const { env, cwd } = isolated();
  const canonicalUrl = "https://gitlab.example.com/a/b/-/merge_requests/47";
  const store = await openMrStore({ env });
  const headSha = "a".repeat(40);
  const baseSha = "b".repeat(40);
  try {
    store.saveFileIndex({ canonicalUrl, headSha, baseSha, files: [{
      path: "feature.ts", oldPath: "feature.ts", status: "M", plus: 1, minus: 1,
      patch: "@@ -1 +1 @@\n-a\n+b",
    }] });
    const calls: string[] = [];
    const result = await loadMrSnapshot(canonicalUrl, {
      remoteFirst: true, env, cwd, store,
      auth: { host: "gitlab.example.com", platform: "gitlab", method: "host-token", token: "fixture" },
      fetchImpl: async input => {
        calls.push(String(input));
        return Response.json({ title: "test", web_url: canonicalUrl, source_branch: "feature",
          target_branch: "main", diff_refs: { head_sha: headSha, base_sha: baseSha } });
      },
    });
    expect(calls).toHaveLength(1);
    expect(result.fromCache).toBe(true);
    expect(result.snapshot.files[0].path).toBe("feature.ts");
    expect(result.refreshStats?.unchangedCount).toBe(1);
  } finally { store.close(); }
});


test("reopening a GitHub PR preserves the exact merge-base diff and review state across memory, SQLite and legacy indexes", async () => {
  const { env: isolatedEnv, cwd } = isolated();
  const env = { ...isolatedEnv, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const host = "github.com";
  const canonicalUrl = `https://${host}/a/b/pull/47`;
  const git = (...args: string[]) => {
    const result = runGit(["-C", cwd, ...args], { env });
    expect(result.status).toBe(0);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  git("remote", "add", "origin", `https://${host}/a/b.git`);
  fs.writeFileSync(path.join(cwd, "feature.ts"), "common\n");
  git("add", ".");
  git("commit", "-m", "fork point");
  const mergeBase = git("rev-parse", "HEAD");
  git("switch", "-c", "feature");
  fs.writeFileSync(path.join(cwd, "feature.ts"), "PR exact\n");
  git("commit", "-am", "PR change");
  const headSha = git("rev-parse", "HEAD");
  git("switch", "main");
  fs.writeFileSync(path.join(cwd, "feature.ts"), "target advanced\n");
  git("commit", "-am", "advance target");
  const targetSha = git("rev-parse", "HEAD");
  const store = await openMrStore({ env });
  let providerBase = targetSha;
  let metadataCalls = 0;
  let filesCalls = 0;
  const options = {
    env, cwd, store, workspaceDirs: [cwd],
    auth: { host, platform: "github" as const, method: "none" as const },
    fetchImpl: (async input => {
      if (String(input).includes("/files")) {
        filesCalls++;
        return Response.json([{ filename: "feature.ts", status: "modified", additions: 1, deletions: 1,
          patch: "@@ -1 +1 @@\n-partial\n+provider" }]);
      }
      metadataCalls++;
      return Response.json({ title: "test", html_url: canonicalUrl,
        base: { sha: providerBase, ref: "main" }, head: { sha: headSha, ref: "feature" } });
    }) as typeof fetch,
  };
  try {
    const exact = await loadMrSnapshot(canonicalUrl, { ...options, expectedBaseSha: targetSha, expectedHeadSha: headSha });
    expect(exact.snapshot.source).toBe("hybrid");
    expect(exact.snapshot.base.sha).toBe(mergeBase);
    expect(exact.snapshot.providerBaseSha).toBe(targetSha);
    const indexed = store.getFileIndex(canonicalUrl)!;
    expect(indexed.providerBaseSha).toBe(targetSha);
    expect(indexed.source).toBe("hybrid");
    const exactFile = exact.snapshot.files[0];
    const fingerprint = computeFileFingerprint(canonicalUrl, exactFile);
    store.markFileRead(canonicalUrl, exactFile.path, fingerprint);
    store.saveEngineReview({ canonicalUrl, path: exactFile.path, fingerprint, result: {
      engineId: "codex", engineName: "Codex", engineKind: "builtin-cli", model: "fixture", items: [], updatedAt: 1,
    } });
    const assertRetained = () => {
      expect(store.isFileRead(canonicalUrl, exactFile.path, fingerprint)).toBe(true);
      expect(store.listEngineReviews({ canonicalUrl, path: exactFile.path, fingerprint })).toHaveLength(1);
    };
    const reopen = async () => {
      const streamedBases: Array<[string, string | undefined]> = [];
      const result = await loadMrSnapshot(canonicalUrl, { ...options, remoteFirst: true,
        onMeta: meta => streamedBases.push([meta.base.sha, meta.providerBaseSha]),
      });
      expect(result.fromCache).toBe(true);
      expect(result.snapshot.source).toBe("hybrid");
      expect(result.snapshot.base.sha).toBe(mergeBase);
      expect(result.snapshot.providerBaseSha).toBe(targetSha);
      expect(result.snapshot.files).toEqual(exact.snapshot.files);
      expect(streamedBases).toEqual([[mergeBase, targetSha]]);
      assertRetained();
    };
    await reopen(); // memory cache
    clearMrSnapshotCache();
    await reopen(); // persisted index, no provider file fetch
    // Simulate a pre-migration row lacking provider target and patch source.
    const legacy = store.getFileIndex(canonicalUrl)!;
    store.saveFileIndex({ canonicalUrl, headSha, baseSha: mergeBase, files: legacy.files });
    expect(store.getFileIndex(canonicalUrl)?.providerBaseSha).toBeUndefined();
    clearMrSnapshotCache();
    await reopen(); // local merge-base verification restores metadata
    expect(store.getFileIndex(canonicalUrl)?.providerBaseSha).toBe(targetSha);
    expect(filesCalls).toBe(0);
    expect(metadataCalls).toBe(4);
    providerBase = "d".repeat(40);
    const changed = await loadMrSnapshot(canonicalUrl, { ...options, remoteFirst: true });
    expect(changed.snapshot.source).toBe("remote-api");
    expect(changed.snapshot.providerBaseSha).toBe(providerBase);
    expect(filesCalls).toBe(1);
  } finally { store.close(); }
});
