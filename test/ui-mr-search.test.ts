import { describe, expect, test } from "bun:test";
import { getFileSearchMetadata, prepareFileSearch, searchFiles } from "../ui/src/components/mr/fileSearch";
import type { MrFileDiff } from "../ui/src/types";

const files = ["lib/OldHelper.kt", "app/renderer/AlphaWidget.tsx", "web/AlphaWidget.tsx"].map(path => ({
  path, oldPath: path === "lib/OldHelper.kt" ? "legacy/OldUtility.kt" : path,
  status: "M", plus: 1, minus: 0, patch: "",
})) as MrFileDiff[];

describe("MR fuzzy search", () => {
  const index = prepareFileSearch(files);
  test("camel case and path terms", () => {
    expect(searchFiles(index, "AW")[0]?.obj.file.path).toContain("AlphaWidget");
    expect(searchFiles(index, "renderer widget")[0]?.obj.file.path).toBe(files[1].path);
  });
  test("rename old path and blank query", () => {
    expect(searchFiles(index, "oldutility")[0]?.obj.file.path).toBe(files[0].path);
    expect(searchFiles(index, " ")).toEqual([]);
  });
});

test("file search result metadata retains rename and nonzero churn without inventing zero counts", () => {
  expect(getFileSearchMetadata({ ...files[0], status: "R", plus: 12, minus: 5 })).toEqual({
    status: "R", tooltip: "legacy/OldUtility.kt → lib/OldHelper.kt", plus: 12, minus: 5,
  });
  expect(getFileSearchMetadata({ ...files[1], plus: 0, minus: 0, patch: "" })).toEqual({
    status: "M", tooltip: files[1].path, plus: undefined, minus: undefined,
  });
  expect(getFileSearchMetadata({ ...files[2], status: "D", plus: 0, minus: 10 }).minus).toBe(10);
});
