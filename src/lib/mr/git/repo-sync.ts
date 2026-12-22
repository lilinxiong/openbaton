import fs from "node:fs";
import path from "node:path";
import { nonInteractiveGitEnv, safeGitFilterArgs } from "./filter-config.js";
import { redactProxyCredentials } from "../../proxy.js";
import type { ResolvedHostAuth } from "../auth.js";
import type { MrLocalRepoStatus, MrPlatform } from "../types.js";
import {
  buildGitExtraHeadersForAuth,
  buildGitLabBasicAuthHeader,
  gitObjectExists,
  resolveHttpOrigin,
  runGit,
  runGitAsync,
  validateGitRef,
} from "./exec.js";

export interface InspectLocalRepoAlignmentOptions {
  repoDir: string | null | undefined;
  sourceBranch?: string | null;
  remoteHeadSha?: string | null;
  env?: NodeJS.ProcessEnv;
}

/**
 * Fast local-only inspection of whether the matched local repository is checked out on
 * the MR's source branch and aligned with `remoteHeadSha` (never runs network commands).
 */
export function inspectLocalRepoAlignment(
  options: InspectLocalRepoAlignmentOptions,
): MrLocalRepoStatus {
  const sourceBranch = options.sourceBranch?.trim() || undefined;
  const remoteHeadSha = options.remoteHeadSha?.trim() || undefined;
  const repoDir = options.repoDir?.trim() || undefined;
  const env = options.env ?? process.env;

  if (!repoDir || !fs.existsSync(repoDir)) {
    return {
      state: "not_found",
      ...(sourceBranch ? { sourceBranch } : {}),
      ...(remoteHeadSha ? { remoteHeadSha } : {}),
    };
  }

  const branchRes = runGit(["-C", repoDir, "symbolic-ref", "--short", "-q", "HEAD"], {
    env,
    timeoutMs: 3000,
  });
  const currentBranch =
    branchRes.status === 0 && branchRes.stdout.trim()
      ? branchRes.stdout.trim()
      : undefined;

  const headRes = runGit(["-C", repoDir, "rev-parse", "HEAD"], {
    env,
    timeoutMs: 3000,
  });
  const localHeadSha =
    headRes.status === 0 && headRes.stdout.trim() ? headRes.stdout.trim() : undefined;

  let dirty: boolean | undefined;
  try {
    const filterArgs = safeGitFilterArgs(repoDir, env);
    const statusRes = runGit(["-C", repoDir, "-c", "core.fsmonitor=false", ...filterArgs, "status", "--porcelain"], {
      env: nonInteractiveGitEnv(env),
      timeoutMs: 3000,
    });
    if (statusRes.status === 0) dirty = statusRes.stdout.trim().length > 0;
  } catch {
    // Do not report a clean checkout when the effective configuration cannot
    // be inspected safely. Automatic preparation reports the actionable error.
  }

  if (!sourceBranch || currentBranch !== sourceBranch) {
    return {
      state: "other_branch",
      repoDir,
      ...(currentBranch ? { currentBranch } : {}),
      ...(sourceBranch ? { sourceBranch } : {}),
      ...(localHeadSha ? { localHeadSha } : {}),
      ...(remoteHeadSha ? { remoteHeadSha } : {}),
      ...(dirty !== undefined ? { dirty } : {}),
    };
  }

  if (
    localHeadSha &&
    remoteHeadSha &&
    localHeadSha.toLowerCase() === remoteHeadSha.toLowerCase()
  ) {
    return {
      state: "aligned",
      repoDir,
      currentBranch,
      sourceBranch,
      localHeadSha,
      remoteHeadSha,
      ...(dirty !== undefined ? { dirty } : {}),
      behindCount: 0,
      aheadCount: 0,
    };
  }

  if (localHeadSha && remoteHeadSha) {
    let aheadCount: number | undefined;
    let behindCount: number | undefined;
    if (
      !/[\s\0]/.test(remoteHeadSha) &&
      !remoteHeadSha.startsWith("-") &&
      gitObjectExists(repoDir, `${remoteHeadSha}^{commit}`, env)
    ) {
      const countRes = runGit(
        ["-C", repoDir, "rev-list", "--left-right", "--count", `${localHeadSha}...${remoteHeadSha}`],
        { env, timeoutMs: 3000 },
      );
      if (countRes.status === 0) {
        const parts = countRes.stdout.trim().split(/\s+/);
        if (parts.length === 2) {
          const ahead = Number.parseInt(parts[0], 10);
          const behind = Number.parseInt(parts[1], 10);
          if (Number.isFinite(ahead)) aheadCount = ahead;
          if (Number.isFinite(behind)) behindCount = behind;
        }
      }
    }
    return {
      state: "behind_or_diverged",
      repoDir,
      currentBranch,
      sourceBranch,
      localHeadSha,
      remoteHeadSha,
      ...(dirty !== undefined ? { dirty } : {}),
      ...(behindCount !== undefined ? { behindCount } : {}),
      ...(aheadCount !== undefined ? { aheadCount } : {}),
    };
  }

  return {
    state: "aligned",
    repoDir,
    currentBranch,
    sourceBranch,
    ...(localHeadSha ? { localHeadSha } : {}),
    ...(remoteHeadSha ? { remoteHeadSha } : {}),
    ...(dirty !== undefined ? { dirty } : {}),
  };
}

