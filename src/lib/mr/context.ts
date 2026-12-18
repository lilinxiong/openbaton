import { spawn } from "node:child_process";
import type {
  EngineReviewContextMeta,
  MrCommentSide,
  MrFileDiff,
  ReviewHunkItem,
  ReviewRisk,
} from "./types.js";

export const CONTEXT_RADIUS_LINES = 30;
export const DECLARATION_SCAN_LINES = 300;
export const MAX_CONTEXT_BLOB_BYTES = 4 * 1024 * 1024;
export const MAX_SIDE_CONTEXT_CHARS = 1900;
export const MAX_TOTAL_CONTEXT_CHARS = 4000;
export const DEFAULT_GIT_BLOB_TIMEOUT_MS = 10_000;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

// Match enclosing declarations across TS/JS, Python, Kotlin, Swift, ObjC, C/C++, Go, Rust, and Java.
const DECLARATION_RE = new RegExp(
  [
    String.raw`\b(?:export\s+(?:default\s+)?)?(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fun|func|fn|def|function|class|interface|struct|enum|protocol|extension|trait|impl|mod|namespace)\b(?:\s*<[^>]*>)?(?:\s*\([^)]*\))?\s*[A-Za-z_$][\w$]*`,
    String.raw`^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>`,
    String.raw`^\s*[-+]\s*\([^)]+\)\s*\w`,
    String.raw`^\s*(?:(?:public|private|protected|internal|open|override|final|static|abstract|virtual|inline|async|suspend|synchronized)\s+)*(?:[\w:*&<>~?\[\]]+[ \t]+)+[\w:~]+\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?::\s*[\w<>[\]?|& ,]+)?\s*\{`,
  ].join("|"),
);

export interface ParsedPatchHunk {
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  text: string;
}

export type ParsedPatchLineKind = "context" | "add" | "del" | "no_newline";

export interface ParsedPatchLine {
  hunkIndex: number;
  kind: ParsedPatchLineKind;
  oldLine: number | null;
  newLine: number | null;
  content: string;
}

export type FetchRemoteBlobFn = (
  sha: string,
  filePath: string,
) => Promise<Buffer | Uint8Array | string | null | undefined>;

export interface ExtractHunkContextsOptions {
  file: MrFileDiff;
  baseSha: string;
  headSha: string;
  repoDir?: string;
  fetchRemoteBlob?: FetchRemoteBlobFn;
  gitTimeoutMs?: number;
  signal?: AbortSignal;
}

export interface ExtractedHunkContexts extends EngineReviewContextMeta {
  perHunk: Record<number, string>;
  label: string;
}

type HunkSpan = [start: number, count: number];

interface BlobReadOutcome {
  lines: string[] | null;
  oversizedOrBinary: boolean;
}

export function parsePatchHunks(patch: string): ParsedPatchHunk[] {
  if (!patch) return [];
  const hunks: ParsedPatchHunk[] = [];
  let header: string | null = null;
  let oldStart = 0;
  let oldCount = 0;
  let newStart = 0;
  let newCount = 0;
  let lines: string[] = [];

  const flush = () => {
    if (header === null) return;
    hunks.push({
      index: hunks.length + 1,
      header,
      oldStart,
      oldCount,
      newStart,
      newCount,
      text: lines.join("\n"),
    });
    header = null;
    lines = [];
  };

  for (const rawLine of patch.split("\n")) {
    const cleanHeaderCandidate = rawLine.endsWith("\r")
      ? rawLine.slice(0, -1)
      : rawLine;
    const match = HUNK_HEADER_RE.exec(cleanHeaderCandidate);
    if (match) {
      flush();
      header = cleanHeaderCandidate;
      oldStart = Number.parseInt(match[1], 10);
      oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      newStart = Number.parseInt(match[3], 10);
      newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      continue;
    }
    if (header === null) continue;
    if (rawLine.startsWith("diff --git ")) {
      flush();
      continue;
    }
    if (
      rawLine.startsWith(" ") ||
      rawLine.startsWith("+") ||
      rawLine.startsWith("-") ||
      rawLine.startsWith("\\")
    ) {
      lines.push(rawLine);
    }
  }
  flush();
  return hunks;
}

