import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SnapshotCacheEntry } from "../export/snapshot-cache.js";
import { getCachedMrSnapshot } from "../export/snapshot-cache.js";
import type { MrLocalRepoStatus } from "../types.js";
import { buildGitExtraHeadersForAuth, buildGitLabBasicAuthHeader, runGitAsync, type GitProgress } from "./exec.js";
import { NO_GIT_CREDENTIAL_ARGS, nonInteractiveGitEnv, safeGitFilterArgs } from "./filter-config.js";
import { expandHomeDir, findLocalRepo } from "./repo-discovery.js";

import { initializeReviewRepo } from "./review-init.js";

export type MrPreparationStage = "waiting" | "discover" | "clone_ssh" | "clone_https" | "check" | "fetch" | "checkout" | "rebase" | "readme" | "lfs" | "done";

export interface MrPreparationStatus {
  state: "preparing" | "ready" | "error" | "disabled";
  localRepoStatus?: MrLocalRepoStatus;
  error?: string;
  notes?: string[];
  stage?: MrPreparationStage;
  percent?: GitProgress["percent"];
  progressKind?: GitProgress["progressKind"];
}

// Polling must never rerun git status or retain evicted snapshots and credentials.
const jobs = new WeakMap<SnapshotCacheEntry, { key: string; status: MrPreparationStatus }>();
const activeProjects = new Set<string>();

async function git(args: string[], env?: NodeJS.ProcessEnv, onProgress?: (progress: GitProgress) => void): Promise<string> {
  const result = await runGitAsync([...NO_GIT_CREDENTIAL_ARGS, ...args], { env: nonInteractiveGitEnv(env), onProgress, timeoutMs: 30 * 60_000 });
  if (result.status !== 0) {
    // Keep remote URLs, server output and credentials out of the UI error.
    throw new Error(`git ${args.includes("clone") ? "clone" : args.includes("fetch") ? "fetch" : "checkout preparation"} failed${result.timedOut ? " (timed out)" : ""}`);
  }
  return result.stdout.trim();
}

