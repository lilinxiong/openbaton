import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostHome } from "../paths.js";
import { stripHostPort } from "./auth.js";
import { isLfsPointerPatch } from "./lfs.js";
import type { MrFileDiff, MrFileStatus } from "./types.js";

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
}

/**
 * Scan configured workspace_dirs (expanding `~`) and optional cwd (up to 2 levels)
 * for a local git repository whose `origin` remote matches `(host, projectPath)`.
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
      return repoDir;
    }
  }

  return null;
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

export interface CollectLocalGitDiffOptions {
  remoteUrl?: string;
  extraHeaders?: string[];
  fallbackRefs?: string[];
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

      const sanitizedHeaders = (options?.extraHeaders ?? [])
        .map((h) => h.trim())
        .filter((h) => h.length > 0 && !/[\r\n\0]/.test(h));
      if (sanitizedHeaders.length > 0) {
        let httpOrigin: string | null = null;
        try {
          const parsedRemote = new URL(remoteUrl);
          if (parsedRemote.protocol === "http:" || parsedRemote.protocol === "https:") {
            httpOrigin = parsedRemote.origin;
          }
        } catch {
          // Non-HTTP(S) remotes (SSH / local path) do not use http.extraHeader
        }
        if (httpOrigin) {
          const bareConfigPath = path.join(tmpBareDir, "config");
          const escapeGitConfigValue = (val: string) =>
            val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
          const configBlock = [
            `[http "${escapeGitConfigValue(httpOrigin)}"]`,
            ...sanitizedHeaders.map(
              (h) => `\textraHeader = "${escapeGitConfigValue(h)}"`,
            ),
          ].join("\n");
          fs.appendFileSync(bareConfigPath, `\n${configBlock}\n`, {
            encoding: "utf8",
            mode: 0o600,
          });
          if (process.platform !== "win32") {
            fs.chmodSync(bareConfigPath, 0o600);
          }
        }
      }

      const missingShas: string[] = [];
      if (!hasBase) missingShas.push(safeBase);
      if (!hasHead && safeHead !== safeBase) missingShas.push(safeHead);

      const fetchCombined = runGit(
        [
          "-C",
          tmpBareDir,
          "fetch",
          "--no-tags",
          "--depth=1",
          remoteUrl,
          ...missingShas,
        ],
        { env, timeoutMs: 60_000 },
      );

      if (fetchCombined.status !== 0) {
        // Retry individually and optionally fallback refs if raw SHA fetch failed
        for (const sha of missingShas) {
          if (!gitObjectExists(tmpBareDir, sha, env)) {
            runGit(
              [
                "-C",
                tmpBareDir,
                "fetch",
                "--no-tags",
                "--depth=1",
                remoteUrl,
                sha,
              ],
              { env, timeoutMs: 60_000 },
            );
          }
        }
        if (
          (!gitObjectExists(tmpBareDir, safeBase, env) ||
            !gitObjectExists(tmpBareDir, safeHead, env)) &&
          options?.fallbackRefs?.length
        ) {
          runGit(
            [
              "-C",
              tmpBareDir,
              "fetch",
              "--no-tags",
              "--depth=1",
              remoteUrl,
              ...options.fallbackRefs,
            ],
            { env, timeoutMs: 60_000 },
          );
        }
      }

      if (
        !gitObjectExists(tmpBareDir, safeBase, env) ||
        !gitObjectExists(tmpBareDir, safeHead, env)
      ) {
        throw new Error(
          `Failed to fetch missing commits (${safeBase}, ${safeHead}) into temp bare repo`,
        );
      }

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