/**
 * Parse a unified diff patch into structured lines with 1-based hunk indices and old/new line numbers.
 */
export function parsePatchLines(patch: string): ParsedPatchLine[] {
  if (!patch) return [];
  const result: ParsedPatchLine[] = [];
  let hunkIndex = 0;
  let inHunk = false;
  let curOld = 0;
  let curNew = 0;

  for (const rawLine of patch.split("\n")) {
    const cleanLine = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const match = HUNK_HEADER_RE.exec(cleanLine);
    if (match) {
      hunkIndex += 1;
      inHunk = true;
      curOld = Number.parseInt(match[1], 10);
      curNew = Number.parseInt(match[3], 10);
      continue;
    }
    if (!inHunk) continue;
    if (cleanLine.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (cleanLine.startsWith("\\")) {
      result.push({
        hunkIndex,
        kind: "no_newline",
        oldLine: null,
        newLine: null,
        content: cleanLine,
      });
    } else if (cleanLine.startsWith("+")) {
      result.push({
        hunkIndex,
        kind: "add",
        oldLine: null,
        newLine: curNew,
        content: cleanLine.slice(1),
      });
      curNew += 1;
    } else if (cleanLine.startsWith("-")) {
      result.push({
        hunkIndex,
        kind: "del",
        oldLine: curOld,
        newLine: null,
        content: cleanLine.slice(1),
      });
      curOld += 1;
    } else if (cleanLine.startsWith(" ")) {
      result.push({
        hunkIndex,
        kind: "context",
        oldLine: curOld,
        newLine: curNew,
        content: cleanLine.slice(1),
      });
      curOld += 1;
      curNew += 1;
    }
  }

  return result;
}

/**
 * Format a file's patch with explicit [H<n>] and old/new line numbers for LLM review prompts.
 */
export function formatAnnotatedPatchForPrompt(
  file: Pick<MrFileDiff, "path" | "patch"> & Partial<Pick<MrFileDiff, "oldPath" | "status">>,
): string {
  const hunks = parsePatchHunks(file.patch);
  const lines = parsePatchLines(file.patch);
  if (hunks.length === 0 || lines.length === 0) {
    return file.patch || "";
  }

  const linesByHunk = new Map<number, ParsedPatchLine[]>();
  for (const line of lines) {
    const arr = linesByHunk.get(line.hunkIndex);
    if (arr) arr.push(line);
    else linesByHunk.set(line.hunkIndex, [line]);
  }

  const out: string[] = [];
  for (const hunk of hunks) {
    out.push(`[H${hunk.index}] ${hunk.header}`);
    const hunkLines = linesByHunk.get(hunk.index) ?? [];
    for (const line of hunkLines) {
      if (line.kind === "del") {
        out.push(`[H${hunk.index}] -${line.oldLine} | ${line.content}`);
      } else if (line.kind === "add") {
        out.push(`[H${hunk.index}] +${line.newLine} | ${line.content}`);
      } else if (line.kind === "context") {
        out.push(`[H${hunk.index}] ${line.oldLine} ${line.newLine} | ${line.content}`);
      } else {
        out.push(`[H${hunk.index}] \\ ${line.content}`);
      }
    }
  }
  return out.join("\n");
}

function positiveIntOrUndefined(val: unknown): number | undefined {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 1 ? val : undefined;
}

function extractFirstNonEmptyLine(snippet: unknown): string {
  if (typeof snippet !== "string") return "";
  for (const line of snippet.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function scoreSnippetMatch(lineContent: string, snippetLine: string): number {
  const a = lineContent.trim();
  const b = snippetLine.trim();
  if (!b) return 0;
  if (a === b) return 2;
  if ((a.length >= 6 && b.includes(a)) || (b.length >= 6 && a.includes(b))) {
    return 1;
  }
  return 0;
}

const VALID_RISKS = new Set<ReviewRisk>(["none", "unknown", "low", "medium", "high"]);

/**
 * Validate and snap a raw AI finding's hunk/side/line/range/snippet against actual patch lines,
 * allowing ±5 line snippet tolerance and falling back cleanly to side='file' when unanchorable.
 */
export function snapFindingToDiff(
  file: Pick<MrFileDiff, "path" | "patch">,
  rawFinding: Omit<Partial<ReviewHunkItem>, "risk"> & {
    hunk?: number;
    risk?: ReviewRisk | string;
    reason?: string;
    suggestion?: string;
  },
): ReviewHunkItem {
  const risk: ReviewRisk =
    typeof rawFinding.risk === "string" && VALID_RISKS.has(rawFinding.risk as ReviewRisk)
      ? (rawFinding.risk as ReviewRisk)
      : "unknown";
  const reason = typeof rawFinding.reason === "string" ? rawFinding.reason.trim() : "";
  const suggestion = typeof rawFinding.suggestion === "string" ? rawFinding.suggestion.trim() : "";
  const id = typeof rawFinding.id === "string" && rawFinding.id.trim() ? rawFinding.id.trim() : undefined;
  const title =
    typeof rawFinding.title === "string" && rawFinding.title.trim() ? rawFinding.title.trim() : undefined;
  const findingPath =
    typeof rawFinding.path === "string" && rawFinding.path.trim()
      ? rawFinding.path.trim()
      : file.path;
  const rawSnippet =
    typeof rawFinding.codeSnippet === "string" && rawFinding.codeSnippet.trim()
      ? rawFinding.codeSnippet.trim()
      : undefined;

  const fileFallback = (): ReviewHunkItem => ({
    ...(id ? { id } : {}),
    ...(findingPath ? { path: findingPath } : {}),
    hunk: 0,
    side: "file",
    ...(rawSnippet ? { codeSnippet: rawSnippet } : {}),
    ...(title ? { title } : {}),
    risk,
    reason,
    suggestion,
  });

  if (rawFinding.side === "file") {
    return fileFallback();
  }

  const diffLines = parsePatchLines(file.patch).filter((l) => l.kind !== "no_newline");
  if (diffLines.length === 0) {
    return fileFallback();
  }

  const requestedHunk = positiveIntOrUndefined(rawFinding.hunk);
  const rawOldLine = positiveIntOrUndefined(rawFinding.oldLine);
  const rawNewLine = positiveIntOrUndefined(rawFinding.newLine);
  const rawEndOldLine = positiveIntOrUndefined(rawFinding.endOldLine);
  const rawEndNewLine = positiveIntOrUndefined(rawFinding.endNewLine);
  const snippetFirstLine = extractFirstNonEmptyLine(rawSnippet);

  const searchOnSide = (
    side: "old" | "new",
    targetLine: number | undefined,
  ): ParsedPatchLine | null => {
    const sideLines = diffLines.filter((l) =>
      side === "new" ? l.newLine !== null : l.oldLine !== null,
    );
    if (sideLines.length === 0) return null;
    const getLineNo = (l: ParsedPatchLine) => (side === "new" ? l.newLine! : l.oldLine!);

    if (targetLine !== undefined) {
      const exactLine =
        (requestedHunk
          ? sideLines.find((l) => l.hunkIndex === requestedHunk && getLineNo(l) === targetLine)
          : undefined) ?? sideLines.find((l) => getLineNo(l) === targetLine);

      if (snippetFirstLine) {
        if (exactLine && scoreSnippetMatch(exactLine.content, snippetFirstLine) > 0) {
          return exactLine;
        }
        const nearby = sideLines
          .map((l) => ({
            line: l,
            score: scoreSnippetMatch(l.content, snippetFirstLine),
            dist: Math.abs(getLineNo(l) - targetLine),
          }))
          .filter((c) => c.score > 0 && c.dist <= 5)
          .sort((a, b) => {
            if (b.score !== a.score) return b.score - a.score;
            if (a.dist !== b.dist) return a.dist - b.dist;
            if (requestedHunk) {
              const aHunk = a.line.hunkIndex === requestedHunk ? 0 : 1;
              const bHunk = b.line.hunkIndex === requestedHunk ? 0 : 1;
              if (aHunk !== bHunk) return aHunk - bHunk;
            }
            const aChanged = a.line.kind !== "context" ? 0 : 1;
            const bChanged = b.line.kind !== "context" ? 0 : 1;
            return aChanged - bChanged;
          });
        return nearby[0]?.line ?? null;
      }

      return exactLine ?? null;
    }

    if (snippetFirstLine) {
      const matches = sideLines
        .map((l) => ({
          line: l,
          score: scoreSnippetMatch(l.content, snippetFirstLine),
        }))
        .filter((c) => c.score > 0)
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          if (requestedHunk) {
            const aHunk = a.line.hunkIndex === requestedHunk ? 0 : 1;
            const bHunk = b.line.hunkIndex === requestedHunk ? 0 : 1;
            if (aHunk !== bHunk) return aHunk - bHunk;
          }
          const aChanged = a.line.kind !== "context" ? 0 : 1;
          const bChanged = b.line.kind !== "context" ? 0 : 1;
          return aChanged - bChanged;
        });
      return matches[0]?.line ?? null;
    }

    return null;
  };

  let resolvedSide: MrCommentSide | null = null;
  let matched: ParsedPatchLine | null = null;

  if (rawFinding.side === "old") {
    matched = searchOnSide("old", rawOldLine);
    if (matched) resolvedSide = "old";
  } else if (rawFinding.side === "new") {
    matched = searchOnSide("new", rawNewLine);
    if (matched) resolvedSide = "new";
  } else if (rawNewLine !== undefined) {
    matched = searchOnSide("new", rawNewLine);
    if (matched) {
      resolvedSide = "new";
    } else if (rawOldLine !== undefined) {
      matched = searchOnSide("old", rawOldLine);
      if (matched) resolvedSide = "old";
    }
  } else if (rawOldLine !== undefined) {
    matched = searchOnSide("old", rawOldLine);
    if (matched) resolvedSide = "old";
  } else if (snippetFirstLine) {
    matched = searchOnSide("new", undefined);
    if (matched) {
      resolvedSide = "new";
    } else {
      matched = searchOnSide("old", undefined);
      if (matched) resolvedSide = "old";
    }
  }

  if (!matched || !resolvedSide) {
    return fileFallback();
  }

  let outOldLine: number | undefined;
  let outNewLine: number | undefined;
  let outEndOldLine: number | undefined;
  let outEndNewLine: number | undefined;

  if (resolvedSide === "new") {
    outNewLine = matched.newLine!;
    if (matched.kind === "context" && matched.oldLine !== null) {
      outOldLine = matched.oldLine;
    }
    if (rawEndNewLine !== undefined && rawEndNewLine >= outNewLine) {
      const endExists = diffLines.some(
        (l) => l.hunkIndex === matched!.hunkIndex && l.newLine === rawEndNewLine,
      );
      if (endExists) outEndNewLine = rawEndNewLine;
    }
  } else {
    outOldLine = matched.oldLine!;
    if (matched.kind === "context" && matched.newLine !== null) {
      outNewLine = matched.newLine;
    }
    if (rawEndOldLine !== undefined && rawEndOldLine >= outOldLine) {
      const endExists = diffLines.some(
        (l) => l.hunkIndex === matched!.hunkIndex && l.oldLine === rawEndOldLine,
      );
      if (endExists) outEndOldLine = rawEndOldLine;
    }
  }

  return {
    ...(id ? { id } : {}),
    ...(findingPath ? { path: findingPath } : {}),
    hunk: matched.hunkIndex,
    side: resolvedSide,
    ...(outOldLine !== undefined ? { oldLine: outOldLine } : {}),
    ...(outNewLine !== undefined ? { newLine: outNewLine } : {}),
    ...(outEndOldLine !== undefined ? { endOldLine: outEndOldLine } : {}),
    ...(outEndNewLine !== undefined ? { endNewLine: outEndNewLine } : {}),
    codeSnippet: rawSnippet ?? matched.content,
    ...(title ? { title } : {}),
    risk,
    reason,
    suggestion,
  };
}

function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.startsWith("-")) return false;
  return !/[\s\0]/.test(ref);
}