async function prepare(
  cached: SnapshotCacheEntry,
  workspaces: string[],
  setStage: (stage: MrPreparationStage) => void,
  onProgress: (progress: GitProgress) => void,
  env?: NodeJS.ProcessEnv,
): Promise<MrLocalRepoStatus> {
  const { host, projectPath, head, platform, iid } = cached.snapshot;
  const branch = head.ref!;
  const remote = `git@${host}:${projectPath}.git`;
  const httpsRemote = `https://${host}/${projectPath}.git`;
  const httpsHeader = platform === "gitlab" && cached.auth.token ? buildGitLabBasicAuthHeader(cached.auth.token) : buildGitExtraHeadersForAuth(platform, cached.auth)[0];
  const httpsArgs = httpsHeader ? [`--config-env=http.https://${host}/.extraHeader=BATON_MR_HTTP_HEADER`] : [];
  const gitEnv = { ...nonInteractiveGitEnv(env), GIT_SSH_COMMAND: "ssh -o BatchMode=yes", GIT_LFS_SKIP_SMUDGE: "1", LC_ALL: "C" };
  const httpsEnv = { ...gitEnv, BATON_MR_HTTP_HEADER: httpsHeader ?? "" };
  await git(["check-ref-format", `refs/heads/${branch}`], gitEnv);
  setStage("discover");
  let repoDir = findLocalRepo(host, projectPath, workspaces, undefined, { env, sourceBranch: branch, headSha: head.sha });
  const aligned = (repoDir: string): MrLocalRepoStatus => ({
    state: "aligned", repoDir, currentBranch: branch, sourceBranch: branch,
    localHeadSha: head.sha, remoteHeadSha: head.sha, dirty: false, behindCount: 0, aheadCount: 0,
  });
  let temporary: string | undefined;
  let destination: string | undefined;
  try {
    if (!repoDir) {
      const root = workspaces[0];
      fs.mkdirSync(root, { recursive: true });
      destination = path.join(root, projectPath.split("/").at(-1)!);
      if (fs.existsSync(destination)) throw new Error("Local destination already exists; choose another workspace");
      temporary = fs.mkdtempSync(path.join(root, ".baton-clone-"));
      repoDir = path.join(temporary, "repo");
      try {
        setStage("clone_ssh");
        await git(["clone", "--progress", "--no-checkout", "--", remote, repoDir], gitEnv, onProgress);
      } catch {
        fs.rmSync(repoDir, { recursive: true, force: true });
        setStage("clone_https");
        await git([...httpsArgs, "clone", "--progress", "--no-checkout", "--", httpsRemote, repoDir], httpsEnv, onProgress);
      }
    }
    const dir = repoDir;
    let filterArgs = safeGitFilterArgs(dir, gitEnv);
    const run = (args: string[], progress = false) => git(["-C", dir, ...filterArgs, ...args], gitEnv, progress ? onProgress : undefined);
    if (!temporary) {
      setStage("check");
      const status = await run(["status", "--porcelain", "--untracked-files=all"]);
      if (status) throw new Error("Local repository has uncommitted changes");
      const currentBranch = await run(["symbolic-ref", "--short", "-q", "HEAD"]);
      for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply", "sequencer"]) {
        const target = await run(["rev-parse", "--git-path", marker]);
        if (fs.existsSync(path.resolve(dir, target))) throw new Error("Local repository has an active Git operation");
      }
      if (currentBranch === branch && await run(["rev-parse", "HEAD"]) === head.sha) {
        return aligned(dir);
      }
    }
    const ref = platform === "gitlab" ? `refs/merge-requests/${iid}/head` : `refs/pull/${iid}/head`;
    setStage("fetch");
    try {
      await run(["fetch", "--progress", "--no-tags", "--", remote, ref], true);
    } catch {
      setStage("fetch");
      await git(["-C", dir, ...filterArgs, ...httpsArgs, "fetch", "--progress", "--no-tags", "--", httpsRemote, ref], httpsEnv, onProgress);
    }
    const fetched = await run(["rev-parse", "FETCH_HEAD"]);
    if (fetched.toLowerCase() !== head.sha.toLowerCase()) throw new Error("MR head changed; reload before preparing");
    const existing = await runGitAsync(["-C", dir, "show-ref", "--verify", `refs/heads/${branch}`], { env: gitEnv });
    setStage("checkout");
    if (temporary) {
      // The default branch created by clone is disposable, including when it
      // shares the fork MR source branch name but points to a different commit.
      await run(["switch", "--progress", "--no-track", "--no-overwrite-ignore", "-C", branch, fetched], true);
      if (existing.status === 0) {
        // clone may have set an upstream for the default branch. Clear it
        // before establishing tracking only for an exact matching origin ref.
        const upstream = await runGitAsync(["-C", dir, "rev-parse", "--abbrev-ref", `${branch}@{upstream}`], { env: gitEnv });
        if (upstream.status === 0) await run(["branch", "--unset-upstream", branch]);
      }
    } else if (existing.status === 0) {
      const ancestor = await runGitAsync(["-C", dir, "merge-base", "--is-ancestor", `refs/heads/${branch}`, fetched], { env: gitEnv });
      if (ancestor.status !== 0) throw new Error("Local MR branch has commits that are absent from the MR head");
      await run(["switch", "--progress", "--no-guess", "--no-overwrite-ignore", branch], true);
      filterArgs = safeGitFilterArgs(dir, gitEnv);
      setStage("rebase");
      // The ancestry check guarantees a fast-forward is sufficient. Unlike
      // rebase, merge can explicitly reject overwriting ignored local files.
      await run(["merge", "--ff-only", "--no-overwrite-ignore", "--no-autostash", fetched]);
    } else {
      await run(["switch", "--progress", "--no-overwrite-ignore", "-c", branch, fetched], true);
    }
    const tracking = await runGitAsync(["-C", dir, "rev-parse", "--verify", `refs/remotes/origin/${branch}`], { env: gitEnv });
    if (tracking.status === 0 && tracking.stdout.trim() === fetched) {
      await run(["branch", "--set-upstream-to", `origin/${branch}`, branch]);
    }
    if (await run(["rev-parse", "HEAD"]) !== head.sha ||
        await run(["symbolic-ref", "--short", "-q", "HEAD"]) !== branch) {
      throw new Error("Checkout does not match the MR");
    }
    if (destination) {
      // Reserve the slot atomically before moving the checkout into it.
      fs.mkdirSync(destination);
      try {
        fs.renameSync(dir, destination);
      } catch (error) {
        fs.rmdirSync(destination);
        throw error;
      }
      repoDir = destination;
    }
    return aligned(repoDir);
  } finally {
    if (temporary) fs.rmSync(temporary, { recursive: true, force: true });
  }
}

