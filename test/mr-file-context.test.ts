import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import { setCachedMrSnapshot } from "../src/lib/mr/export/snapshot-cache.js";
import { runGit } from "../src/lib/mr/git/exec.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { isolatedEnv, openServers, registerMrRoutesTestCleanup } from "./helpers/batch-a-mr-routes.js";

registerMrRoutesTestCleanup();

it("serves bounded exact local context for only changed paths and matching MR revisions", async () => {
  const { cwd, env: isolated } = isolatedEnv();
  const env = { ...isolated, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => {
    const result = runGit(["-C", cwd, ...args], { env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.test");
  fs.writeFileSync(path.join(cwd, "before.txt"), "old first\r\n\r\nlast\r\n");
  fs.writeFileSync(path.join(cwd, "deleted.txt"), "deleted content");
  fs.writeFileSync(path.join(cwd, "unchanged.txt"), "unchanged");
  git("add", ".");
  git("commit", "-m", "base");
  const baseSha = git("rev-parse", "HEAD");
  git("mv", "before.txt", "after.txt");
  fs.writeFileSync(path.join(cwd, "after.txt"), "new first\n\nlast");
  fs.writeFileSync(path.join(cwd, "added.txt"), "added\n");
  fs.writeFileSync(path.join(cwd, "empty.txt"), "");
  fs.writeFileSync(path.join(cwd, "binary.dat"), Buffer.from([65, 0, 66]));
  fs.writeFileSync(path.join(cwd, "bad-utf8.txt"), Buffer.from([0xc3, 0x28]));
  fs.writeFileSync(path.join(cwd, "many-lines.txt"), "x\n".repeat(30_001));
  fs.writeFileSync(path.join(cwd, "large.txt"), "x".repeat(1024 * 1024 + 1));
  fs.writeFileSync(path.join(cwd, "lfs.txt"), `version https://git-lfs.github.com/spec/v1\noid sha256:${"1".repeat(64)}\nsize 32\n`);
  fs.unlinkSync(path.join(cwd, "deleted.txt"));
  git("add", ".");
  git("commit", "-m", "head");
  const headSha = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(cwd, "after.txt"), "uncommitted working-tree edit");
  const host = "context.example.test";
  const canonicalUrl = `https://${host}/group/project/-/merge_requests/1`;
  const file = (currentPath: string, status: MrFileDiff["status"], oldPath = currentPath): MrFileDiff => ({
    path: currentPath, status, oldPath, patch: "", plus: 1, minus: 1,
  });
  setCachedMrSnapshot(canonicalUrl, {
    snapshot: {
      url: canonicalUrl, canonicalUrl, platform: "gitlab", host, projectPath: "group/project", iid: 1,
      title: "Fixture", webUrl: canonicalUrl, base: { sha: baseSha }, head: { sha: headSha },
      files: [
        file("after.txt", "R", "before.txt"), file("added.txt", "A"), file("empty.txt", "A"),
        file("deleted.txt", "D"), file("binary.dat", "A"), file("bad-utf8.txt", "A"),
        file("many-lines.txt", "A"), file("large.txt", "A"), file("lfs.txt", "A"),
      ], fetchedAt: Date.now(), source: "hybrid",
    }, auth: { host, platform: "gitlab", method: "none" },
    repoDir: cwd, origin: `https://${host}`, loginUrl: `https://${host}/users/sign_in`, cachedAt: Date.now(),
  });
  const ui = await startUiServer({ cwd, env, heartbeatIntervalMs: 0, autoShutdown: false });
  openServers.push(ui);
  const post = (filePath: string, extra: Record<string, string> = {}) => fetch(`${ui.origin}/api/mr/file-context`, {
    method: "POST", headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
    body: JSON.stringify({ canonicalUrl, baseSha, headSha, path: filePath, ...extra }),
  });
  const renamed = await post("after.txt");
  assert.equal(renamed.status, 200);
  assert.deepEqual(await renamed.json(), { oldLines: ["old first", "", "last"], newLines: ["new first", "", "last"] });
  assert.deepEqual(await (await post("added.txt")).json(), { oldLines: [], newLines: ["added"] });
  assert.deepEqual(await (await post("empty.txt")).json(), { oldLines: [], newLines: [] });
  assert.deepEqual(await (await post("deleted.txt")).json(), { oldLines: ["deleted content"], newLines: [] });
  assert.equal((await post("unchanged.txt")).status, 404);
  assert.equal((await post("../unchanged.txt")).status, 404);
  assert.equal((await post("after.txt", { headSha: baseSha })).status, 409);
  assert.equal((await post("after.txt", { baseSha: headSha })).status, 409);
  for (const unsupported of ["binary.dat", "bad-utf8.txt", "many-lines.txt", "large.txt", "lfs.txt"]) {
    assert.equal((await post(unsupported)).status, 422, unsupported);
  }
});