function isSafeRepoPath(filePath: string): boolean {
  return Boolean(filePath) && !filePath.includes("\0");
}

function decodeTextBlob(raw: Buffer): BlobReadOutcome {
  if (raw.byteLength > MAX_CONTEXT_BLOB_BYTES || raw.includes(0)) {
    return { lines: null, oversizedOrBinary: true };
  }
  if (raw.byteLength === 0) {
    return { lines: [], oversizedOrBinary: false };
  }
  let text = raw.toString("utf8");
  if (text.endsWith("\r\n")) {
    text = text.slice(0, -2);
  } else if (text.endsWith("\n")) {
    text = text.slice(0, -1);
  }
  const lines = text.split("\n").map((line) =>
    line.endsWith("\r") ? line.slice(0, -1) : line,
  );
  return { lines, oversizedOrBinary: false };
}

async function readGitBlob(
  repoDir: string,
  sha: string,
  filePath: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: "ok"; buffer: Buffer } | { status: "oversized" } | { status: "error" }> {
  if (!isSafeGitRef(sha) || !isSafeRepoPath(filePath)) {
    return { status: "error" };
  }
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : Object.assign(new Error("Context extraction aborted"), { name: "AbortError" });
  }

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        "git",
        ["--no-replace-objects", "-C", repoDir, "show", `${sha}:${filePath}`],
        {
          env: { ...process.env, GIT_NO_LAZY_FETCH: "1" },
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
    } catch {
      resolve({ status: "error" });
      return;
    }

    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    let oversized = false;
    let aborted = false;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      aborted = true;
      if (!child.killed) child.kill("SIGTERM");
    };

    const timer = setTimeout(() => {
      if (!child.killed) child.kill("SIGTERM");
      if (!settled) {
        settled = true;
        cleanup();
        resolve({ status: "error" });
      }
    }, timeoutMs);

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_CONTEXT_BLOB_BYTES) {
        oversized = true;
        if (!child.killed) child.kill("SIGTERM");
        return;
      }
      chunks.push(buf);
    });

    // Drain stderr so child never blocks on pipe buffer.
    child.stderr?.resume();

    child.once("error", () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ status: "error" });
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(
          signal?.reason instanceof Error
            ? signal.reason
            : Object.assign(new Error("Context extraction aborted"), { name: "AbortError" }),
        );
        return;
      }
      if (oversized) {
        resolve({ status: "oversized" });
        return;
      }
      if (code !== 0) {
        resolve({ status: "error" });
        return;
      }
      resolve({ status: "ok", buffer: Buffer.concat(chunks, totalBytes) });
    });
  });
}

