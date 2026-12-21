import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { classifyMoveFile } from "../ui/src/components/mr/diff/move.ts";
import {
  classifyFileFunnelStage,
  filterAndSortMrFiles,
  flattenTreePaths,
  selectScopeFiles,
} from "../ui/src/components/mr/fileTreeModel.ts";
import type { MrFileDiff } from "../ui/src/types.ts";

describe("MR file search performance and caching", () => {
  const UI_ROOT = path.resolve(import.meta.dir, "../ui/src");

  it("filters case-insensitively by path and oldPath and returns matching treeNodes", () => {
    const files: MrFileDiff[] = [
      {
        path: "src/components/AlphaWidget.tsx",
        oldPath: "src/components/AlphaWidget.tsx",
        status: "M",
        plus: 4,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-a\n+b",
      },
      {
        path: "src/utils/RenamedHelper.ts",
        oldPath: "src/legacy/OldHelperName.ts",
        status: "R",
        plus: 0,
        minus: 0,
        patch: "diff --git a/src/legacy/OldHelperName.ts b/src/utils/RenamedHelper.ts",
      },
      {
        path: "src/other/Beta.ts",
        oldPath: "src/other/Beta.ts",
        status: "A",
        plus: 10,
        minus: 0,
        patch: "@@ -0,0 +1,2 @@\n+x\n+y",
      },
    ];

    const byPath = filterAndSortMrFiles({
      files,
      readPaths: new Set(),
      searchQuery: "  ALPHA ",
      unreadOnly: false,
      sortByChurn: false,
      viewMode: "tree",
    });
    assert.deepEqual(
      byPath.filtered.map((f) => f.path),
      ["src/components/AlphaWidget.tsx"],
    );
    assert.deepEqual(flattenTreePaths(byPath.treeNodes), byPath.orderedPaths);

    const byOldPath = filterAndSortMrFiles({
      files,
      readPaths: new Set(),
      searchQuery: "oldhelpername",
      unreadOnly: false,
      sortByChurn: false,
      viewMode: "tree",
    });
    assert.deepEqual(
      byOldPath.filtered.map((f) => f.path),
      ["src/utils/RenamedHelper.ts"],
    );
    assert.deepEqual(byOldPath.movedFiles.map((f) => f.path), ["src/utils/RenamedHelper.ts"]);
    assert.deepEqual(byOldPath.changedFiles, []);

    const flatRes = filterAndSortMrFiles({
      files,
      readPaths: new Set(["src/other/Beta.ts"]),
      searchQuery: "",
      unreadOnly: true,
      sortByChurn: true,
      viewMode: "flat",
    });
    assert.deepEqual(flatRes.treeNodes, []);
    assert.deepEqual(flatRes.orderedPaths, [
      "src/components/AlphaWidget.tsx",
      "src/utils/RenamedHelper.ts",
    ]);
  });

  it("invalidates WeakMap caches when file fields are mutated", () => {
    const file: MrFileDiff = {
      path: "src/original/Item.ts",
      oldPath: "src/original/Item.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,1 +1,1 @@\n+const x = 1;",
    };

    assert.equal(classifyFileFunnelStage(file), "l2");
    assert.equal(classifyMoveFile(file), null);
    assert.equal(
      filterAndSortMrFiles({
        files: [file],
        readPaths: new Set(),
        searchQuery: "original",
        unreadOnly: false,
        sortByChurn: false,
        viewMode: "tree",
      }).filtered.length,
      1,
    );

    file.path = "src/moved/NewItem.ts";
    file.oldPath = "src/original/Item.ts";
    file.status = "R";
    file.plus = 0;
    file.minus = 0;
    file.patch = "rename from src/original/Item.ts\nrename to src/moved/NewItem.ts";

    assert.equal(classifyMoveFile(file), "pure_move");
    assert.equal(classifyFileFunnelStage(file), "l0");
    assert.equal(
      filterAndSortMrFiles({
        files: [file],
        readPaths: new Set(),
        searchQuery: "newitem",
        unreadOnly: false,
        sortByChurn: false,
        viewMode: "tree",
      }).filtered.length,
      1,
    );
  });

  it("reuses precomputed scopeFiles and keeps 756-file repeated searches fast", () => {
    const makePatch = (i: number) =>
      [
        "@@ -1,20 +1,20 @@",
        ...Array.from({ length: 18 }, (_, k) =>
          k % 3 === 0
            ? `-const a_${i}_${k} = ${k};`
            : k % 3 === 1
              ? `+const a_${i}_${k} = ${k + 1};`
              : ` const keep_${k} = ${k};`,
        ),
      ].join("\n");
    const files: MrFileDiff[] = Array.from({ length: 756 }, (_, i) => ({
      path: `modules/feature_${i % 12}/src/main/kotlin/com/example/service/Component${i}.kt`,
      oldPath:
        i % 10 === 0
          ? `legacy/feature_${i % 12}/src/main/kotlin/com/example/service/Component${i}.kt`
          : `modules/feature_${i % 12}/src/main/kotlin/com/example/service/Component${i}.kt`,
      status: i % 10 === 0 ? "R" : "M",
      plus: 6,
      minus: 6,
      patch: makePatch(i),
    }));

    const scopeFiles = selectScopeFiles({ files });
    const readPaths = new Set<string>();
    const queries = ["c", "co", "com", "comp", "compo", "compon", "compone", "componen", "component"];
    const t0 = performance.now();
    for (const q of queries) {
      const res = filterAndSortMrFiles({
        files,
        scopeFiles,
        readPaths,
        searchQuery: q,
        unreadOnly: false,
        sortByChurn: false,
        viewMode: "tree",
      });
      assert.equal(res.scopeFiles, scopeFiles);
      assert.equal(res.filtered.length, 756);
    }
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 200, `Expected warm 756-file search loop < 200ms, got ${elapsedMs.toFixed(1)}ms`);
  });

  it("wires debounced search, memoized rows, and non-subscribing shortcuts", () => {
    const sidebarSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/FileTreeSidebar.tsx"),
      "utf8",
    );
    const shortcutsSrc = fs.readFileSync(
      path.join(UI_ROOT, "components/mr/workspace/useMrShortcuts.ts"),
      "utf8",
    );

    assert.match(sidebarSrc, /SEARCH_DEBOUNCE_MS\s*=\s*150/);
    assert.match(sidebarSrc, /searchQuery:\s*effectiveSearchQuery/);
    assert.match(sidebarSrc, /const FileTreeRow = memo\(/);
    assert.match(sidebarSrc, /const fileListContent = useMemo\(/);
    assert.doesNotMatch(sidebarSrc, /buildCompressedFileTree/);

    assert.doesNotMatch(shortcutsSrc, /store\.orderedPaths\.value/);
    assert.match(shortcutsSrc, /store\.orderedPaths\.peek\(\)/);
  });
});
