import type { ChangeTarget } from "../useChangedLineSearch";
import { DEFAULT_DIFF_PAGE_LINES, type ParsedDiffHunk } from "./types";

export function findChangeTargetPage(
  hunks: readonly ParsedDiffHunk[],
  target: Pick<ChangeTarget, "side" | "lineNumber">,
  pageSize = DEFAULT_DIFF_PAGE_LINES,
): number | null {
  let offset = 0;
  for (const hunk of hunks) {
    const index = hunk.lines.findIndex((line) =>
      target.side === "old"
        ? line.type === "del" && line.oldLine === target.lineNumber
        : line.type === "add" && line.newLine === target.lineNumber,
    );
    if (index !== -1) return Math.floor((offset + index) / Math.max(1, pageSize)) + 1;
    offset += Math.max(1, hunk.lines.length);
  }
  return null;
}

export function changeTargetSelector(target: Pick<ChangeTarget, "side" | "lineNumber">): string {
  return `[data-change-${target.side}="${target.lineNumber}"]`;
}