async function loadSourceLines(options: {
  repoDir?: string;
  sha: string;
  filePath: string;
  fetchRemoteBlob?: FetchRemoteBlobFn;
  gitTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<string[] | null> {
  const { repoDir, sha, filePath, fetchRemoteBlob, gitTimeoutMs, signal } = options;
  if (!sha || !filePath) return null;

  if (repoDir) {
    const localResult = await readGitBlob(repoDir, sha, filePath, gitTimeoutMs, signal);
    if (localResult.status === "ok") {
      return decodeTextBlob(localResult.buffer).lines;
    }
    if (localResult.status === "oversized") {
      return null;
    }
  }

  if (fetchRemoteBlob) {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error("Context extraction aborted"), { name: "AbortError" });
    }
    try {
      const remoteData = await fetchRemoteBlob(sha, filePath);
      if (remoteData === null || remoteData === undefined) {
        return null;
      }
      const buffer =
        typeof remoteData === "string"
          ? Buffer.from(remoteData, "utf8")
          : Buffer.isBuffer(remoteData)
            ? remoteData
            : Buffer.from(remoteData);
      return decodeTextBlob(buffer).lines;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw error;
      }
      return null;
    }
  }

  return null;
}

function buildSideSnippet(
  lines: readonly string[],
  sideLabel: string,
  hunkIndex: number,
  spans: readonly HunkSpan[],
): { text: string; truncated: boolean } {
  const [start, count] = spans[hunkIndex];
  const anchor = count > 0 ? start : start + 1;
  const lower = Math.max(1, anchor - CONTEXT_RADIUS_LINES);
  const upper = Math.min(lines.length, anchor + count + CONTEXT_RADIUS_LINES - 1);

  const omitted: Array<[number, number]> = spans
    .filter(([, len]) => len > 0)
    .map(([pos, len]) => [pos, pos + len] as [number, number])
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const isOmitted = (lineNo: number): boolean => {
    for (const [a, b] of omitted) {
      if (lineNo < a) return false;
      if (a <= lineNo && lineNo < b) return true;
    }
    return false;
  };

  const selected: number[] = [];
  for (let lineNo = lower; lineNo <= Math.min(anchor, upper); lineNo += 1) {
    if (!isOmitted(lineNo)) selected.push(lineNo);
  }
  for (let lineNo = anchor + count; lineNo <= upper; lineNo += 1) {
    if (lineNo >= 1 && lineNo <= lines.length && !isOmitted(lineNo)) {
      selected.push(lineNo);
    }
  }

  let declaration: number | null = null;
  const scanStart = Math.min(anchor - 1, lines.length);
  const scanStop = Math.max(1, anchor - DECLARATION_SCAN_LINES);
  for (let lineNo = scanStart; lineNo >= scanStop; lineNo -= 1) {
    if (DECLARATION_RE.test(lines[lineNo - 1])) {
      if (lineNo < lower && !isOmitted(lineNo)) {
        declaration = lineNo;
      }
      break;
    }
  }

  if (declaration !== null) {
    selected.push(declaration);
  }

  selected.sort((a, b) => {
    const aIsDecl = a === declaration ? 0 : 1;
    const bIsDecl = b === declaration ? 0 : 1;
    if (aIsDecl !== bIsDecl) return aIsDecl - bIsDecl;
    const distA = Math.min(Math.abs(a - anchor), Math.abs(a - (anchor + count)));
    const distB = Math.min(Math.abs(b - anchor), Math.abs(b - (anchor + count)));
    if (distA !== distB) return distA - distB;
    return a - b;
  });

  const rendered: Array<[number, string]> = [];
  let remaining = MAX_SIDE_CONTEXT_CHARS;
  let truncated = false;

  for (const lineNo of selected) {
    const prefix = `${lineNo}: `;
    if (remaining <= prefix.length + 2) {
      truncated = true;
      break;
    }
    let line = prefix + lines[lineNo - 1];
    if (line.length >= remaining) {
      line = `${line.slice(0, Math.max(0, remaining - 2))}…`;
      truncated = true;
    }
    remaining -= line.length + 1;
    rendered.push([lineNo, line]);
  }

  if (rendered.length === 0) {
    return { text: "", truncated };
  }

  rendered.sort((a, b) => a[0] - b[0]);
  return {
    text: [sideLabel, ...rendered.map(([, line]) => line)].join("\n"),
    truncated,
  };
}

