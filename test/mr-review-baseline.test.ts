import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { streamReviewMr } from "../src/lib/mr/reviewer.js";
import { collectStream, makeTwoEngineConfig, mrIncrementalFiles, mrIncrementalUrl } from "./helpers/batch-a-mr-reviewer.js";
import { it } from "bun:test";
import { getHeadChangedPaths } from "../src/lib/mr/git/head-diff.js";
import { restoreSuccessfulReview } from "../src/lib/mr/export/review-baseline.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileIndexEntry } from "../src/lib/mr/store.js";

it("restores the successful baseline after an incomplete revision without copying intermediate results", async () => {
  const root = mkdtempSync(join(tmpdir(), "baton-baseline-"));
  const env = { ...process.env, HOME: root };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const store = await openMrStore(root);
  const url = "https://github.com/example/test/pull/1";
  const file = (path: string, fingerprint: string): MrFileIndexEntry => ({ path, oldPath: path, fingerprint, status: "M", plus: 1, minus: 1, patch: "" });
  const save = (headSha: string, files: MrFileIndexEntry[]) => store.saveFileIndex({ canonicalUrl: url, baseSha: headSha, headSha, files });
  const review = (path: string, fingerprint: string, model: string) => store.saveEngineReview({ canonicalUrl: url, path, fingerprint, result: { engineId: "engine", engineName: "Engine", engineKind: "builtin-cli", model, items: [], updatedAt: 1 } });
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    writeFileSync(join(root, "stable"), "one");
    writeFileSync(join(root, "changed"), "one");
    git("add", "stable", "changed");
    git("commit", "-qm", "first");
    const a = git("rev-parse", "HEAD");
    writeFileSync(join(root, "changed"), "two");
    git("add", "changed");
    git("commit", "-qm", "second");
    const b = git("rev-parse", "HEAD");
    assert.deepEqual(getHeadChangedPaths(root, a, b), new Set(["changed"]));
    assert.equal(getHeadChangedPaths(null, a, b), null);
    const first = [file("stable", "a1"), file("changed", "same")];
    save(a, first);
    review("stable", "a1", "baseline");
    review("changed", "same", "baseline");
    store.saveSuccessfulReview(url, a);
    const next = [file("stable", "b1"), file("changed", "same")];
    restoreSuccessfulReview(store, url, b, next, root);
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "stable", fingerprint: "b1" })[0].model, "baseline");
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "changed" }).length, 0);
    store.retainReviewsByFingerprint(url, next.map(f => ({path: f.path, fingerprint: f.fingerprint!})));
    save(b, next);
    review("changed", "same", "intermediate");
    restoreSuccessfulReview(store, url, a, first, root, env, b, a, b);
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "changed" })[0].model, "baseline");
    // The head stays unchanged, but a base-side change requires a fresh review.
    save(a, first);
    const rebased = [file("stable", "rebased-stable"), file("changed", "rebased-changed")];
    restoreSuccessfulReview(store, url, a, rebased, root, env, a, b, a);
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "stable", fingerprint: "rebased-stable" })[0].model, "baseline");
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "changed" }).length, 0);
    // Without base commits, only an exact fingerprint may be restored.
    const missingBase = "f".repeat(40);
    restoreSuccessfulReview(store, url, a, rebased, root, env, a, missingBase, a);
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "changed" }).length, 0);
    restoreSuccessfulReview(store, url, a, first, root, env, a, missingBase, a);
    assert.equal(store.listEngineReviews({ canonicalUrl: url, path: "changed", fingerprint: "same" })[0].model, "baseline");
    store.clearSuccessfulReview(url);
    assert.equal(store.getSuccessfulReview(url), null);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it("sends only changed files to the engine across HEADs, preserving the full MR patch", async () => {
  const root = mkdtempSync(join(tmpdir(), "baton-head-cr-"));
  const env = { ...process.env, HOME: root };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const store = await openMrStore({ env });
  const canonicalUrl = mrIncrementalUrl;
  const calls: string[][] = [];
  const run = async (headSha: string, files: typeof mrIncrementalFiles) => {
    const indexed = files.map(f => ({ ...f, fingerprint: computeFileFingerprint(canonicalUrl, f) }));
    restoreSuccessfulReview(store, canonicalUrl, headSha, indexed, root, env);
    store.retainReviewsByFingerprint(canonicalUrl, indexed);
    store.saveFileIndex({ canonicalUrl, baseSha: "base", headSha, files: indexed });
    return collectStream(streamReviewMr({
      canonicalUrl, baseSha: "base", headSha, files, store, env, config: makeTwoEngineConfig(),
      secrets: { engineApiKeys: { "provider:ds": "fixture-key" }, hostCookies: {}, hostTokens: {} },
      fetchOverride: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const user = body.messages.find((m: { role: string }) => m.role === "user").content;
        const paths = JSON.parse(user).files.map((f: { path: string }) => f.path);
        calls.push(paths);
        if (calls.length === 2) assert.ok(user.includes("return x * 3"));
        const content = paths.map((path: string) => JSON.stringify({
          type: "file_reviewed", path, risk: "none", summary: "checked",
        })).join("\n") + "\n";
        return Response.json({ choices: [{ message: { content } }] });
      },
    }));
  };
  try {
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.test");
    const files = mrIncrementalFiles.map(f => ({ ...f, path: f.path.slice(4), oldPath: f.path.slice(4) }));
    for (const f of files) writeFileSync(join(root, f.path), f.patch);
    git("add", "core.ts", "helper.ts");
    git("commit", "-qm", "first");
    const first = git("rev-parse", "HEAD");
    await run(first, files);
    assert.equal(store.getSuccessfulReview(canonicalUrl)?.headSha, first);
    const next = [
      { ...files[0], patch: files[0].patch.replace("x * 2", "x * 3") },
      { ...files[1], patch: "diff --git a/helper.ts b/helper.ts\n" + files[1].patch },
    ];
    writeFileSync(join(root, "core.ts"), next[0].patch);
    git("commit", "-qm", "second", "--", "core.ts");
    const second = git("rev-parse", "HEAD");
    const { events } = await run(second, next);
    assert.deepEqual(calls, [["core.ts", "helper.ts"], ["core.ts"]]);
    assert.equal(events.find(e => e.type === "l2_plan")?.reusedFiles, 1);
    assert.equal(store.getSuccessfulReview(canonicalUrl)?.headSha, second);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
