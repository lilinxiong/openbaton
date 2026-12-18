import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ResolvedHostAuth } from "../auth.js";
import { isLfsPointerPatch } from "../lfs.js";
import type { MrFileDiff, MrFileStatus, MrPlatform } from "../types.js";
import { ensureCommitsInBareRepo } from "./bare-fetch.js";
import { parseUnifiedDiff } from "./diff-parser.js";
import { gitObjectExists, runGit, validateGitRef } from "./exec.js";

interface ParsedNameStatusEntry {
  path: string;
  oldPath: string;
  status: MrFileStatus;
}

function normalizeGitStatus(rawStatus: string): MrFileStatus {
  if (!rawStatus) return "M";
  const code = rawStatus[0];
  if (code === "T") return "M";
  if (code === "R") return "R";
  if (code === "C") return "A";
  if (code === "A" || code === "D" || code === "M") return code;
  return rawStatus;
}

function parseNameStatusZ(stdout: string): ParsedNameStatusEntry[] {
  if (!stdout) return [];
  const tokens = stdout.split("\0");
  const byPath = new Map<string, ParsedNameStatusEntry>();
  const order: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    const rawStatus = tokens[i++];
    if (!rawStatus) break;
    const code = rawStatus[0];
    let oldPath: string;
    let newPath: string;

    if (code === "R" || code === "C") {
      oldPath = tokens[i++] ?? "";
      newPath = tokens[i++] ?? "";
    } else {
      newPath = tokens[i++] ?? "";
      oldPath = newPath;
    }

    if (!newPath) continue;
    const status = normalizeGitStatus(rawStatus);
    const existing = byPath.get(newPath);
    if (existing) {
      existing.status = "M";
      continue;
    }
    byPath.set(newPath, { path: newPath, oldPath: oldPath || newPath, status });
    order.push(newPath);
  }

  return order.map((p) => byPath.get(p)!);
}

function parseNumstatZ(
  stdout: string,
): Map<string, { plus: number; minus: number }> {
  const result = new Map<string, { plus: number; minus: number }>();
  if (!stdout) return result;
  const tokens = stdout.split("\0");
  let i = 0;

  while (i < tokens.length) {
    const head = tokens[i++];
    if (!head) break;
    const parts = head.split("\t");
    if (parts.length < 3) continue;
    const plus = parts[0] === "-" ? 0 : Number.parseInt(parts[0], 10) || 0;
    const minus = parts[1] === "-" ? 0 : Number.parseInt(parts[1], 10) || 0;
    const restPath = parts.slice(2).join("\t");

    let targetPath: string;
    if (restPath === "") {
      // Rename/copy format in --numstat -z: "<plus>\t<minus>\t\0<oldPath>\0<newPath>\0"
      const _oldPath = tokens[i++] ?? "";
      targetPath = tokens[i++] ?? _oldPath;
    } else {
      targetPath = restPath;
    }

    if (!targetPath) continue;
    const existing = result.get(targetPath);
    if (existing) {
      existing.plus += plus;
      existing.minus += minus;
    } else {
      result.set(targetPath, { plus, minus });
    }
  }

  return result;
}

export interface CollectLocalGitDiffOptions {
  remoteUrl?: string;
  extraHeaders?: string[];
  fallbackRefs?: string[];
  sourceBranch?: string;
  targetBranch?: string;
  platform?: MrPlatform;
  useMergeBase?: boolean;
  auth?: ResolvedHostAuth;
  env?: NodeJS.ProcessEnv;
}

export interface CollectLocalGitDiffResult {
  files: MrFileDiff[];
  usedTempBareRepo: boolean;
  resolvedBaseSha: string;
}

function normalizeBranchRef(branch?: string): string | null {
  const trimmed = branch?.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) return null;
  return trimmed.startsWith("refs/") ? trimmed : `refs/heads/${trimmed}`;
}

function tryResolveMergeBase(
  repoDir: string,
  baseSha: string,
  headSha: string,
  env: NodeJS.ProcessEnv,
): string | null {
  const res = runGit(["-C", repoDir, "merge-base", baseSha, headSha], {
    env,
    timeoutMs: 10_000,
  });
  if (res.status !== 0) return null;
  const sha = res.stdout.trim();
  return sha ? validateGitRef(sha, "mergeBase") : null;
}

