import { parsePatch } from "diff";
import type { MrFileDiff } from "../types.js";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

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

interface RawHunkRecord {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: string[];
}

function collectRawHunks(patch: string): RawHunkRecord[] {
  const hunks: RawHunkRecord[] = [];
  let current: RawHunkRecord | null = null;

  for (const rawLine of patch.replace(/\r\n/g, "\n").split("\n")) {
    const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const match = HUNK_HEADER_RE.exec(clean);
    if (match) {
      if (current) hunks.push(current);
      current = {
        header: clean,
        oldStart: Number.parseInt(match[1], 10),
        oldCount: match[2] !== undefined ? Number.parseInt(match[2], 10) : 1,
        newStart: Number.parseInt(match[3], 10),
        newCount: match[4] !== undefined ? Number.parseInt(match[4], 10) : 1,
        lines: [],
      };
      continue;
    }
    if (!current) continue;
    if (clean.startsWith("diff --git ")) {
      hunks.push(current);
      current = null;
      continue;
    }
    if (
      clean.startsWith(" ") ||
      clean.startsWith("+") ||
      clean.startsWith("-") ||
      clean.startsWith("\\")
    ) {
      current.lines.push(clean);
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

function parseHunkRecords(patch: string): RawHunkRecord[] {
  if (!patch) return [];
  const normalized = patch.replace(/\r\n/g, "\n");
  const rawRecords = collectRawHunks(normalized);
  if (rawRecords.length === 0) return [];

  try {
    const structured = parsePatch(normalized);
    const jsdiffHunks = structured.flatMap((file) => file.hunks);
    if (jsdiffHunks.length === rawRecords.length) {
      return rawRecords.map((raw, idx) => ({
        ...raw,
        lines: jsdiffHunks[idx].lines.map((line) => (line === "" ? " " : line)),
      }));
    }
  } catch {
    // Fall back to raw hunk records for synthetic or truncated patches whose
    // @@ line counts do not satisfy jsdiff's strict count sanity check.
  }
  return rawRecords;
}

/** Parse unified diff hunks into indexed metadata and raw body text. */
export function parsePatchHunks(patch: string): ParsedPatchHunk[] {
  const records = parseHunkRecords(patch);
  return records.map((rec, idx) => ({
    index: idx + 1,
    header: rec.header,
    oldStart: rec.oldStart,
    oldCount: rec.oldCount,
    newStart: rec.newStart,
    newCount: rec.newCount,
    text: rec.lines.join("\n"),
  }));
}

/**
 * Parse a unified diff patch into structured lines with 1-based hunk indices and old/new line numbers.
 */
export function parsePatchLines(patch: string): ParsedPatchLine[] {
  const records = parseHunkRecords(patch);
  if (records.length === 0) return [];
  const result: ParsedPatchLine[] = [];

  for (let idx = 0; idx < records.length; idx += 1) {
    const hunkIndex = idx + 1;
    const rec = records[idx];
    let curOld = rec.oldStart;
    let curNew = rec.newStart;

    for (const line of rec.lines) {
      if (line.startsWith("\\")) {
        result.push({
          hunkIndex,
          kind: "no_newline",
          oldLine: null,
          newLine: null,
          content: line,
        });
      } else if (line.startsWith("+")) {
        result.push({
          hunkIndex,
          kind: "add",
          oldLine: null,
          newLine: curNew,
          content: line.slice(1),
        });
        curNew += 1;
      } else if (line.startsWith("-")) {
        result.push({
          hunkIndex,
          kind: "del",
          oldLine: curOld,
          newLine: null,
          content: line.slice(1),
        });
        curOld += 1;
      } else if (line.startsWith(" ")) {
        result.push({
          hunkIndex,
          kind: "context",
          oldLine: curOld,
          newLine: curNew,
          content: line.slice(1),
        });
        curOld += 1;
        curNew += 1;
      }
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
