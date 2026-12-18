import { diffChars, diffWordsWithSpace, type Change } from "diff";
import gitDiffParser from "gitdiff-parser";
import type { MrCommentSide } from "../../../types";
import {
  DEFAULT_DIFF_PAGE_LINES,
  type IntralineSegment,
  type PaginatedDiffResult,
  type PaginatedHunkSlice,
  type ParsedDiffHunk,
  type ParsedDiffLine,
  type SplitDiffRow,
} from "./types";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const NO_NEWLINE_MARKER = "\\ No newline at end of file";

/**
 * Normalize patch snippets (CRLF, bare hunks, or `diff --git` headers without `---`/`+++`)
 * so `gitdiff-parser` parses every unified diff hunk reliably.
 */
function normalizePatchForGitDiffParser(patch: string): string {
  const rawLines = patch.split("\n").map((line) => (line.endsWith("\r") ? line.slice(0, -1) : line));
  const out: string[] = [];
  let hasDiffHeader = false;
  let hasFileMarkers = false;
  let inHunk = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line.startsWith("diff --git ")) {
      hasDiffHeader = true;
      hasFileMarkers = false;
      inHunk = false;
      out.push(line);
      continue;
    }

    if (!inHunk) {
      if (line.startsWith("--- ") && i + 1 < rawLines.length && rawLines[i + 1].startsWith("+++ ")) {
        if (!hasDiffHeader) {
          out.push("diff --git a/file b/file");
          hasDiffHeader = true;
        }
        hasFileMarkers = true;
        out.push(line, rawLines[i + 1]);
        i += 1;
        continue;
      }

      if (HUNK_HEADER_RE.test(line)) {
        if (!hasDiffHeader) {
          out.push("diff --git a/file b/file");
          hasDiffHeader = true;
        }
        if (!hasFileMarkers) {
          out.push("--- a/file", "+++ b/file");
          hasFileMarkers = true;
        }
        inHunk = true;
        out.push(line);
        continue;
      }
    }

    out.push(line);
  }

  return out.join("\n");
}

function appendEndingNoNewlineMarkers(
  lines: ParsedDiffLine[],
  oldEndingNewLine: boolean,
  newEndingNewLine: boolean,
  lastChangeIsNormal: boolean,
): void {
  if (oldEndingNewLine && newEndingNewLine) return;

  const marker: ParsedDiffLine = {
    type: "no_newline",
    content: NO_NEWLINE_MARKER,
    oldLine: null,
    newLine: null,
  };

  if (!oldEndingNewLine && !newEndingNewLine && lastChangeIsNormal) {
    lines.push({ ...marker });
    return;
  }

  if (!oldEndingNewLine) {
    let lastDelIdx = -1;
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].type === "del") {
        lastDelIdx = i;
        break;
      }
    }
    if (lastDelIdx >= 0) {
      lines.splice(lastDelIdx + 1, 0, { ...marker });
    } else {
      lines.push({ ...marker });
    }
  }

  if (!newEndingNewLine) {
    lines.push({ ...marker });
  }
}

