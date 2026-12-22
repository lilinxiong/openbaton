import { describe, expect, test } from "bun:test";
import { prepareFileSearch, searchFiles } from "../ui/src/components/mr/fileSearch";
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