/** Start a background job for an authenticated, already-loaded MR, or report its latest status. */
export function requestMrRepositoryPreparation(
  cached: SnapshotCacheEntry,
  workspaceDirs: readonly string[],
  env?: NodeJS.ProcessEnv,
): MrPreparationStatus {
  const { canonicalUrl, host, projectPath, head } = cached.snapshot;
  if (!workspaceDirs.length || cached.auth.method === "none" || cached.auth.host !== host ||
      !/^[a-zA-Z0-9][a-zA-Z0-9.-]*$/.test(host) ||
      !projectPath.split("/").every((part) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(part)) ||
      !head.ref || head.ref.startsWith("-") || !/^[a-f0-9]{40,64}$/i.test(head.sha)) {
    return { state: "disabled" };
  }
  const workspaces = workspaceDirs.filter((dir) => dir.trim()).map((dir) => path.resolve(expandHomeDir(dir, env)));
  if (!workspaces.length) return { state: "disabled" };
  const key = `${canonicalUrl}\0${head.sha}\0${workspaces.join("\0")}`;
  const previous = jobs.get(cached);
  if (previous?.key === key) return previous.status;
  const projectKey = `${host}\0${projectPath}`;
  if (activeProjects.has(projectKey)) return { state: "preparing", stage: "waiting" };
  const job = { key, status: { state: "preparing", stage: "discover" } as MrPreparationStatus };
  const setStage = (stage: MrPreparationStage) => { job.status = { state: "preparing", stage }; };
  const onProgress = (progress: GitProgress) => { job.status = { ...job.status, ...progress }; };
  jobs.set(cached, job);
  activeProjects.add(projectKey);
  setImmediate(async () => {
    let hooksDir: string | undefined;
    try {
      // A project can configure core.hooksPath to point at files in its checkout.
      // Suppress hooks for automated Git commands without changing any repo config.
      hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-hooks-"));
      const gitEnv = { ...(env ?? process.env) };
      const configCount = Number(gitEnv.GIT_CONFIG_COUNT ?? "0");
      if (!Number.isSafeInteger(configCount) || configCount < 0) {
        throw new Error("Invalid Git configuration environment");
      }
      gitEnv.GIT_CONFIG_COUNT = String(configCount + 2);
      gitEnv[`GIT_CONFIG_KEY_${configCount}`] = "core.hooksPath";
      gitEnv[`GIT_CONFIG_VALUE_${configCount}`] = hooksDir;
      gitEnv[`GIT_CONFIG_KEY_${configCount + 1}`] = "core.fsmonitor";
      gitEnv[`GIT_CONFIG_VALUE_${configCount + 1}`] = "false";
      const localRepoStatus = await prepare(cached, workspaces, setStage, onProgress, gitEnv);
      if (localRepoStatus.state !== "aligned" || !localRepoStatus.repoDir) {
        throw new Error("Local repository is not aligned with the MR head");
      }
      const notes = await initializeReviewRepo(localRepoStatus.repoDir, gitEnv, setStage, onProgress, {
        remoteUrl: `https://${host}/${projectPath}.git`,
        username: cached.snapshot.platform === "gitlab" ? "oauth2" : "x-access-token",
        token: cached.auth.token,
      });
      const current = getCachedMrSnapshot(canonicalUrl, Date.now(), Number.POSITIVE_INFINITY);
      if (current && current.snapshot.head.sha === head.sha) {
        jobs.set(current, job);
        current.cachedAt = Date.now();
        current.repoDir = localRepoStatus.repoDir ?? null;
        current.snapshot = { ...current.snapshot, localRepoStatus };
      }
      job.status = { state: "ready", stage: "done", localRepoStatus, notes };
    } catch (error) {
      job.status = { state: "error", error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (hooksDir) fs.rmSync(hooksDir, { recursive: true, force: true });
      activeProjects.delete(projectKey);
    }
  });
  return job.status;
}