export function parseUnifiedDiffHunks(patch: string): ParsedDiffHunk[] {
  if (!patch) return [];

  const normalized = normalizePatchForGitDiffParser(patch);
  const parsedFiles = gitDiffParser.parse(normalized);
  const hunks: ParsedDiffHunk[] = [];

  for (const parsedFile of parsedFiles) {
    const fileHunks = parsedFile.hunks;
    for (let hIdx = 0; hIdx < fileHunks.length; hIdx += 1) {
      const hunk = fileHunks[hIdx];
      const match = HUNK_HEADER_RE.exec(hunk.content);
      const oldStart = match ? Number.parseInt(match[1], 10) : hunk.oldStart;
      const oldCount =
        match && match[2] !== undefined ? Number.parseInt(match[2], 10) : match ? 1 : hunk.oldLines;
      const newStart = match ? Number.parseInt(match[3], 10) : hunk.newStart;
      const newCount =
        match && match[4] !== undefined ? Number.parseInt(match[4], 10) : match ? 1 : hunk.newLines;

      const lines: ParsedDiffLine[] = hunk.changes.map((change) => {
        if (change.type === "insert") {
          return {
            type: "add",
            content: change.content,
            oldLine: null,
            newLine: change.lineNumber,
          };
        }
        if (change.type === "delete") {
          return {
            type: "del",
            content: change.content,
            oldLine: change.lineNumber,
            newLine: null,
          };
        }
        return {
          type: "context",
          content: change.content,
          oldLine: change.oldLineNumber,
          newLine: change.newLineNumber,
        };
      });

      if (hIdx === fileHunks.length - 1) {
        const lastChange = hunk.changes[hunk.changes.length - 1];
        appendEndingNoNewlineMarkers(
          lines,
          parsedFile.oldEndingNewLine,
          parsedFile.newEndingNewLine,
          lastChange?.type === "normal",
        );
      }

      hunks.push({
        index: hunks.length + 1,
        header: hunk.content,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines,
      });
    }
  }

  return hunks;
}

const INTRALINE_MAX_CHARS = 2000;
const INTRALINE_MAX_EDIT_LENGTH = 400;

function pushMergedSegment(
  segments: IntralineSegment[],
  text: string,
  changed: boolean,
): void {
  if (!text) return;
  const last = segments[segments.length - 1];
  if (last && last.changed === changed) {
    last.text += text;
  } else {
    segments.push({ text, changed });
  }
}

function segmentsFromChanges(
  changes: readonly Change[] | undefined,
): { left: IntralineSegment[]; right: IntralineSegment[]; hasCommon: boolean } | null {
  if (!changes) return null;
  const left: IntralineSegment[] = [];
  const right: IntralineSegment[] = [];
  let hasCommon = false;

  for (const change of changes) {
    if (change.removed) {
      pushMergedSegment(left, change.value, true);
    } else if (change.added) {
      pushMergedSegment(right, change.value, true);
    } else {
      if (change.value.trim().length > 0) {
        hasCommon = true;
      }
      pushMergedSegment(left, change.value, false);
      pushMergedSegment(right, change.value, false);
    }
  }

  return { left, right, hasCommon };
}

export function computeIntralineHighlight(
  oldText: string,
  newText: string,
): { left: IntralineSegment[]; right: IntralineSegment[] } {
  const unhighlighted = () => ({
    left: oldText ? [{ text: oldText, changed: false }] : [],
    right: newText ? [{ text: newText, changed: false }] : [],
  });

  if (oldText === newText) {
    return unhighlighted();
  }
  if (
    !oldText ||
    !newText ||
    oldText.length > INTRALINE_MAX_CHARS ||
    newText.length > INTRALINE_MAX_CHARS
  ) {
    return unhighlighted();
  }

  const wordResult = segmentsFromChanges(
    diffWordsWithSpace(oldText, newText, { maxEditLength: INTRALINE_MAX_EDIT_LENGTH }),
  );
  if (wordResult && wordResult.hasCommon) {
    return { left: wordResult.left, right: wordResult.right };
  }

  // Fallback to character-level diff for single-identifier or punctuation-heavy edits
  // where word tokens share no unchanged non-whitespace token.
  const charResult = segmentsFromChanges(
    diffChars(oldText, newText, { maxEditLength: INTRALINE_MAX_EDIT_LENGTH }),
  );
  if (charResult && charResult.hasCommon) {
    return { left: charResult.left, right: charResult.right };
  }

  return unhighlighted();
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    if (line.type === "no_newline") {
      rows.push({ left: line, right: null });
      i += 1;
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    // Skip optional no_newline marker attached to deletions
    let delNoNewline: ParsedDiffLine | null = null;
    if (i < lines.length && lines[i].type === "no_newline" && dels.length > 0) {
      delNoNewline = lines[i];
      i += 1;
    }

    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }
    let addNoNewline: ParsedDiffLine | null = null;
    if (i < lines.length && lines[i].type === "no_newline" && adds.length > 0) {
      addNoNewline = lines[i];
      i += 1;
    }

    const pairCount = Math.min(dels.length, adds.length);
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k += 1) {
      const left = k < dels.length ? dels[k] : null;
      const right = k < adds.length ? adds[k] : null;
      if (left && right && k < pairCount) {
        const hl = computeIntralineHighlight(left.content, right.content);
        rows.push({
          left,
          right,
          leftSegments: hl.left,
          rightSegments: hl.right,
        });
      } else {
        rows.push({ left, right });
      }
    }

    if (delNoNewline || addNoNewline) {
      rows.push({ left: delNoNewline, right: addNoNewline });
    }
  }

  return rows;
}