export async function extractHunkContexts(
  options: ExtractHunkContextsOptions,
): Promise<ExtractedHunkContexts> {
  const {
    file,
    baseSha,
    headSha,
    repoDir,
    fetchRemoteBlob,
    gitTimeoutMs = DEFAULT_GIT_BLOB_TIMEOUT_MS,
    signal,
  } = options;

  if (file.isLfsPointer || file.lfs === "expanded") {
    return {
      mode: "diff-only",
      complete: true,
      perHunk: {},
      label: "LFS 大文件仅使用展开后的 diff 上下文",
    };
  }

  const hunks = parsePatchHunks(file.patch);
  if (hunks.length === 0) {
    return {
      mode: "diff-only",
      complete: true,
      perHunk: {},
      label: "此文件没有可审阅的文本差异块",
    };
  }

  const needOld = file.status !== "A";
  const needNew = file.status !== "D";
  const oldPath = file.oldPath || file.path;

  const [oldLines, newLines] = await Promise.all([
    needOld
      ? loadSourceLines({
          repoDir,
          sha: baseSha,
          filePath: oldPath,
          fetchRemoteBlob,
          gitTimeoutMs,
          signal,
        })
      : Promise.resolve(null),
    needNew
      ? loadSourceLines({
          repoDir,
          sha: headSha,
          filePath: file.path,
          fetchRemoteBlob,
          gitTimeoutMs,
          signal,
        })
      : Promise.resolve(null),
  ]);

  const piecesByHunk = new Map<number, string[]>();
  for (const hunk of hunks) {
    piecesByHunk.set(hunk.index, []);
  }

  const availableSides: string[] = [];
  let anyTruncated = false;

  if (oldLines !== null) {
    const oldSpans: HunkSpan[] = hunks.map((h) => [h.oldStart, h.oldCount]);
    for (let i = 0; i < hunks.length; i += 1) {
      const snippet = buildSideSnippet(oldLines, "旧版原文", i, oldSpans);
      if (snippet.truncated) anyTruncated = true;
      if (snippet.text) {
        piecesByHunk.get(hunks[i].index)?.push(snippet.text);
      }
    }
    availableSides.push("旧版");
  }

  if (newLines !== null) {
    const newSpans: HunkSpan[] = hunks.map((h) => [h.newStart, h.newCount]);
    for (let i = 0; i < hunks.length; i += 1) {
      const snippet = buildSideSnippet(newLines, "新版原文", i, newSpans);
      if (snippet.truncated) anyTruncated = true;
      if (snippet.text) {
        piecesByHunk.get(hunks[i].index)?.push(snippet.text);
      }
    }
    availableSides.push("新版");
  }

  const perHunk: Record<number, string> = {};
  for (const [hunkIndex, pieces] of piecesByHunk.entries()) {
    if (pieces.length === 0) continue;
    let combined = pieces.join("\n\n");
    if (combined.length > MAX_TOTAL_CONTEXT_CHARS) {
      combined = `${combined.slice(0, MAX_TOTAL_CONTEXT_CHARS - 1)}…`;
      anyTruncated = true;
    }
    perHunk[hunkIndex] = combined;
  }

  const oldSatisfied = !needOld || oldLines !== null;
  const newSatisfied = !needNew || newLines !== null;
  const complete = oldSatisfied && newSatisfied;

  let mode: string;
  if (availableSides.length === 0) {
    mode = "diff-only";
  } else if (complete) {
    mode = "source-context";
  } else {
    mode = "partial-context";
  }

  const contextCount = Object.keys(perHunk).length;
  const label =
    availableSides.length > 0
      ? `附带${availableSides.join("和")}原文，每个差异块前后各最多 ${CONTEXT_RADIUS_LINES} 行及邻近声明（${contextCount}/${hunks.length} 个差异块有补充上下文）`
      : "无额外原文上下文，仅分析当前文件 diff";

  return {
    mode,
    complete,
    ...(anyTruncated ? { truncated: true } : {}),
    perHunk,
    label,
  };
}
