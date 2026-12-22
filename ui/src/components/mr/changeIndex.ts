import type { MrFileDiff } from "../../types";
import { parseUnifiedDiffHunks } from "./diff/patch";

export interface ChangeTarget {
  path: string;
  side: "old" | "new";
  lineNumber: number;
}

export interface ChangeHit extends ChangeTarget { text: string }
export interface ChangeResults { hits: ChangeHit[]; total: number }

export function indexChanges(files: readonly Pick<MrFileDiff, "path" | "patch">[]) {
  const index: (ChangeHit & { folded: string })[] = [];
  for (const { path, patch } of files) {
    for (const hunk of parseUnifiedDiffHunks(patch)) {
      for (const line of hunk.lines) {
        if (line.type !== "add" && line.type !== "del") continue;
        const added = line.type === "add";
        const lineNumber = added ? line.newLine : line.oldLine;
        if (lineNumber === null) continue;
        index.push({ path, side: added ? "new" : "old", lineNumber,
          text: line.content, folded: line.content.toLowerCase() });
      }
    }
  }
  return index;
}

export function searchChanges(index: ReturnType<typeof indexChanges>, query: string): ChangeResults {
  const needle = query.trim().toLowerCase();
  const hits: ChangeHit[] = [];
  let total = 0;
  if (!needle) return { hits, total };
  for (const line of index) {
    const offset = line.folded.indexOf(needle);
    if (offset < 0) continue;
    total++;
    // Bound worker-to-UI traffic for common tokens and generated single-line files.
    if (hits.length >= 2000) continue;
    const { path, side, lineNumber, text } = line;
    const start = Math.max(0, offset - 60);
    const end = offset + Math.min(needle.length, 200) + 90;
    hits.push({ path, side, lineNumber,
      text: (start ? "…" : "") + text.slice(start, end) + (end < text.length ? "…" : "") });
  }
  return { hits, total };
}