function hasActiveGitRebase(repoDir: string, env?: NodeJS.ProcessEnv): boolean {
  for (const marker of ["rebase-merge", "rebase-apply"]) {
    const res = runGit(["-C", repoDir, "rev-parse", "--git-path", marker], {
      env,
      timeoutMs: 3000,
    });
    if (res.status === 0 && res.stdout.trim()) {
      const target = path.isAbsolute(res.stdout.trim())
        ? res.stdout.trim()
        : path.resolve(repoDir, res.stdout.trim());
      if (fs.existsSync(target)) return true;
    }
  }
  return false;
}

export interface PullRebaseLocalBranchOptions {
  repoDir: string;
  sourceBranch: string;
  platform?: MrPlatform;
  auth?: ResolvedHostAuth;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface PullRebaseLocalBranchResult {
  ok: boolean;
  output?: string;
  conflicted?: boolean;
  error?: string;
}

/**
 * Run `git -C <repoDir> pull --rebase origin <sourceBranch>` on a verified clean repo,
 * automatically aborting any failed/conflicted rebase so the working tree is never left half-rebased.
 */
export async function pullRebaseLocalBranch(
  options: PullRebaseLocalBranchOptions,
): Promise<PullRebaseLocalBranchResult> {
  const safeBranch = validateGitRef(options.sourceBranch, "sourceBranch");
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 60_000;

  const originRes = runGit(["-C", options.repoDir, "remote", "get-url", "origin"], {
    env,
    timeoutMs: 5000,
  });
  const remoteUrl = originRes.status === 0 ? originRes.stdout.trim() : "";
  const httpOrigin = remoteUrl ? resolveHttpOrigin(remoteUrl) : null;

  const runPullWithHeader = async (header?: string) => {
    const args: string[] = [];
    if (httpOrigin && header && !/[\r\n\0]/.test(header)) {
      args.push("-c", `http.${httpOrigin}.extraHeader=${header}`);
    }
    args.push("-C", options.repoDir, "pull", "--rebase", "origin", safeBranch);
    return await runGitAsync(args, { env, timeoutMs });
  };

  const primaryHeader = buildGitExtraHeadersForAuth(options.platform, options.auth)[0];
  let pullRes = await runPullWithHeader(primaryHeader);

  if (
    pullRes.status !== 0 &&
    !pullRes.timedOut &&
    !hasActiveGitRebase(options.repoDir, env) &&
    options.platform === "gitlab" &&
    options.auth?.token &&
    httpOrigin
  ) {
    const combinedLower = `${pullRes.stderr}\n${pullRes.stdout}`.toLowerCase();
    if (
      combinedLower.includes("authentication") ||
      combinedLower.includes("401") ||
      combinedLower.includes("403") ||
      combinedLower.includes("http basic")
    ) {
      pullRes = await runPullWithHeader(buildGitLabBasicAuthHeader(options.auth.token));
    }
  }

  const redact = (text: string): string => {
    let out = redactProxyCredentials(text);
    if (options.auth?.token) {
      out = out.split(options.auth.token).join("***");
    }
    return out;
  };

  if (pullRes.status === 0) {
    const combined = redact([pullRes.stdout.trim(), pullRes.stderr.trim()].filter(Boolean).join("\n"));
    return {
      ok: true,
      ...(combined ? { output: combined } : {}),
    };
  }

  const rebaseActive = hasActiveGitRebase(options.repoDir, env);
  const rawErr = redact(
    [pullRes.stderr.trim(), pullRes.stdout.trim()].filter(Boolean).join("\n") ||
      (pullRes.timedOut
        ? `git pull --rebase timed out after ${Math.round(timeoutMs / 1000)}s`
        : "git pull --rebase failed"),
  );
  const looksLikeConflict =
    rebaseActive ||
    /\b(conflict|could not apply|rebase|merge failed)\b/i.test(rawErr);

  if (rebaseActive || looksLikeConflict) {
    runGit(["-C", options.repoDir, "rebase", "--abort"], { env, timeoutMs: 10_000 });
  }

  return {
    ok: false,
    conflicted: true,
    error: rawErr,
  };
}
