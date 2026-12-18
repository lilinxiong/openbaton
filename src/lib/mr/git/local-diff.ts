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
  auth?: ResolvedHostAuth;
  env?: NodeJS.ProcessEnv;
}

export interface CollectLocalGitDiffResult {
  files: MrFileDiff[];
  usedTempBareRepo: boolean;
}

/**
 * Collect exact diff between `baseSha` and `headSha` from a local git repo,
 * falling back to an ephemeral bare repo with `objects/info/alternates` and shallow fetch
 * if either commit SHA is missing locally.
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

  try {
    if (!hasBase || !hasHead) {
      let remoteUrl = options?.remoteUrl?.trim();
      if (!remoteUrl) {
        const originRes = runGit(["-C", repoDir, "remote", "get-url", "origin"], {
          env,
          timeoutMs: 5000,
        });
        if (originRes.status === 0) {
          remoteUrl = originRes.stdout.trim();
        }
      }
      if (!remoteUrl) {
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
        remoteUrl,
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
      [...baseDiffArgs, "--name-status", "-z", safeBase, safeHead],
      { env },
    );
    if (nameStatusRes.status !== 0) {
      throw new Error(
        `git diff --name-status failed: ${nameStatusRes.stderr.trim()}`,
      );
    }

    const numstatRes = runGit(
      [...baseDiffArgs, "--numstat", "-z", safeBase, safeHead],
      { env },
    );
    if (numstatRes.status !== 0) {
      throw new Error(`git diff --numstat failed: ${numstatRes.stderr.trim()}`);
    }

    const patchRes = runGit(
      [...baseDiffArgs, "--patch", "--full-index", "--no-color", safeBase, safeHead],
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
    };
  } finally {
    if (tmpBareDir) {
      fs.rmSync(tmpBareDir, { recursive: true, force: true });
    }
  }
}
