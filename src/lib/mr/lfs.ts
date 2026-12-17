import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { MrFileDiff } from "./types.js";

export const LFS_SPEC_V1_URL = "https://git-lfs.github.com/spec/v1";
export const MAX_LFS_BYTES = 24 * 1024 * 1024; // 24 MiB
export const MAX_LFS_DIFF_OUTPUT_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface LfsPointer {
  version: typeof LFS_SPEC_V1_URL;
  oid: string;
  sha256: string;
  size: number;
}

export interface ParsedLfsPointerPatch {
  oldPointer: LfsPointer | null;
  newPointer: LfsPointer | null;
}

/**
 * Strictly validate a v1 Git LFS pointer text block.
 */
export function parseLfsPointerText(text: string): LfsPointer | null {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!normalized) return null;

  const lines = normalized.split("\n");
  let version: string | undefined;
  let oid: string | undefined;
  let sha256: string | undefined;
  let size: number | undefined;
  const seenKeys = new Set<string>();

  for (const line of lines) {
    if (!line) return null;
    const spaceIdx = line.indexOf(" ");
    if (spaceIdx <= 0) return null;
    const key = line.slice(0, spaceIdx);
    const value = line.slice(spaceIdx + 1);
    if (!value || seenKeys.has(key)) return null;
    seenKeys.add(key);

    if (key === "version") {
      if (value !== LFS_SPEC_V1_URL) return null;
      version = value;
    } else if (key === "oid") {
      const match = /^sha256:([0-9a-f]{64})$/.exec(value);
      if (!match) return null;
      oid = value;
      sha256 = match[1];
    } else if (key === "size") {
      if (!/^(0|[1-9]\d*)$/.test(value)) return null;
      const parsedSize = Number(value);
      if (!Number.isSafeInteger(parsedSize) || parsedSize < 0 || parsedSize > MAX_LFS_BYTES) {
        return null;
      }
      size = parsedSize;
    } else if (!/^ext-\d+-[a-zA-Z0-9._-]+$/.test(key)) {
      return null;
    }
  }

  if (version !== LFS_SPEC_V1_URL || !oid || !sha256 || size === undefined) {
    return null;
  }

  return {
    version: LFS_SPEC_V1_URL,
    oid,
    sha256,
    size,
  };
}

/**
 * Parse and strictly validate a unified diff patch whose old and/or new side is a v1 LFS pointer.
 */
export function parseLfsPointerPatch(patch: string): ParsedLfsPointerPatch | null {
  if (!patch) return null;
  const lines = patch.replace(/\r\n/g, "\n").split("\n");
  const oldLines: string[] = [];
  const newLines: string[] = [];
  let inHunk = false;
  let foundHunk = false;

  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      inHunk = true;
      foundHunk = true;
      continue;
    }
    if (!inHunk) {
      continue;
    }
    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }
    if (line.startsWith("-")) {
      oldLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      newLines.push(line.slice(1));
    } else if (line.startsWith(" ")) {
      const content = line.slice(1);
      oldLines.push(content);
      newLines.push(content);
    } else if (line.startsWith("diff --git ")) {
      return null;
    }
  }

  if (!foundHunk) return null;
  if (oldLines.length === 0 && newLines.length === 0) return null;

  let oldPointer: LfsPointer | null = null;
  let newPointer: LfsPointer | null = null;

  if (oldLines.length > 0) {
    oldPointer = parseLfsPointerText(oldLines.join("\n"));
    if (!oldPointer) return null;
  }

  if (newLines.length > 0) {
    newPointer = parseLfsPointerText(newLines.join("\n"));
    if (!newPointer) return null;
  }

  return { oldPointer, newPointer };
}

export function isLfsPointerPatch(patch: string): boolean {
  return parseLfsPointerPatch(patch) !== null;
}