/** Pair consecutive del+add lines inside Unified mode for intraline highlights. */
export function computeUnifiedIntralineMap(
  lines: readonly ParsedDiffLine[],
): Map<ParsedDiffLine, IntralineSegment[]> {
  const map = new Map<ParsedDiffLine, IntralineSegment[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== "del") {
      i += 1;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    if (i < lines.length && lines[i].type === "no_newline") {
      i += 1;
    }
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }
    const pairCount = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const hl = computeIntralineHighlight(dels[k].content, adds[k].content);
      map.set(dels[k], hl.left);
      map.set(adds[k], hl.right);
    }
  }
  return map;
}

export function paginateDiffHunks(
  hunks: readonly ParsedDiffHunk[],
  requestedPage: number,
  pageSize = DEFAULT_DIFF_PAGE_LINES,
): PaginatedDiffResult {
  let totalLines = 0;
  for (const h of hunks) {
    totalLines += Math.max(1, h.lines.length);
  }
  const safePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(totalLines / safePageSize));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const pageStart = (page - 1) * safePageSize;
  const pageEnd = pageStart + safePageSize;

  const slices: PaginatedHunkSlice[] = [];
  let cursor = 0;

  for (const hunk of hunks) {
    const hunkLen = Math.max(1, hunk.lines.length);
    const hunkStart = cursor;
    const hunkEnd = cursor + hunkLen;
    cursor = hunkEnd;

    if (hunkEnd <= pageStart || hunkStart >= pageEnd) {
      continue;
    }

    const localStart = Math.max(0, pageStart - hunkStart);
    const localEnd = Math.min(hunk.lines.length, pageEnd - hunkStart);
    slices.push({
      hunk,
      lines: hunk.lines.slice(localStart, localEnd),
      isHunkStart: localStart === 0,
      isHunkEnd: localEnd >= hunk.lines.length,
    });
  }

  const startLine = totalLines === 0 ? 0 : pageStart + 1;
  const endLine = totalLines === 0 ? 0 : Math.min(totalLines, pageEnd);

  return {
    page,
    totalPages,
    totalLines,
    startLine,
    endLine,
    slices,
  };
}

export function extractLineWindowSnippet(
  hunk: ParsedDiffHunk,
  side?: MrCommentSide,
  oldLine?: number,
  newLine?: number,
  radius = 2,
): string | undefined {
  if (oldLine === undefined && newLine === undefined) return undefined;
  const idx = hunk.lines.findIndex((line) => {
    if (side === "old") {
      return oldLine !== undefined && line.oldLine === oldLine;
    }
    if (newLine !== undefined && line.newLine === newLine) return true;
    if (oldLine !== undefined && line.oldLine === oldLine) return true;
    return false;
  });
  if (idx < 0) return undefined;
  const start = Math.max(0, idx - radius);
  const end = Math.min(hunk.lines.length, idx + radius + 1);
  const formatted = hunk.lines.slice(start, end).map((line) => {
    const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
    return `${prefix}${line.content}`;
  });
  return formatted.length > 0 ? formatted.join("\n") : undefined;
}
