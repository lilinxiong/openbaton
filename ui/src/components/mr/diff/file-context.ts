import type { ParsedDiffHunk, ParsedDiffLine } from "./types";

export interface FileContext {
  oldLines: string[];
  newLines: string[];
}

interface ContextGap {
  oldOffset: number;
  newOffset: number;
  size: number;
}

interface HunkContext {
  hunkIndex: number;
  before: ContextGap;
  after: ContextGap;
  defaultBefore: number;
  defaultAfter: number;
}

export interface ContextWindow {
  before: ParsedDiffLine[];
  after: ParsedDiffLine[];
  beforeRemaining: number;
  afterRemaining: number;
}

export type ContextExpansion = Record<number, { before: number; after: number }>;
export const CONTEXT_STEP = 10;

function gap(
  blobs: FileContext,
  oldOffset: number,
  newOffset: number,
  oldEnd: number,
  newEnd: number,
): ContextGap | null {
  const size = oldEnd - oldOffset;
  if (size < 0 || size !== newEnd - newOffset || oldEnd > blobs.oldLines.length ||
      newEnd > blobs.newLines.length) return null;
  for (let i = 0; i < size; i++) {
    if (blobs.oldLines[oldOffset + i] !== blobs.newLines[newOffset + i]) return null;
  }
  return { oldOffset, newOffset, size };
}

export function buildFileContext(
  hunks: readonly ParsedDiffHunk[],
  blobs: FileContext,
): Map<number, HunkContext> | null {
  const result = new Map<number, HunkContext>();
  let previous: HunkContext | undefined;
  let oldCursor = 0;
  let newCursor = 0;
  for (const hunk of hunks) {
    const oldStart = hunk.oldStart - (hunk.oldCount > 0 ? 1 : 0);
    const newStart = hunk.newStart - (hunk.newCount > 0 ? 1 : 0);
    const before = gap(blobs, oldCursor, newCursor, oldStart, newStart);
    if (!before) return null;
    // Validate all patch anchors and their contents before using the full blobs.
    let oldLine = oldStart + 1;
    let newLine = newStart + 1;
    for (const line of hunk.lines) {
      if (line.type === "no_newline") continue;
      if (line.type !== "add") {
        if (line.oldLine !== oldLine || blobs.oldLines[oldLine - 1] !== line.content) return null;
        oldLine++;
      }
      if (line.type !== "del") {
        if (line.newLine !== newLine || blobs.newLines[newLine - 1] !== line.content) return null;
        newLine++;
      }
    }
    oldCursor = oldStart + hunk.oldCount;
    newCursor = newStart + hunk.newCount;
    if (oldLine !== oldCursor + 1 || newLine !== newCursor + 1) return null;

    const countContext = (lines: readonly ParsedDiffLine[]) => {
      let count = 0;
      for (const line of lines) {
        if (line.type === "no_newline") continue;
        if (line.type !== "context") break;
        count++;
      }
      return count;
    };
    const record: HunkContext = {
      hunkIndex: hunk.index,
      before,
      after: { oldOffset: 0, newOffset: 0, size: 0 },
      defaultBefore: Math.max(0, CONTEXT_STEP - countContext(hunk.lines)),
      defaultAfter: Math.max(0, CONTEXT_STEP - countContext([...hunk.lines].reverse())),
    };
    result.set(hunk.index, record);
    if (previous) previous.after = before;
    previous = record;
  }
  const after = gap(blobs, oldCursor, newCursor, blobs.oldLines.length, blobs.newLines.length);
  if (!after) return null;
  if (previous) previous.after = after;
  return result;
}

function makeLines(blobs: FileContext, gap: ContextGap, start: number, count: number): ParsedDiffLine[] {
  return Array.from({ length: count }, (_, index) => {
    const offset = start + index;
    return {
      type: "context",
      content: blobs.newLines[gap.newOffset + offset],
      oldLine: gap.oldOffset + offset + 1,
      newLine: gap.newOffset + offset + 1,
      expandedContext: true,
    };
  });
}

export function getContextWindow(
  records: ReadonlyMap<number, HunkContext>,
  blobs: FileContext,
  hunkIndex: number,
  expansions: ContextExpansion,
  includeBefore: boolean,
  includeAfter: boolean,
): ContextWindow {
  const record = records.get(hunkIndex);
  if (!record) return { before: [], after: [], beforeRemaining: 0, afterRemaining: 0 };
  const prev = records.get(hunkIndex - 1);
  const next = records.get(hunkIndex + 1);
  // Each gap is shared by adjacent hunks. Reserve the left hunk's visible
  // context first; increases are capped by the remaining hidden gap.
  const prevAfter = prev ? Math.min(record.before.size, prev.defaultAfter + (expansions[prev.hunkIndex]?.after ?? 0)) : 0;
  const before = Math.min(record.before.size - prevAfter, record.defaultBefore + (expansions[hunkIndex]?.before ?? 0));
  const after = Math.min(record.after.size, record.defaultAfter + (expansions[hunkIndex]?.after ?? 0));
  const nextBefore = next ? Math.min(record.after.size - after, next.defaultBefore + (expansions[next.hunkIndex]?.before ?? 0)) : 0;
  return {
    before: includeBefore ? makeLines(blobs, record.before, record.before.size - before, before) : [],
    after: includeAfter ? makeLines(blobs, record.after, 0, after) : [],
    beforeRemaining: includeBefore ? record.before.size - prevAfter - before : 0,
    afterRemaining: includeAfter ? record.after.size - after - nextBefore : 0,
  };
}
