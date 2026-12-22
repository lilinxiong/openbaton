import { describe, expect, test } from "bun:test";
import { buildFileContext, getContextWindow } from "../ui/src/components/mr/diff/file-context";
import { buildSplitDiffRows, paginateDiffHunks, parseUnifiedDiffHunks } from "../ui/src/components/mr/diff/patch";

const oldLines = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`);
const newLines = [...oldLines];
newLines[24] = "first change";
newLines[64] = "second change";
const blobs = { oldLines, newLines };
const hunks = parseUnifiedDiffHunks([
  "@@ -24,3 +24,3 @@",
  " line 24",
  "-line 25",
  "+first change",
  " line 26",
  "@@ -64,3 +64,3 @@",
  " line 64",
  "-line 65",
  "+second change",
  " line 66",
].join("\n"));

describe("local changed hunk context", () => {
  test("completes the existing patch context to ten unchanged lines per edge", () => {
    const context = buildFileContext(hunks, blobs)!;
    expect(context).not.toBeNull();
    const window = getContextWindow(context, blobs, 1, {}, true, true);
    expect(window.before.map((line) => line.oldLine)).toEqual([15, 16, 17, 18, 19, 20, 21, 22, 23]);
    expect(window.after.map((line) => line.oldLine)).toEqual([27, 28, 29, 30, 31, 32, 33, 34, 35]);
    expect(window.before.every((line) => line.type === "context" && line.expandedContext)).toBe(true);
  });

  test("expands repeatedly without duplicated lines, including between adjacent hunks", () => {
    const context = buildFileContext(hunks, blobs)!;
    const expansions = { 1: { before: 20, after: 20 }, 2: { before: 0, after: 0 } };
    const first = getContextWindow(context, blobs, 1, expansions, true, true);
    const second = getContextWindow(context, blobs, 2, expansions, true, true);
    expect(first.before[0].oldLine).toBe(1);
    expect(first.beforeRemaining).toBe(0);
    expect(first.after.at(-1)?.newLine).toBe(55);
    expect(second.before[0].newLine).toBe(56);
    expect(first.afterRemaining).toBe(0);
    expect(second.beforeRemaining).toBe(0);
  });

  test("uses identical expanded lines in unified and split modes while retaining original pagination", () => {
    const context = buildFileContext(hunks, blobs)!;
    const page = paginateDiffHunks(hunks, 1, 4);
    const slice = page.slices[0];
    const window = getContextWindow(context, blobs, slice.hunk.index, { 1: { before: 10, after: 10 } }, slice.isHunkStart, slice.isHunkEnd);
    const unified = [...window.before, ...slice.lines, ...window.after];
    const split = buildSplitDiffRows(unified);
    expect(split[0].left).toEqual(unified[0]);
    expect(split[0].right).toEqual(unified[0]);
    expect(split.find((row) => row.left?.oldLine === 25)?.right?.newLine).toBe(25);
    expect(paginateDiffHunks(hunks, 1, 4).slices[0].lines).toEqual(slice.lines);
    expect(getContextWindow(context, blobs, slice.hunk.index, { 1: { before: 10, after: 10 } }, true, true)).toEqual(window);
  });

  test("rejects mismatched blobs and malformed omitted changes", () => {
    const mismatched = [...newLines];
    mismatched[24] = "different change";
    expect(buildFileContext(hunks, { oldLines, newLines: mismatched })).toBeNull();
    mismatched[24] = newLines[24];
    mismatched[49] = "unexpected omitted change";
    expect(buildFileContext(hunks, { oldLines, newLines: mismatched })).toBeNull();
  });

  test("handles zero-length ranges in insertion and deletion hunks", () => {
    const inserted = parseUnifiedDiffHunks("@@ -2,0 +3,1 @@\n+inserted");
    const insertion = { oldLines: ["a", "b", "c"], newLines: ["a", "b", "inserted", "c"] };
    const context = buildFileContext(inserted, insertion)!;
    expect(context).not.toBeNull();
    const window = getContextWindow(context, insertion, 1, {}, true, true);
    expect(window.before.map((line) => line.newLine)).toEqual([1, 2]);
    expect(window.after[0]).toMatchObject({ oldLine: 3, newLine: 4 });
    const deleted = parseUnifiedDiffHunks("@@ -3,1 +2,0 @@\n-inserted");
    expect(buildFileContext(deleted, { oldLines: insertion.newLines, newLines: insertion.oldLines })).not.toBeNull();
  });
});
