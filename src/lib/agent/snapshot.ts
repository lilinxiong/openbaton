import { execFile } from "node:child_process";
import { promisify } from "node:util";

const git = promisify(execFile);

export interface GitSnapshot {
  repoDir?: string;
  headSha?: string;
  signal?: AbortSignal;
}

export function validSnapshotPath(path: string) {
  return path.length <= 1024 && !/[\\:\x00-\x1f]/.test(path) &&
    path.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

// Read the committed blob, never a filesystem path or a symlink target.
export async function snapshotText({ repoDir, headSha, signal }: GitSnapshot, path: string, limit: number) {
  if (!repoDir || !/^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(headSha ?? "") || !validSnapshotPath(path)) return;
  try {
    const { stdout } = await git("git", ["--no-replace-objects", "--literal-pathspecs", "cat-file", "blob", headSha + ":" + path], {
      cwd: repoDir, signal, timeout: 8000, maxBuffer: 1024 * 1024, encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    if (!stdout.includes("\0")) return stdout.slice(0, limit);
  } catch {
    signal?.throwIfAborted();
  }
}
