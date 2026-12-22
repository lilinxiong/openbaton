import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { SnapshotCacheEntry } from "../export/snapshot-cache.js";
import { LFS_SPEC_V1_URL } from "../lfs.js";

const execFileAsync = promisify(execFile);
const MAX_CONTEXT_BLOB_BYTES = 1024 * 1024;
const MAX_CONTEXT_LINES = 30_000;
const COMMIT_SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;

export interface MrFileContext {
  oldLines: string[];
  newLines: string[];
}

async function runContextGit(repoDir: string, args: string[], env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const { stdout } = await execFileAsync("git", ["-C", repoDir, "--no-replace-objects", ...args], {
    env: { ...(env ?? process.env), GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" },
    encoding: "buffer",
    maxBuffer: MAX_CONTEXT_BLOB_BYTES,
    timeout: 5_000,
  });
  return stdout;
}

async function readBlobLines(
  repoDir: string,
  sha: string,
  filePath: string,
  env?: NodeJS.ProcessEnv,
): Promise<string[]> {
  // The revision and path both originate in the cached MR change list. Reject
  // revision expressions and unusual path forms before handing them to Git.
  if (!COMMIT_SHA.test(sha) ||
      !filePath || filePath.includes("\0") ||
      filePath.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new Error("File context is unavailable for this revision");
  }
  const stdout = await runContextGit(repoDir, ["cat-file", "blob", `${sha}:${filePath}`], env);
  if (stdout.includes(0)) throw new Error("Binary file context is unavailable");
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(stdout);
  if (text.startsWith(`version ${LFS_SPEC_V1_URL}`)) {
    throw new Error("LFS file context is unavailable");
  }
  if (!text) return [];
  const lines = text.split("\n");
  if (text.endsWith("\n")) lines.pop();
  if (lines.length > MAX_CONTEXT_LINES) throw new Error("File context is too large");
  return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
}

/** Read immutable local Git blobs for exactly one cached MR file, with no network fallback. */
export async function readMrFileContext(
  cached: SnapshotCacheEntry,
  filePath: string,
  env?: NodeJS.ProcessEnv,
): Promise<MrFileContext> {
  const { repoDir, snapshot } = cached;
  const file = snapshot.files.find((entry) => entry.path === filePath);
  if (!repoDir || !file || file.isLfsPointer || file.lfs === "expanded") {
    throw new Error("Local file context is unavailable");
  }
  let baseSha = snapshot.base.sha;
  if (!COMMIT_SHA.test(baseSha) || !COMMIT_SHA.test(snapshot.head.sha)) {
    throw new Error("File context is unavailable for this revision");
  }
  // GitHub remote PR metadata reports the target tip while the patch uses the
  // common ancestor. A hybrid snapshot already stores that ancestor as base.
  if (snapshot.platform === "github") {
    baseSha = (await runContextGit(repoDir, ["merge-base", baseSha, snapshot.head.sha], env)).toString("utf8").trim();
    if (!COMMIT_SHA.test(baseSha)) throw new Error("PR merge base is unavailable");
  }
  const [oldLines, newLines] = await Promise.all([
    file.status === "A" ? Promise.resolve([]) : readBlobLines(repoDir, baseSha, file.oldPath || file.path, env),
    file.status === "D" ? Promise.resolve([]) : readBlobLines(repoDir, snapshot.head.sha, file.path, env),
  ]);
  return { oldLines, newLines };
}