function resolveLocalMediaDir(
  repoDir: string,
  env: NodeJS.ProcessEnv,
): string | null {
  try {
    const res = spawnSync("git", ["-C", repoDir, "lfs", "env"], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      for (const line of res.stdout.split(/\r?\n/)) {
        const match = /^LocalMediaDir=(.+)$/.exec(line.trim());
        if (match && match[1].trim()) {
          return match[1].trim();
        }
      }
    }
  } catch {
    // Fall back to git common dir inspection
  }

  try {
    const res = spawnSync("git", ["-C", repoDir, "rev-parse", "--git-common-dir"], {
      env: { ...env, GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      const commonDir = res.stdout.trim();
      if (commonDir) {
        const resolved = path.isAbsolute(commonDir)
          ? commonDir
          : path.resolve(repoDir, commonDir);
        return path.join(resolved, "lfs", "objects");
      }
    }
  } catch {
    // ignore
  }

  return null;
}

export type FetchRemoteLfsRawFn = (
  sha: string,
  filePath: string,
  pointer: LfsPointer,
) => Promise<Buffer | Uint8Array>;

export interface ExpandLfsFileOptions {
  repoDir?: string | null;
  baseSha: string;
  headSha: string;
  file: MrFileDiff;
  fetchRemoteRaw?: FetchRemoteLfsRawFn;
  env?: NodeJS.ProcessEnv;
}

async function loadAndVerifyLfsSide(params: {
  pointer: LfsPointer | null;
  sha: string;
  filePath: string;
  localMediaDir: string | null;
  fetchRemoteRaw?: FetchRemoteLfsRawFn;
}): Promise<Buffer> {
  const { pointer, sha, filePath, localMediaDir, fetchRemoteRaw } = params;
  if (!pointer) {
    return Buffer.alloc(0);
  }
  if (pointer.size > MAX_LFS_BYTES) {
    throw new Error(
      `LFS object for "${filePath}" (${pointer.size} bytes) exceeds 24 MiB limit`,
    );
  }

  let data: Buffer | null = null;

  if (localMediaDir) {
    const objPath = path.join(
      localMediaDir,
      pointer.sha256.slice(0, 2),
      pointer.sha256.slice(2, 4),
      pointer.sha256,
    );
    try {
      const stat = fs.statSync(objPath);
      if (stat.isFile()) {
        if (stat.size > MAX_LFS_BYTES) {
          throw new Error(
            `Local LFS object for "${filePath}" (${stat.size} bytes) exceeds 24 MiB limit`,
          );
        }
        data = fs.readFileSync(objPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw error;
      }
    }
  }

  if (!data) {
    if (!fetchRemoteRaw) {
      throw new Error(
        `LFS object ${pointer.oid} for "${filePath}" not found locally and no remote fetcher provided`,
      );
    }
    const remoteBytes = await fetchRemoteRaw(sha, filePath, pointer);
    data = Buffer.isBuffer(remoteBytes) ? remoteBytes : Buffer.from(remoteBytes);
  }

  if (data.byteLength !== pointer.size) {
    throw new Error(
      `LFS size mismatch for "${filePath}": expected ${pointer.size} bytes, got ${data.byteLength}`,
    );
  }

  const actualSha = crypto.createHash("sha256").update(data).digest("hex");
  if (actualSha !== pointer.sha256) {
    throw new Error(
      `LFS SHA-256 mismatch for "${filePath}": expected ${pointer.sha256}, got ${actualSha}`,
    );
  }

  if (data.includes(0)) {
    throw new Error(`LFS file "${filePath}" appears to be binary (contains NUL byte)`);
  }

  try {
    new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error(`LFS file "${filePath}" is not valid UTF-8 text`);
  }

  return data;
}

async function runIsolatedGitNoIndexDiff(
  dir: string,
  oldFileName: string,
  newFileName: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const child = spawn(
      "git",
      [
        "-c",
        "core.quotePath=false",
        "diff",
        "--no-index",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--histogram",
        "--text",
        "--",
        oldFileName,
        newFileName,
      ],
      {
        cwd: dir,
        env: {
          PATH: env.PATH ?? process.env.PATH ?? "",
          HOME: env.HOME ?? os.tmpdir(),
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let abortedForSize = false;

    child.stdout.on("data", (chunk: Buffer) => {
      totalBytes += chunk.byteLength;
      if (totalBytes > MAX_LFS_DIFF_OUTPUT_BYTES) {
        abortedForSize = true;
        child.kill("SIGKILL");
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (stderrChunks.reduce((sum, b) => sum + b.byteLength, 0) < 64 * 1024) {
        stderrChunks.push(chunk);
      }
    });

    child.on("error", (err) => reject(err));
    child.on("close", (code) => {
      if (abortedForSize) {
        reject(
          new Error(
            `Expanded LFS diff output exceeds ${MAX_LFS_DIFF_OUTPUT_BYTES} byte limit`,
          ),
        );
        return;
      }
      if (code !== 0 && code !== 1) {
        const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
        reject(
          new Error(
            `git diff --no-index failed with exit code ${code}${
              stderrText ? `: ${stderrText}` : ""
            }`,
          ),
        );
        return;
      }
      resolve(Buffer.concat(stdoutChunks).toString("utf8"));
    });
  });
}

function rewriteNoIndexDiffHeaders(
  rawDiff: string,
  oldPath: string,
  newPath: string,
  hasOld: boolean,
  hasNew: boolean,
): { patch: string; plus: number; minus: number } {
  if (!rawDiff.trim()) {
    return { patch: "", plus: 0, minus: 0 };
  }

  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inHunk = false;
  let plus = 0;
  let minus = 0;

  for (const line of lines) {
    if (!inHunk) {
      if (line.startsWith("diff --git ")) {
        out.push(`diff --git a/${oldPath} b/${newPath}`);
        continue;
      }
      if (line.startsWith("--- ")) {
        out.push(hasOld ? `--- a/${oldPath}` : "--- /dev/null");
        continue;
      }
      if (line.startsWith("+++ ")) {
        out.push(hasNew ? `+++ b/${newPath}` : "+++ /dev/null");
        continue;
      }
      if (line.startsWith("@@ ")) {
        inHunk = true;
      }
    } else {
      if (line.startsWith("+") && !line.startsWith("+++ ")) {
        plus += 1;
      } else if (line.startsWith("-") && !line.startsWith("--- ")) {
        minus += 1;
      }
    }
    out.push(line);
  }

  return {
    patch: out.join("\n").replace(/\n+$/, ""),
    plus,
    minus,
  };
}

/**
 * Expand a v1 Git LFS pointer diff into a real text diff by reading local LFS media
 * or falling back to remote raw fetch, verifying SHA-256 + size, rejecting binary/non-UTF-8,
 * and diffing with isolated `git diff --no-index`.
 */
export async function expandLfsFile(
  options: ExpandLfsFileOptions,
): Promise<MrFileDiff> {
  const parsed = parseLfsPointerPatch(options.file.patch);
  if (!parsed) {
    throw new Error(
      `File "${options.file.path}" does not contain a valid expandable v1 LFS pointer`,
    );
  }

  const env = options.env ?? process.env;
  const localMediaDir = options.repoDir
    ? resolveLocalMediaDir(options.repoDir, env)
    : null;
  const oldPath = options.file.oldPath || options.file.path;
  const newPath = options.file.path;

  const [oldBytes, newBytes] = await Promise.all([
    loadAndVerifyLfsSide({
      pointer: parsed.oldPointer,
      sha: options.baseSha,
      filePath: oldPath,
      localMediaDir,
      fetchRemoteRaw: options.fetchRemoteRaw,
    }),
    loadAndVerifyLfsSide({
      pointer: parsed.newPointer,
      sha: options.headSha,
      filePath: newPath,
      localMediaDir,
      fetchRemoteRaw: options.fetchRemoteRaw,
    }),
  ]);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-lfs-diff-"));
  try {
    const oldTmp = "a";
    const newTmp = "b";
    fs.writeFileSync(path.join(tmpDir, oldTmp), oldBytes);
    fs.writeFileSync(path.join(tmpDir, newTmp), newBytes);

    const rawDiff = await runIsolatedGitNoIndexDiff(tmpDir, oldTmp, newTmp, env);
    const { patch, plus, minus } = rewriteNoIndexDiffHeaders(
      rawDiff,
      oldPath,
      newPath,
      parsed.oldPointer !== null,
      parsed.newPointer !== null,
    );

    return {
      ...options.file,
      plus,
      minus,
      patch,
      isLfsPointer: true,
      lfs: "expanded",
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}
