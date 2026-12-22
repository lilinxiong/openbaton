import { describe, expect, test } from "bun:test";
import { changeTargetSelector, findChangeTargetPage } from "../ui/src/components/mr/diff/change-target";
import { paginateDiffHunks, parseUnifiedDiffHunks } from "../ui/src/components/mr/diff/patch";

describe("changed line jump", () => {
  const hunks = parseUnifiedDiffHunks([
    "@@ -1,3 +1,3 @@",
    " context",
    "-removed",
    "+added",
    " more context",
    "@@ -12,2 +12,2 @@",
    "-second removal",
    "+second addition",
    " context",
  ].join("\n"));

  test("finds the actual page for each changed side across hunk and page boundaries", () => {
    for (const side of ["old", "new"] as const) {
      const type = side === "old" ? "del" : "add";
      for (const hunk of hunks) {
        for (const line of hunk.lines.filter((entry) => entry.type === type)) {
          const lineNumber = side === "old" ? line.oldLine! : line.newLine!;
          const page = findChangeTargetPage(hunks, { side, lineNumber }, 2);
          expect(page).not.toBeNull();
          expect(paginateDiffHunks(hunks, page!, 2).slices.some((slice) =>
            slice.lines.includes(line),
          )).toBe(true);
        }
      }
    }
    expect(findChangeTargetPage(hunks, { side: "old", lineNumber: 2 }, 2)).toBe(1);
    expect(findChangeTargetPage(hunks, { side: "new", lineNumber: 2 }, 2)).toBe(2);
    expect(findChangeTargetPage(hunks, { side: "old", lineNumber: 12 }, 2)).toBe(3);
    expect(findChangeTargetPage(hunks, { side: "new", lineNumber: 12 }, 2)).toBe(3);
  });

  test("ignores context and missing lines", () => {
    expect(findChangeTargetPage(hunks, { side: "old", lineNumber: 1 }, 2)).toBeNull();
    expect(findChangeTargetPage(hunks, { side: "new", lineNumber: 100 }, 2)).toBeNull();
  });

  test("selects the side of a replacement independently", () => {
    expect(changeTargetSelector({ side: "old", lineNumber: 2 })).toBe('[data-change-old="2"]');
    expect(changeTargetSelector({ side: "new", lineNumber: 2 })).toBe('[data-change-new="2"]');
  });
});
