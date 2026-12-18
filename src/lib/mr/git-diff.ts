import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostHome } from "../paths.js";
import { redactProxyCredentials } from "../proxy.js";
import { stripHostPort, type ResolvedHostAuth } from "./auth.js";
import { isLfsPointerPatch } from "./lfs.js";
import type {
  MrFileDiff,
  MrFileStatus,
  MrLocalRepoStatus,
  MrPlatform,
} from "./types.js";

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

function expandHomeDir(rawDir: string, env?: NodeJS.ProcessEnv): string {
  const trimmed = rawDir.trim();
  if (trimmed === "~") {
    return hostHome(env);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(hostHome(env), trimmed.slice(2));
  }
  return trimmed;
}

function runGit(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): { status: number | null; stdout: string; stderr: string } {
  const baseEnv = options.env ?? process.env;
  const res = spawnSync("git", args, {
    cwd: options.cwd,
    env: {
      ...baseEnv,
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
  };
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
      // Do not descend into nested repos inside a git worktree unless depth 0?
      // Still skip .git and continue if needed, usually repos don't nest.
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

export function isPureMoveFile(
  file: Pick<MrFileDiff, "status" | "plus" | "minus" | "patch">,
): boolean {
  return (
    file.status === "R" &&
    file.plus === 0 &&
    file.minus === 0 &&
    !/(?:^|\n)@@ /m.test(file.patch || "")
  );
}

export function countPatchPlusMinus(patch: string): { plus: number; minus: number } {
  let plus = 0;
  let minus = 0;
  let inHunk = false;
  for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      plus += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      minus += 1;
    }
  }
  return { plus, minus };
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (!(trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== "\\") {
      bytes.push(...Buffer.from(ch, "utf8"));
      continue;
    }
    const next = inner[++i];
    if (next === undefined) break;
    if (next === "n") bytes.push(0x0a);
    else if (next === "r") bytes.push(0x0d);
    else if (next === "t") bytes.push(0x09);
    else if (next === "\\") bytes.push(0x5c);
    else if (next === '"') bytes.push(0x22);
    else if (next >= "0" && next <= "7") {
      const oct = inner.slice(i, i + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(Number.parseInt(oct, 8));
        i += 2;
      } else {
        bytes.push(...Buffer.from(next, "utf8"));
      }
    } else {
      bytes.push(...Buffer.from(next, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function parseDiffGitToken(raw: string, start: number): { value: string; next: number } | null {
  if (start >= raw.length) return null;
  if (raw[start] === '"') {
    let i = start + 1;
    let escaped = false;
    while (i < raw.length) {
      const ch = raw[i];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        return { value: unquoteGitPath(raw.slice(start, i + 1)), next: i + 1 };
      }
      i += 1;
    }
    return null;
  }
  const spaceIdx = raw.indexOf(" ", start);
  if (spaceIdx === -1) {
    return { value: raw.slice(start), next: raw.length };
  }
  return { value: raw.slice(start, spaceIdx), next: spaceIdx };
}

function parseDiffGitHeaderPaths(headerLine: string): { oldPath: string; newPath: string } | null {
  const rest = headerLine.slice("diff --git ".length);
  if (rest.startsWith('"')) {
    const first = parseDiffGitToken(rest, 0);
    if (!first) return null;
    const afterSpace = rest.slice(first.next).replace(/^\s+/, "");
    const second = parseDiffGitToken(afterSpace, 0);
    if (!second) return null;
    return {
      oldPath: first.value.replace(/^a\//, ""),
      newPath: second.value.replace(/^b\//, ""),
    };
  }
  const match = /^a\/(.+?)\s+b\/(.+?)$/.exec(rest);
  if (!match) return null;
  return {
    oldPath: unquoteGitPath(match[1]),
    newPath: unquoteGitPath(match[2]),
  };
}

function splitPatchSections(rawPatch: string): Array<{
  path: string;
  oldPath: string;
  statusHint: MrFileStatus;
  patch: string;
}> {
  if (!rawPatch.trim()) return [];
  const lines = rawPatch.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[][] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) blocks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current);

  const parsedBlocks: Array<{
    path: string;
    oldPath: string;
    statusHint: MrFileStatus;
    patch: string;
  }> = [];

  for (const block of blocks) {
    const header = parseDiffGitHeaderPaths(block[0]);
    let oldPath = header?.oldPath ?? "";
    let newPath = header?.newPath ?? "";
    let statusHint: MrFileStatus = "M";
    let sawNewMode = false;
    let sawDeletedMode = false;

    for (const line of block.slice(1)) {
      if (line.startsWith("@@ ")) break;
      if (line.startsWith("new file mode ")) {
        sawNewMode = true;
      } else if (line.startsWith("deleted file mode ")) {
        sawDeletedMode = true;
      } else if (line.startsWith("rename from ")) {
        oldPath = unquoteGitPath(line.slice("rename from ".length));
        statusHint = "R";
      } else if (line.startsWith("rename to ")) {
        newPath = unquoteGitPath(line.slice("rename to ".length));
        statusHint = "R";
      } else if (line.startsWith("copy from ")) {
        oldPath = unquoteGitPath(line.slice("copy from ".length));
        statusHint = "A";
      } else if (line.startsWith("copy to ")) {
        newPath = unquoteGitPath(line.slice("copy to ".length));
        statusHint = "A";
      } else if (line.startsWith("--- ")) {
        const p = line.slice(4);
        if (p !== "/dev/null" && p.startsWith("a/")) {
          oldPath = unquoteGitPath(p.slice(2));
        }
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4);
        if (p !== "/dev/null" && p.startsWith("b/")) {
          newPath = unquoteGitPath(p.slice(2));
        }
      }
    }

    if (statusHint === "M") {
      if (sawNewMode) statusHint = "A";
      else if (sawDeletedMode) statusHint = "D";
    }

    const finalPath = newPath || oldPath;
    const finalOldPath = oldPath || finalPath;
    if (!finalPath) continue;

    parsedBlocks.push({
      path: finalPath,
      oldPath: finalOldPath,
      statusHint,
      patch: block.join("\n").replace(/\n+$/, ""),
    });
  }

  return parsedBlocks;
}

/**
 * Parse a raw multi-file unified diff string into MrFileDiff[],
 * merging type-change split blocks into status "M" and flagging LFS pointers.
 */
export function parseUnifiedDiff(rawDiff: string): MrFileDiff[] {
  const blocks = splitPatchSections(rawDiff);
  const byPath = new Map<string, MrFileDiff>();
  const order: string[] = [];

  for (const block of blocks) {
    const counts = countPatchPlusMinus(block.patch);
    const existing = byPath.get(block.path);
    if (existing) {
      // Type-change or duplicate path section -> merge into "M"
      existing.status = "M";
      existing.plus += counts.plus;
      existing.minus += counts.minus;
      existing.patch = `${existing.patch}\n${block.patch}`;
      if (isLfsPointerPatch(existing.patch)) {
        existing.isLfsPointer = true;
      } else {
        delete existing.isLfsPointer;
      }
      continue;
    }

    const entry: MrFileDiff = {
      path: block.path,
      oldPath: block.oldPath,
      status: block.statusHint,
      plus: counts.plus,
      minus: counts.minus,
      patch: block.patch,
      ...(isLfsPointerPatch(block.patch) ? { isLfsPointer: true } : {}),
    };
    byPath.set(block.path, entry);
    order.push(block.path);
  }

  return order.map((p) => byPath.get(p)!);
}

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

function validateGitRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid git ${label}: "${ref}"`);
  }
  return trimmed;
}

function gitObjectExists(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const res = runGit(["-C", repoDir, "cat-file", "-e", sha], {
    env,
    timeoutMs: 5000,
  });
  return res.status === 0;
}

function buildGitExtraHeadersForAuth(
  platform?: MrPlatform,
  auth?: ResolvedHostAuth,
): string[] {
  if (!auth?.token) return [];
  if (platform === "gitlab") {
    return [`PRIVATE-TOKEN: ${auth.token}`];
  }
  return [`Authorization: Bearer ${auth.token}`];
}

function buildGitLabBasicAuthHeader(token: string): string {
  const encoded = Buffer.from(`oauth2:${token}`, "utf8").toString("base64");
  return `Authorization: Basic ${encoded}`;
}

function sanitizeExtraHeaders(headers?: readonly string[]): string[] {
  return (headers ?? [])
    .map((h) => h.trim())
    .filter((h) => h.length > 0 && !/[\r\n\0]/.test(h));
}

function resolveHttpOrigin(remoteUrl: string): string | null {
  try {
    const parsedRemote = new URL(remoteUrl);
    if (parsedRemote.protocol === "http:" || parsedRemote.protocol === "https:") {
      return parsedRemote.origin;
    }
  } catch {
    // Non-HTTP(S) remotes (SSH / local path) do not use http.extraHeader
  }
  return null;
}

function stripHttpSectionsFromGitConfig(rawConfig: string): string {
  const lines = rawConfig.split(/\r?\n/);
  const kept: string[] = [];
  let skipSection = false;
  for (const line of lines) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      const header = sectionMatch[1].trim().toLowerCase();
      skipSection = header.startsWith("http") || header.startsWith("https");
      if (!skipSection) kept.push(line);
      continue;
    }
    if (skipSection) continue;
    if (/^\s*extraheader\s*=/i.test(line)) continue;
    kept.push(line);
  }
  const trimmed = kept.join("\n").trimEnd();
  return trimmed ? `${trimmed}\n` : "";
}

function injectBareHttpExtraHeaders(
  bareDir: string,
  remoteUrl: string,
  headers: readonly string[],
): void {
  const sanitized = sanitizeExtraHeaders(headers);
  const httpOrigin = resolveHttpOrigin(remoteUrl);
  if (!httpOrigin) return;

  const bareConfigPath = path.join(bareDir, "config");
  const existing = fs.existsSync(bareConfigPath)
    ? fs.readFileSync(bareConfigPath, "utf8")
    : "";
  const cleaned = stripHttpSectionsFromGitConfig(existing);

  if (sanitized.length === 0) {
    fs.writeFileSync(bareConfigPath, cleaned, { encoding: "utf8", mode: 0o600 });
  } else {
    const escapeGitConfigValue = (val: string) =>
      val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const configBlock = [
      `[http "${escapeGitConfigValue(httpOrigin)}"]`,
      ...sanitized.map((h) => `\textraHeader = "${escapeGitConfigValue(h)}"`),
    ].join("\n");
    fs.writeFileSync(bareConfigPath, `${cleaned}\n${configBlock}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  if (process.platform !== "win32") {
    fs.chmodSync(bareConfigPath, 0o600);
  }
}

export interface EnsureCommitsInBareRepoOptions {
  bareDir: string;
  sourceRepoDir?: string;
  baseSha: string;
  headSha: string;
  remoteUrl?: string;
  platform?: MrPlatform;
  auth?: ResolvedHostAuth;
  extraHeaders?: string[];
  fallbackRefs?: string[];
  sourceBranch?: string;
  targetBranch?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface EnsureCommitsInBareRepoResult {
  fetched: boolean;
  remoteUrl?: string;
}

/**
 * Ensure `baseSha` and `headSha` exist as commit objects in `bareDir`, fetching from
 * `origin` (with 0o600 http.extraHeader auth injection, per-SHA retry, MR/PR fallback refs,
 * GitLab HTTPS Basic oauth2 fallback, and branch deepening for non-tip base commits).
 */
export function ensureCommitsInBareRepo(
  options: EnsureCommitsInBareRepoOptions,
): EnsureCommitsInBareRepoResult {
  const safeBase = validateGitRef(options.baseSha, "baseSha");
  const safeHead = validateGitRef(options.headSha, "headSha");
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 60_000;

  const hasCommits = () =>
    gitObjectExists(options.bareDir, `${safeBase}^{commit}`, env) &&
    gitObjectExists(options.bareDir, `${safeHead}^{commit}`, env);

  if (hasCommits()) {
    return { fetched: false };
  }

  let remoteUrl = options.remoteUrl?.trim();
  if (!remoteUrl && options.sourceRepoDir) {
    const originRes = runGit(
      ["-C", options.sourceRepoDir, "remote", "get-url", "origin"],
      { env, timeoutMs: 5000 },
    );
    if (originRes.status === 0) {
      remoteUrl = originRes.stdout.trim();
    }
  }
  if (!remoteUrl) {
    throw new Error(
      `Missing commits (${safeBase}, ${safeHead}) locally and no origin remote configured${
        options.sourceRepoDir ? ` in "${options.sourceRepoDir}"` : ""
      }`,
    );
  }

  const normalizeBranchRef = (branch?: string): string | null => {
    const trimmed = branch?.trim();
    if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) return null;
    return trimmed.startsWith("refs/") ? trimmed : `refs/heads/${trimmed}`;
  };

  const fallbackRefSet = new Set<string>();
  for (const ref of options.fallbackRefs ?? []) {
    const trimmed = ref.trim();
    if (trimmed && !trimmed.startsWith("-") && !/[\s\0]/.test(trimmed)) {
      fallbackRefSet.add(trimmed);
    }
  }
  const sourceRef = normalizeBranchRef(options.sourceBranch);
  const targetRef = normalizeBranchRef(options.targetBranch);
  if (sourceRef) fallbackRefSet.add(sourceRef);
  if (targetRef) fallbackRefSet.add(targetRef);
  const allFallbackRefs = Array.from(fallbackRefSet);

  const tryFetchWithHeaders = (headers: readonly string[]) => {
    injectBareHttpExtraHeaders(options.bareDir, remoteUrl!, headers);

    const missingShas: string[] = [];
    if (!gitObjectExists(options.bareDir, `${safeBase}^{commit}`, env)) {
      missingShas.push(safeBase);
    }
    if (
      safeHead !== safeBase &&
      !gitObjectExists(options.bareDir, `${safeHead}^{commit}`, env)
    ) {
      missingShas.push(safeHead);
    }
    if (missingShas.length === 0) return;

    const fetchCombined = runGit(
      [
        "-C",
        options.bareDir,
        "fetch",
        "--no-tags",
        "--depth=1",
        remoteUrl!,
        ...missingShas,
      ],
      { env, timeoutMs },
    );

    if (fetchCombined.status !== 0 || !hasCommits()) {
      for (const sha of missingShas) {
        if (!gitObjectExists(options.bareDir, `${sha}^{commit}`, env)) {
          runGit(
            ["-C", options.bareDir, "fetch", "--no-tags", "--depth=1", remoteUrl!, sha],
            { env, timeoutMs },
          );
        }
      }
      if (!hasCommits() && allFallbackRefs.length > 0) {
        runGit(
          [
            "-C",
            options.bareDir,
            "fetch",
            "--no-tags",
            "--depth=1",
            remoteUrl!,
            ...allFallbackRefs,
          ],
          { env, timeoutMs },
        );
      }
      if (!hasCommits() && allFallbackRefs.length > 0) {
        for (const depth of [50, 250]) {
          runGit(
            [
              "-C",
              options.bareDir,
              "fetch",
              "--no-tags",
              `--depth=${depth}`,
              remoteUrl!,
              ...allFallbackRefs,
            ],
            { env, timeoutMs },
          );
          if (hasCommits()) break;
        }
      }
    }
  };

  const primaryHeaders =
    options.extraHeaders && options.extraHeaders.length > 0
      ? options.extraHeaders
      : buildGitExtraHeadersForAuth(options.platform, options.auth);

  tryFetchWithHeaders(primaryHeaders);

  if (
    !hasCommits() &&
    options.platform === "gitlab" &&
    options.auth?.token &&
    resolveHttpOrigin(remoteUrl)
  ) {
    tryFetchWithHeaders([buildGitLabBasicAuthHeader(options.auth.token)]);
  }

  if (!hasCommits()) {
    throw new Error(
      `Failed to fetch missing commits (${safeBase}, ${safeHead}) into temp bare repo`,
    );
  }

  return { fetched: true, remoteUrl };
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

  const statusRes = runGit(["-C", repoDir, "status", "--porcelain"], {
    env,
    timeoutMs: 3000,
  });
  const dirty = statusRes.status === 0 ? statusRes.stdout.trim().length > 0 : undefined;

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

function runGitAsync(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const baseEnv = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: {
        ...baseEnv,
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 1024 * 1024) stderr += chunk;
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: err.message, timedOut });
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: code, stdout, stderr, timedOut });
    });
  });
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