function resolveGitHubMergeBase(options: {
  diffDir: string;
  tmpBareDir: string | null;
  remoteUrl?: string;
  safeBase: string;
  safeHead: string;
  fallbackRefs?: string[];
  sourceBranch?: string;
  targetBranch?: string;
  env: NodeJS.ProcessEnv;
}): string {
  const existing = tryResolveMergeBase(
    options.diffDir,
    options.safeBase,
    options.safeHead,
    options.env,
  );
  if (existing) return existing;

  // Bare repos created by ensureCommitsInBareRepo fetch missing commits with --depth=1,
  // which creates a shallow boundary that prevents `git merge-base` from walking to the fork point.
  if (options.tmpBareDir && options.remoteUrl) {
    const shaTargets =
      options.safeBase === options.safeHead
        ? [options.safeBase]
        : [options.safeBase, options.safeHead];
    const refSet = new Set<string>();
    for (const ref of options.fallbackRefs ?? []) {
      const trimmed = ref.trim();
      if (trimmed && !trimmed.startsWith("-") && !/[\s\0]/.test(trimmed)) {
        refSet.add(trimmed);
      }
    }
    const sourceRef = normalizeBranchRef(options.sourceBranch);
    const targetRef = normalizeBranchRef(options.targetBranch);
    if (sourceRef) refSet.add(sourceRef);
    if (targetRef) refSet.add(targetRef);
    const refTargets = Array.from(refSet);

    for (const depth of [50, 250]) {
      const shaFetch = runGit(
        [
          "-C",
          options.tmpBareDir,
          "fetch",
          "--no-tags",
          `--deepen=${depth}`,
          options.remoteUrl,
          ...shaTargets,
        ],
        { env: options.env, timeoutMs: 60_000 },
      );
      if (shaFetch.status !== 0 && refTargets.length > 0) {
        runGit(
          [
            "-C",
            options.tmpBareDir,
            "fetch",
            "--no-tags",
            `--deepen=${depth}`,
            options.remoteUrl,
            ...refTargets,
          ],
          { env: options.env, timeoutMs: 60_000 },
        );
      }
      const deepened = tryResolveMergeBase(
        options.tmpBareDir,
        options.safeBase,
        options.safeHead,
        options.env,
      );
      if (deepened) return deepened;
    }
  }

  throw new Error(
    `Failed to resolve git merge-base between ${options.safeBase} and ${options.safeHead} in "${options.diffDir}"`,
  );
}

/**
 * Collect exact diff between `baseSha` and `headSha` from a local git repo,
 * falling back to an ephemeral bare repo with `objects/info/alternates` and shallow fetch
 * if either commit SHA is missing locally. For GitHub PRs (where `baseSha` is the target
 * branch tip), resolves `git merge-base` and diffs `mergeBase..headSha`.
 */
