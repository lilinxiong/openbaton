import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveTrustedExecutable } from "./fs-utils.js";

export type GuardViolationType =
  | "read_only_violation"
  | "out_of_scope"
  | "max_files_exceeded"
  | "max_diff_lines_exceeded";

export interface GuardViolation {
  type: GuardViolationType;
  message: string;
  file?: string;
  limit?: number;
  actual?: number;
}

export interface GuardBriefGuardrails {
  maxFiles?: number;
  maxDiffLines?: number;
  stopOnScopeDrift?: boolean;
}

export interface GuardBriefInput {
  mode: "read-only" | "write";
  scope: string[];
  guardrails?: GuardBriefGuardrails;
}

export interface GuardOptions {
  brief: GuardBriefInput;
  cwd: string;
  baseRef?: string;
}

export interface GuardEvaluation {
  ok: boolean;
  changed_files: string[];
  added_lines: number;
  deleted_lines: number;
  total_diff_lines: number;
  violations: GuardViolation[];
}

const BINARY_SNIFF_BYTES = 8000;

function normalizePosixPath(value: string): string {
  let normalized = value.replace(/\\/g, "/").replace(/\/+/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/^\/+/, "");
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, "");
  }
  return normalized;
}

function globToRegExp(pattern: string, dirPrefixOnly: boolean): RegExp {
  let regex = "^";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i]!;
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        const prevIsSlashOrStart = i === 0 || pattern[i - 1] === "/";
        const nextIsSlash = pattern[i + 2] === "/";
        if (prevIsSlashOrStart && nextIsSlash) {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    regex += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  if (dirPrefixOnly && !regex.endsWith(".*") && !regex.endsWith("/)?")) {
    regex += "/.*";
  }
  regex += "$";
  return new RegExp(regex);
}

/** Checks whether a repository-relative path falls within any entry in scope. */
export function matchesScope(relativePath: string, scope: readonly string[]): boolean {
  const normalizedPath = normalizePosixPath(relativePath);
  if (!normalizedPath || normalizedPath === ".") {
    return false;
  }

  for (const rawEntry of scope) {
    const posixRaw = rawEntry.replace(/\\/g, "/").replace(/\/+/g, "/");
    const hadTrailingSlash = posixRaw.length > 1 && posixRaw.endsWith("/");
    const pattern = normalizePosixPath(rawEntry);
    if (!pattern) {
      continue;
    }

    if (pattern.includes("*") || pattern.includes("?")) {
      if (globToRegExp(pattern, hadTrailingSlash).test(normalizedPath)) {
        return true;
      }
      continue;
    }

    if (pattern === ".") {
      return true;
    }
    if (hadTrailingSlash) {
      if (normalizedPath.startsWith(`${pattern}/`)) {
        return true;
      }
      continue;
    }
    if (normalizedPath === pattern || normalizedPath.startsWith(`${pattern}/`)) {
      return true;
    }
  }

  return false;
}

function runGit(cwd: string, args: string[]): string {
  const gitExecutable = resolveTrustedExecutable("git", {
    excludeDirs: [cwd, process.cwd()],
    directExecutableOnly: true,
  });
  if (!gitExecutable) {
    throw new Error("GUARD_GIT_NOT_FOUND: unable to resolve trusted git executable outside workspace");
  }
  return execFileSync(gitExecutable, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveGitRepoRoot(cwd: string): string {
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`GUARD_NOT_GIT_REPO: directory does not exist: ${cwd}`);
  }
  try {
    const inside = runGit(cwd, ["rev-parse", "--is-inside-work-tree"]).trim();
    if (inside !== "true") {
      throw new Error(`GUARD_NOT_GIT_REPO: ${cwd} is not inside a git working tree`);
    }
    return runGit(cwd, ["rev-parse", "--show-toplevel"]).trim();
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.startsWith("GUARD_NOT_GIT_REPO:") ||
        error.message.startsWith("GUARD_GIT_NOT_FOUND:"))
    ) {
      throw error;
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`GUARD_NOT_GIT_REPO: ${cwd} is not a git repository (${detail})`);
  }
}

interface ParsedStatus {
  changedFiles: string[];
  untrackedFiles: string[];
}

function parseStatusZ(raw: string): ParsedStatus {
  const changedFiles: string[] = [];
  const untrackedFiles: string[] = [];
  const tokens = raw.split("\0");

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) {
      continue;
    }
    const x = entry[0]!;
    const y = entry[1]!;
    const destPath = normalizePosixPath(entry.slice(3));

    if (x === "R" || y === "R" || x === "C" || y === "C") {
      const origRaw = tokens[i + 1];
      i += 1;
      if (destPath) {
        changedFiles.push(destPath);
      }
      if ((x === "R" || y === "R") && origRaw) {
        const origPath = normalizePosixPath(origRaw);
        if (origPath) {
          changedFiles.push(origPath);
        }
      }
      continue;
    }

    if (!destPath) {
      continue;
    }
    changedFiles.push(destPath);
    if (x === "?" && y === "?") {
      untrackedFiles.push(destPath);
    }
  }

  return { changedFiles, untrackedFiles };
}

interface ParsedNumstat {
  added: number;
  deleted: number;
  files: string[];
}

