import { runGit } from "./exec.js";

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** Compare exact commit trees. Disable rename detection to include both paths. */
export function getHeadChangedPaths(
  repoDir: string | null,
  previousHead: string,
  headSha: string,
  env?: NodeJS.ProcessEnv,
): Set<string> | null {
  if (!commitId.test(previousHead) || !commitId.test(headSha)) return null;
  if (previousHead === headSha) return new Set();
  if (!repoDir) return null;
  const result = runGit([
    "--no-replace-objects", "diff", "--no-ext-diff", "--name-only", "-z", "--no-renames",
    previousHead, headSha, "--",
  ], { cwd: repoDir, env: { ...(env ?? process.env), GIT_NO_LAZY_FETCH: "1" }, timeoutMs: 5000 });
  return result.status === 0 ? new Set(result.stdout.split("\0").filter(Boolean)) : null;
}