export function collectLocalGitDiff(
  repoDir: string,
  _host: string,
  _projectPath: string,
  baseSha: string,
  headSha: string,
  options?: CollectLocalGitDiffOptions,
): CollectLocalGitDiffResult {
  const safeBase = validateGitRef(baseSha, "baseSha");
  const safeHead = validateGitRef(headSha, "headSha");
  const env = options?.env ?? process.env;

  const hasBase = gitObjectExists(repoDir, safeBase, env);
  const hasHead = gitObjectExists(repoDir, safeHead, env);

  let diffDir = repoDir;
  let tmpBareDir: string | null = null;
  let resolvedRemoteUrl = options?.remoteUrl?.trim();

  try {
    if (!hasBase || !hasHead) {
      if (!resolvedRemoteUrl) {
        const originRes = runGit(["-C", repoDir, "remote", "get-url", "origin"], {
          env,
          timeoutMs: 5000,
        });
        if (originRes.status === 0) {
          resolvedRemoteUrl = originRes.stdout.trim();
        }
      }
      if (!resolvedRemoteUrl) {
        throw new Error(
          `Missing commits (${safeBase}, ${safeHead}) locally and no origin remote configured in "${repoDir}"`,
        );
      }

      const objPathRes = runGit(["-C", repoDir, "rev-parse", "--git-path", "objects"], {
        env,
        timeoutMs: 5000,
      });
      if (objPathRes.status !== 0 || !objPathRes.stdout.trim()) {
        throw new Error(`Failed to resolve git objects path in "${repoDir}"`);
      }
      const rawObjDir = objPathRes.stdout.trim();
      const absObjDir = path.isAbsolute(rawObjDir)
        ? rawObjDir
        : path.resolve(repoDir, rawObjDir);

      tmpBareDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-bare-"));
      const initRes = runGit(["init", "--bare", tmpBareDir], { env, timeoutMs: 10_000 });
      if (initRes.status !== 0) {
        throw new Error(`git init --bare failed: ${initRes.stderr.trim()}`);
      }

      const altFile = path.join(tmpBareDir, "objects", "info", "alternates");
      fs.mkdirSync(path.dirname(altFile), { recursive: true });
      fs.writeFileSync(altFile, `${absObjDir}\n`, "utf8");

      ensureCommitsInBareRepo({
        bareDir: tmpBareDir,
        sourceRepoDir: repoDir,
        baseSha: safeBase,
        headSha: safeHead,
        remoteUrl: resolvedRemoteUrl,
        platform: options?.platform,
        auth: options?.auth,
        extraHeaders: options?.extraHeaders,
        fallbackRefs: options?.fallbackRefs,
        sourceBranch: options?.sourceBranch,
        targetBranch: options?.targetBranch,
        env,
        timeoutMs: 60_000,
      });

      diffDir = tmpBareDir;
    }

    const shouldResolveMergeBase =
      options?.platform === "github" || options?.useMergeBase === true;
    const diffBase = shouldResolveMergeBase
      ? resolveGitHubMergeBase({
          diffDir,
          tmpBareDir,
          remoteUrl: resolvedRemoteUrl,
          safeBase,
          safeHead,
          fallbackRefs: options?.fallbackRefs,
          sourceBranch: options?.sourceBranch,
          targetBranch: options?.targetBranch,
          env,
        })
      : safeBase;

    const baseDiffArgs = [
      "-C",
      diffDir,
      "-c",
      "core.quotePath=false",
      "--no-replace-objects",
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "-M",
    ];

    const nameStatusRes = runGit(
      [...baseDiffArgs, "--name-status", "-z", diffBase, safeHead],
      { env },
    );
    if (nameStatusRes.status !== 0) {
      throw new Error(
        `git diff --name-status failed: ${nameStatusRes.stderr.trim()}`,
      );
    }

    const numstatRes = runGit(
      [...baseDiffArgs, "--numstat", "-z", diffBase, safeHead],
      { env },
    );
    if (numstatRes.status !== 0) {
      throw new Error(`git diff --numstat failed: ${numstatRes.stderr.trim()}`);
    }

    const patchRes = runGit(
      [...baseDiffArgs, "--patch", "--full-index", "--no-color", diffBase, safeHead],
      { env },
    );
    if (patchRes.status !== 0) {
      throw new Error(`git diff --patch failed: ${patchRes.stderr.trim()}`);
    }

    const nameStatusEntries = parseNameStatusZ(nameStatusRes.stdout);
    const numstatMap = parseNumstatZ(numstatRes.stdout);
    const patchEntries = parseUnifiedDiff(patchRes.stdout);
    const patchByPath = new Map<string, MrFileDiff>();
    for (const p of patchEntries) {
      patchByPath.set(p.path, p);
    }

    const files: MrFileDiff[] = [];
    const seenPaths = new Set<string>();

    for (const entry of nameStatusEntries) {
      seenPaths.add(entry.path);
      const stat = numstatMap.get(entry.path);
      const patchFile = patchByPath.get(entry.path);
      const patch = patchFile?.patch ?? "";
      const plus = stat?.plus ?? patchFile?.plus ?? 0;
      const minus = stat?.minus ?? patchFile?.minus ?? 0;

      // Preserve "M" if merged typechange appeared as duplicate in patch
      const status: MrFileStatus =
        entry.status === "T"
          ? "M"
          : patchFile && patchFile.status === "M" && entry.status !== "R"
            ? "M"
            : entry.status;

      files.push({
        path: entry.path,
        oldPath: entry.oldPath || patchFile?.oldPath || entry.path,
        status,
        plus,
        minus,
        patch,
        ...(isLfsPointerPatch(patch) ? { isLfsPointer: true } : {}),
      });
    }

    // Include any patch-only edge entries not in name-status
    for (const patchFile of patchEntries) {
      if (!seenPaths.has(patchFile.path)) {
        files.push(patchFile);
      }
    }

    return {
      files,
      usedTempBareRepo: tmpBareDir !== null,
      resolvedBaseSha: diffBase,
    };
  } finally {
    if (tmpBareDir) {
      fs.rmSync(tmpBareDir, { recursive: true, force: true });
    }
  }
}