function parseNumstatZ(raw: string): ParsedNumstat {
  let added = 0;
  let deleted = 0;
  const files: string[] = [];
  const tokens = raw.split("\0");

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) {
      continue;
    }
    const firstTab = token.indexOf("\t");
    const secondTab = firstTab === -1 ? -1 : token.indexOf("\t", firstTab + 1);
    if (firstTab === -1 || secondTab === -1) {
      continue;
    }

    const addedRaw = token.slice(0, firstTab);
    const deletedRaw = token.slice(firstTab + 1, secondTab);
    const filePart = token.slice(secondTab + 1);

    if (addedRaw !== "-") {
      const parsed = Number.parseInt(addedRaw, 10);
      if (Number.isFinite(parsed)) {
        added += parsed;
      }
    }
    if (deletedRaw !== "-") {
      const parsed = Number.parseInt(deletedRaw, 10);
      if (Number.isFinite(parsed)) {
        deleted += parsed;
      }
    }

    if (filePart === "") {
      // Rename/copy entries emit an empty path field followed by origPath and destPath tokens.
      const origRaw = tokens[i + 1];
      const destRaw = tokens[i + 2];
      i += 2;
      const origPath = origRaw ? normalizePosixPath(origRaw) : "";
      const destPath = destRaw ? normalizePosixPath(destRaw) : "";
      if (origPath) {
        files.push(origPath);
      }
      if (destPath) {
        files.push(destPath);
      }
    } else {
      const normalized = normalizePosixPath(filePart);
      if (normalized) {
        files.push(normalized);
      }
    }
  }

  return { added, deleted, files };
}

function countTextFileLines(fullPath: string): number {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return 0;
  }
  if (!stat.isFile()) {
    return 0;
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(fullPath);
  } catch {
    return 0;
  }
  if (buf.length === 0) {
    return 0;
  }

  // Match git's binary check: any NUL byte in the leading buffer marks the file as binary.
  const sniffLen = Math.min(buf.length, BINARY_SNIFF_BYTES);
  if (buf.subarray(0, sniffLen).includes(0)) {
    return 0;
  }

  let newlines = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) {
      newlines += 1;
    }
  }
  return buf[buf.length - 1] === 0x0a ? newlines : newlines + 1;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Evaluates workspace git changes against brief mode, scope, and guardrail limits. */
export function evaluateGuard(options: GuardOptions): GuardEvaluation {
  const { brief, cwd, baseRef } = options;
  const repoRoot = resolveGitRepoRoot(cwd);

  const statusRaw = runGit(repoRoot, ["status", "--porcelain=v1", "-z", "-uall"]);
  const status = parseStatusZ(statusRaw);

  const changedFileSet = new Set<string>();
  let addedLines = 0;
  let deletedLines = 0;

  if (baseRef !== undefined && baseRef.trim() !== "") {
    const baseDiff = parseNumstatZ(runGit(repoRoot, ["diff", "--numstat", "-z", baseRef]));
    addedLines += baseDiff.added;
    deletedLines += baseDiff.deleted;
    for (const file of baseDiff.files) {
      changedFileSet.add(file);
    }
    for (const file of status.untrackedFiles) {
      changedFileSet.add(file);
    }
  } else {
    for (const file of status.changedFiles) {
      changedFileSet.add(file);
    }
    const unstagedDiff = parseNumstatZ(runGit(repoRoot, ["diff", "--numstat", "-z"]));
    const stagedDiff = parseNumstatZ(runGit(repoRoot, ["diff", "--cached", "--numstat", "-z"]));
    addedLines += unstagedDiff.added + stagedDiff.added;
    deletedLines += unstagedDiff.deleted + stagedDiff.deleted;
  }

  for (const untracked of status.untrackedFiles) {
    addedLines += countTextFileLines(path.join(repoRoot, untracked));
  }

  const changedFiles = Array.from(changedFileSet).sort(compareStrings);
  const totalDiffLines = addedLines + deletedLines;
  const violations: GuardViolation[] = [];

  if (brief.mode === "read-only" && changedFiles.length > 0) {
    violations.push({
      type: "read_only_violation",
      message: `Read-only task modified ${changedFiles.length} file(s): ${changedFiles.join(", ")}`,
      actual: changedFiles.length,
      limit: 0,
    });
  }

  if (brief.mode === "write" && brief.guardrails?.stopOnScopeDrift !== false && brief.scope.length > 0) {
    for (const file of changedFiles) {
      if (!matchesScope(file, brief.scope)) {
        violations.push({
          type: "out_of_scope",
          file,
          message: `Changed file "${file}" is outside brief scope`,
        });
      }
    }
  }

  if (brief.guardrails?.maxFiles !== undefined && changedFiles.length > brief.guardrails.maxFiles) {
    violations.push({
      type: "max_files_exceeded",
      limit: brief.guardrails.maxFiles,
      actual: changedFiles.length,
      message: `Changed files (${changedFiles.length}) exceeds maxFiles (${brief.guardrails.maxFiles})`,
    });
  }

  if (brief.guardrails?.maxDiffLines !== undefined && totalDiffLines > brief.guardrails.maxDiffLines) {
    violations.push({
      type: "max_diff_lines_exceeded",
      limit: brief.guardrails.maxDiffLines,
      actual: totalDiffLines,
      message: `Total diff lines (${totalDiffLines}) exceeds maxDiffLines (${brief.guardrails.maxDiffLines})`,
    });
  }

  return {
    ok: violations.length === 0,
    changed_files: changedFiles,
    added_lines: addedLines,
    deleted_lines: deletedLines,
    total_diff_lines: totalDiffLines,
    violations,
  };
}
