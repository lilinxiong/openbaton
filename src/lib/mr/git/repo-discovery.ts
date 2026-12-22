import fs from "node:fs";
import path from "node:path";
import { hostHome } from "../../paths.js";
import { stripHostPort } from "../auth.js";
import { gitObjectExists, runGit } from "./exec.js";

export interface NormalizedGitRemote {
  host: string;
  hostname: string;
  projectPath: string;
}

/**
 * Normalize an HTTP(S), SSH, git://, or SCP-like git remote URL to host + projectPath.
 */
export function normalizeGitRemoteUrl(remoteUrl: string): NormalizedGitRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;

  // Scheme URLs: https://host/group/repo.git, ssh://git@host:2222/group/repo.git, etc.
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      const host = parsed.host.toLowerCase();
      const hostname = parsed.hostname.toLowerCase();
      const projectPath = parsed.pathname
        .replace(/^\/+|\/+$/g, "")
        .replace(/\.git$/i, "");
      if (!projectPath) return null;
      return { host, hostname, projectPath };
    } catch {
      return null;
    }
  }

  // SCP-like SSH: git@host:group/sub/repo.git
  const scpMatch = /^(?:[^@\s/]+@)?([^:\s/]+):(.+)$/.exec(trimmed);
  if (scpMatch) {
    const rawHost = scpMatch[1].toLowerCase();
    const projectPath = scpMatch[2]
      .replace(/^\/+|\/+$/g, "")
      .replace(/\.git$/i, "");
    if (!rawHost || !projectPath) return null;
    return {
      host: rawHost,
      hostname: stripHostPort(rawHost),
      projectPath,
    };
  }

  return null;
}

export function expandHomeDir(rawDir: string, env?: NodeJS.ProcessEnv): string {
  const trimmed = rawDir.trim();
  if (trimmed === "~") {
    return hostHome(env);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(hostHome(env), trimmed.slice(2));
  }
  return trimmed;
}

function hasGitMarker(dir: string): boolean {
  try {
    return fs.existsSync(path.join(dir, ".git"));
  } catch {
    return false;
  }
}

function collectCandidateGitDirs(rootDir: string, maxDepth: number): string[] {
  const results: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: rootDir, depth: 0 }];

  while (queue.length > 0) {
    const current = queue.shift()!;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(current.dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;

    if (hasGitMarker(current.dir)) {
      results.push(current.dir);
      continue;
    }

    if (current.depth >= maxDepth) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current.dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      queue.push({
        dir: path.join(current.dir, entry.name),
        depth: current.depth + 1,
      });
    }
  }

  return results;
}

export interface FindLocalRepoOptions {
  env?: NodeJS.ProcessEnv;
  sourceBranch?: string;
  headSha?: string;
}

function rankLocalRepoCandidate(
  repoDir: string,
  targetBranch: string | undefined,
  safeHeadSha: string | undefined,
  env: NodeJS.ProcessEnv,
): number {
  let branchMatch = false;
  if (targetBranch) {
    const branchRes = runGit(["-C", repoDir, "symbolic-ref", "--short", "-q", "HEAD"], {
      env,
      timeoutMs: 3000,
    });
    branchMatch = branchRes.status === 0 && branchRes.stdout.trim() === targetBranch;
  }

  let headMatch = false;
  let hasCommit = false;
  if (safeHeadSha) {
    const headRes = runGit(["-C", repoDir, "rev-parse", "HEAD"], {
      env,
      timeoutMs: 3000,
    });
    const localHeadSha = headRes.status === 0 ? headRes.stdout.trim() : "";
    headMatch = Boolean(localHeadSha && localHeadSha.toLowerCase() === safeHeadSha.toLowerCase());
    if (headMatch) {
      hasCommit = true;
    } else if (!branchMatch) {
      hasCommit = gitObjectExists(repoDir, `${safeHeadSha}^{commit}`, env);
    }
  }

  if (branchMatch && headMatch) return 0;
  if (branchMatch) return 1;
  if (headMatch) return 2;
  if (hasCommit) return 3;
  return 4;
}

/**
 * Scan configured workspace_dirs (expanding `~`) and optional cwd (up to 2 levels)
 * for local git repositories whose `origin` remote matches `(host, projectPath)`.
 * When multiple checkouts match, ranks them by alignment with `sourceBranch` and `headSha`.
 */
export function findLocalRepo(
  host: string,
  projectPath: string,
  workspaceDirs: readonly string[] = [],
  cwd?: string,
  options?: FindLocalRepoOptions,
): string | null {
  const targetHostname = stripHostPort(host).toLowerCase();
  const targetProject = projectPath.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (!targetHostname || !targetProject) return null;

  const env = options?.env ?? process.env;
  const searchRoots: string[] = [];
  for (const dir of workspaceDirs) {
    if (!dir || !dir.trim()) continue;
    searchRoots.push(path.resolve(expandHomeDir(dir, env)));
  }
  if (cwd && cwd.trim()) {
    searchRoots.push(path.resolve(expandHomeDir(cwd, env)));
  }

  const seenDirs = new Set<string>();
  const candidates: string[] = [];
  for (const root of searchRoots) {
    for (const dir of collectCandidateGitDirs(root, 2)) {
      let real = dir;
      try {
        real = fs.realpathSync(dir);
      } catch {
        // keep dir
      }
      if (!seenDirs.has(real)) {
        seenDirs.add(real);
        candidates.push(dir);
      }
    }
  }

  const matchingRepos: string[] = [];
  for (const repoDir of candidates) {
    const res = runGit(["-C", repoDir, "remote", "get-url", "origin"], {
      env,
      timeoutMs: 3000,
    });
    if (res.status !== 0) continue;
    const normalized = normalizeGitRemoteUrl(res.stdout);
    if (!normalized) continue;
    if (
      normalized.hostname === targetHostname &&
      normalized.projectPath.toLowerCase() === targetProject
    ) {
      matchingRepos.push(repoDir);
    }
  }

  if (matchingRepos.length === 0) return null;
  if (matchingRepos.length === 1) return matchingRepos[0];

  const targetBranch = options?.sourceBranch?.trim() || undefined;
  const rawHeadSha = options?.headSha?.trim() || undefined;
  const safeHeadSha =
    rawHeadSha && !rawHeadSha.startsWith("-") && !/[\s\0]/.test(rawHeadSha)
      ? rawHeadSha
      : undefined;

  if (!targetBranch && !safeHeadSha) {
    return matchingRepos[0];
  }

  let bestRepo = matchingRepos[0];
  let bestRank = Number.POSITIVE_INFINITY;
  for (const repoDir of matchingRepos) {
    const rank = rankLocalRepoCandidate(repoDir, targetBranch, safeHeadSha, env);
    if (rank < bestRank) {
      bestRank = rank;
      bestRepo = repoDir;
      if (bestRank === 0) break;
    }
  }
  return bestRepo;
}
