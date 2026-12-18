import { parsePatch, type StructuredPatch } from "diff";
import { isLfsPointerPatch } from "../lfs.js";
import type { MrFileDiff, MrFileStatus } from "../types.js";

export function isPureMoveFile(
  file: Pick<MrFileDiff, "status" | "plus" | "minus" | "patch">,
): boolean {
  return (
    file.status === "R" &&
    file.plus === 0 &&
    file.minus === 0 &&
    !/(?:^|\n)@@ /m.test(file.patch || "")
  );
}

function countLinesFallback(patch: string): { plus: number; minus: number } {
  let plus = 0;
  let minus = 0;
  let inHunk = false;
  for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }
    if (line.startsWith("@@ ")) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      plus += 1;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      minus += 1;
    }
  }
  return { plus, minus };
}

function countStructuredPatchPlusMinus(
  parsedFiles: readonly StructuredPatch[],
): { plus: number; minus: number } {
  let plus = 0;
  let minus = 0;
  for (const file of parsedFiles) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith("+")) plus += 1;
        else if (line.startsWith("-")) minus += 1;
      }
    }
  }
  return { plus, minus };
}

/** Count added and deleted lines across all hunks in a unified diff patch. */
export function countPatchPlusMinus(patch: string): { plus: number; minus: number } {
  if (!patch || !patch.trim()) return { plus: 0, minus: 0 };
  const normalized = patch.replace(/\r\n/g, "\n");
  try {
    return countStructuredPatchPlusMinus(parsePatch(normalized));
  } catch {
    return countLinesFallback(normalized);
  }
}

function stripGitSidePrefix(rawPath: string | undefined, prefix: "a/" | "b/"): string {
  if (!rawPath || rawPath === "/dev/null") return "";
  return rawPath.startsWith(prefix) ? rawPath.slice(prefix.length) : rawPath;
}

function resolveStatusFromStructuredPatch(parsed: StructuredPatch): MrFileStatus {
  if (parsed.isRename) return "R";
  if (parsed.isCopy || parsed.isCreate) return "A";
  if (parsed.isDelete) return "D";
  if (parsed.oldFileName === "/dev/null" && parsed.newFileName && parsed.newFileName !== "/dev/null") {
    return "A";
  }
  if (parsed.newFileName === "/dev/null" && parsed.oldFileName && parsed.oldFileName !== "/dev/null") {
    return "D";
  }
  return "M";
}

function parseSectionFallback(blockText: string): {
  path: string;
  oldPath: string;
  statusHint: MrFileStatus;
  counts: { plus: number; minus: number };
} | null {
  const lines = blockText.split("\n");
  const rest = lines[0].slice("diff --git ".length);
  const headerMatch = /^a\/(.+?)\s+b\/(.+?)$/.exec(rest);
  let oldPath = headerMatch ? headerMatch[1] : "";
  let newPath = headerMatch ? headerMatch[2] : "";
  let statusHint: MrFileStatus = "M";
  let sawNewMode = false;
  let sawDeletedMode = false;

  for (const line of lines.slice(1)) {
    if (line.startsWith("@@ ")) break;
    if (line.startsWith("new file mode ")) sawNewMode = true;
    else if (line.startsWith("deleted file mode ")) sawDeletedMode = true;
    else if (line.startsWith("rename from ")) {
      oldPath = line.slice("rename from ".length);
      statusHint = "R";
    } else if (line.startsWith("rename to ")) {
      newPath = line.slice("rename to ".length);
      statusHint = "R";
    } else if (line.startsWith("copy from ")) {
      oldPath = line.slice("copy from ".length);
      statusHint = "A";
    } else if (line.startsWith("copy to ")) {
      newPath = line.slice("copy to ".length);
      statusHint = "A";
    } else if (line.startsWith("--- ")) {
      const p = line.slice(4);
      if (p !== "/dev/null" && p.startsWith("a/")) oldPath = p.slice(2);
    } else if (line.startsWith("+++ ")) {
      const p = line.slice(4);
      if (p !== "/dev/null" && p.startsWith("b/")) newPath = p.slice(2);
    }
  }

  if (statusHint === "M") {
    if (sawNewMode) statusHint = "A";
    else if (sawDeletedMode) statusHint = "D";
  }

  const finalPath = newPath || oldPath;
  const finalOldPath = oldPath || finalPath;
  if (!finalPath) return null;

  return {
    path: finalPath,
    oldPath: finalOldPath,
    statusHint,
    counts: countLinesFallback(blockText),
  };
}

function splitDiffGitBlocks(rawPatch: string): string[] {
  if (!rawPatch.trim()) return [];
  const lines = rawPatch.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[][] = [];
  let current: string[] | null = null;

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      if (current) blocks.push(current);
      current = [line];
    } else if (current) {
      current.push(line);
    }
  }
  if (current) blocks.push(current);

  return blocks.map((block) => block.join("\n").replace(/\n+$/, ""));
}

function parseSectionWithJsDiff(blockText: string): {
  path: string;
  oldPath: string;
  statusHint: MrFileStatus;
  counts: { plus: number; minus: number };
} | null {
  try {
    const parsedList = parsePatch(blockText);
    const parsed = parsedList[0];
    if (!parsed) return null;
    const oldPath = stripGitSidePrefix(parsed.oldFileName, "a/");
    const newPath = stripGitSidePrefix(parsed.newFileName, "b/");
    const finalPath = newPath || oldPath;
    const finalOldPath = oldPath || finalPath;
    if (!finalPath) return parseSectionFallback(blockText);
    return {
      path: finalPath,
      oldPath: finalOldPath,
      statusHint: resolveStatusFromStructuredPatch(parsed),
      counts: countStructuredPatchPlusMinus(parsedList),
    };
  } catch {
    return parseSectionFallback(blockText);
  }
}

/**
 * Parse a raw multi-file unified diff string into MrFileDiff[],
 * merging type-change split blocks into status "M" and flagging LFS pointers.
 */
export function parseUnifiedDiff(rawDiff: string): MrFileDiff[] {
  const blocks = splitDiffGitBlocks(rawDiff);
  const byPath = new Map<string, MrFileDiff>();
  const order: string[] = [];

  for (const blockPatch of blocks) {
    const section = parseSectionWithJsDiff(blockPatch);
    if (!section) continue;

    const existing = byPath.get(section.path);
    if (existing) {
      // Type-change or duplicate path section -> merge into "M"
      existing.status = "M";
      existing.plus += section.counts.plus;
      existing.minus += section.counts.minus;
      existing.patch = `${existing.patch}\n${blockPatch}`;
      if (isLfsPointerPatch(existing.patch)) {
        existing.isLfsPointer = true;
      } else {
        delete existing.isLfsPointer;
      }
      continue;
    }

    const entry: MrFileDiff = {
      path: section.path,
      oldPath: section.oldPath,
      status: section.statusHint,
      plus: section.counts.plus,
      minus: section.counts.minus,
      patch: blockPatch,
      ...(isLfsPointerPatch(blockPatch) ? { isLfsPointer: true } : {}),
    };
    byPath.set(section.path, entry);
    order.push(section.path);
  }

  return order.map((p) => byPath.get(p)!);
}
