import type { MrFileDiff } from "./types.js";

export type MoveClassification = "pure_move" | "mechanical_move" | "edited_move";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const IMPORT_OR_COMMENT_LINE_RE =
  /^\s*(package\s+|import\s+|from\s+[\w."']|export\s+.*\s+from\s+|#include\s+|#import\s+|using\s+|namespace\s+|\/\/|\/\*|\*)/;

interface SimpleDiffLine {
  type: "context" | "add" | "del" | "no_newline";
  content: string;
}

function parseSimpleDiffHunks(patch: string): SimpleDiffLine[][] {
  if (!patch) return [];
  const hunks: SimpleDiffLine[][] = [];
  let current: SimpleDiffLine[] | null = null;

  for (const raw of patch.split("\n")) {
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (HUNK_HEADER_RE.test(clean)) {
      if (current) hunks.push(current);
      current = [];
      continue;
    }
    if (!current) continue;
    if (clean.startsWith("diff --git ")) {
      hunks.push(current);
      current = null;
      continue;
    }
    if (clean.startsWith("\\")) {
      current.push({ type: "no_newline", content: clean });
    } else if (clean.startsWith("+")) {
      current.push({ type: "add", content: clean.slice(1) });
    } else if (clean.startsWith("-")) {
      current.push({ type: "del", content: clean.slice(1) });
    } else if (clean.startsWith(" ")) {
      current.push({ type: "context", content: clean.slice(1) });
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathMigrationPairs(oldPath: string, newPath: string): Array<[string, string]> {
  const dirOf = (p: string) => {
    const idx = p.lastIndexOf("/");
    return idx > 0 ? p.slice(0, idx) : "";
  };
  const oldDir = dirOf(oldPath);
  const newDir = dirOf(newPath);
  const oldSegs = oldDir ? oldDir.split("/").filter(Boolean) : [];
  const newSegs = newDir ? newDir.split("/").filter(Boolean) : [];

  let prefixLen = 0;
  while (
    prefixLen < oldSegs.length &&
    prefixLen < newSegs.length &&
    oldSegs[prefixLen] === newSegs[prefixLen]
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldSegs.length - prefixLen &&
    suffixLen < newSegs.length - prefixLen &&
    oldSegs[oldSegs.length - 1 - suffixLen] === newSegs[newSegs.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const rawPairs: Array<[string, string]> = [];
  const addPair = (o: string, n: string) => {
    if (!o || !n || o === n) return;
    rawPairs.push([o, n]);
    const oDot = o.replace(/\//g, ".");
    const nDot = n.replace(/\//g, ".");
    if (oDot !== o || nDot !== n) {
      rawPairs.push([oDot, nDot]);
    }
  };

  addPair(oldPath, newPath);
  if (oldDir && newDir) {
    addPair(oldDir, newDir);
  }
  for (let k = 1; k <= prefixLen; k += 1) {
    addPair(oldSegs.slice(k).join("/"), newSegs.slice(k).join("/"));
  }
  for (let i = 0; i < oldSegs.length; i += 1) {
    for (let j = 0; j < newSegs.length; j += 1) {
      if (oldSegs[i] === newSegs[j]) {
        const oTail = oldSegs.slice(i).join("/");
        const nTail = newSegs.slice(j).join("/");
        if (oTail.includes("/") || nTail.includes("/")) {
          addPair(oTail, nTail);
        }
      }
    }
  }

  const oDiff = oldSegs.slice(prefixLen, oldSegs.length - suffixLen).join("/");
  const nDiff = newSegs.slice(prefixLen, newSegs.length - suffixLen).join("/");
  addPair(oDiff, nDiff);

  const seen = new Set<string>();
  const unique: Array<[string, string]> = [];
  for (const [o, n] of rawPairs) {
    const key = `${o}\0${n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push([o, n]);
  }
  unique.sort((a, b) => b[0].length - a[0].length);
  return unique;
}

function isMechanicalPathRewritePair(
  delContent: string,
  addContent: string,
  pairs: readonly [string, string][],
): boolean {
  if (delContent === addContent) return true;
  for (const [o, n] of pairs) {
    if (o.includes("/") || o.includes(".")) {
      if (delContent.includes(o) && delContent.split(o).join(n) === addContent) {
        return true;
      }
    } else if (o.length >= 2) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(o)}(?![A-Za-z0-9_])`, "g");
      if (re.test(delContent) && delContent.replace(re, n) === addContent) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Classify a renamed/moved file as a pure move, mechanical path-only migration, or edited move.
 */
export function classifyMoveFile(file: MrFileDiff): MoveClassification | null {
  if (file.status !== "R" && (!file.oldPath || file.oldPath === file.path)) {
    return null;
  }
  if (file.plus === 0 && file.minus === 0 && !file.patch.includes("@@")) {
    return "pure_move";
  }

  const hunks = parseSimpleDiffHunks(file.patch);
  if (hunks.length === 0) {
    return file.plus === 0 && file.minus === 0 ? "pure_move" : "edited_move";
  }

  const pairs = buildPathMigrationPairs(file.oldPath || file.path, file.path);

  for (const lines of hunks) {
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type !== "del" && lines[i].type !== "add") {
        i += 1;
        continue;
      }
      const dels: string[] = [];
      const adds: string[] = [];
      while (
        i < lines.length &&
        (lines[i].type === "del" || lines[i].type === "add" || lines[i].type === "no_newline")
      ) {
        const line = lines[i];
        i += 1;
        if (line.type === "no_newline") continue;
        const trimmed = line.content.trim();
        if (!trimmed) continue;
        if (IMPORT_OR_COMMENT_LINE_RE.test(line.content)) continue;
        if (line.type === "del") dels.push(line.content);
        else adds.push(line.content);
      }

      if (dels.length !== adds.length) {
        return "edited_move";
      }
      for (let k = 0; k < dels.length; k += 1) {
        if (!isMechanicalPathRewritePair(dels[k], adds[k], pairs)) {
          return "edited_move";
        }
      }
    }
  }

  return "mechanical_move";
}

export function isPureMoveFile(file: MrFileDiff): boolean {
  return (
    file.status === "R" &&
    file.plus === 0 &&
    file.minus === 0 &&
    !file.patch.includes("@@")
  );
}

/**
 * Return true when a renamed file is a pure move or mechanical package/import/path-only migration.
 */
export function isTrivialMoveFile(file: MrFileDiff): boolean {
  const kind = classifyMoveFile(file);
  return kind === "pure_move" || kind === "mechanical_move";
}
