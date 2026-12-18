import type {
  EngineReviewResult,
  MrCommentSide,
  MrFileDiff,
  ReviewHunkItem,
  ReviewRisk,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../types";

export type ParsedDiffLineType = "context" | "add" | "del" | "no_newline";

export interface ParsedDiffLine {
  type: ParsedDiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
}

export interface ParsedDiffHunk {
  index: number;
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedDiffLine[];
}

export interface IntralineSegment {
  text: string;
  changed: boolean;
}

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
  leftSegments?: IntralineSegment[];
  rightSegments?: IntralineSegment[];
}

export interface FileTreeDirNode {
  type: "dir";
  name: string;
  path: string;
  children: FileTreeNode[];
}

export interface FileTreeFileNode {
  type: "file";
  name: string;
  path: string;
  file: MrFileDiff;
}

export type FileTreeNode = FileTreeDirNode | FileTreeFileNode;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export const RISK_WEIGHT: Record<ReviewRisk, number> = {
  high: 4,
  medium: 3,
  low: 2,
  unknown: 1,
  none: 0,
};

export function compareRisk(a: ReviewRisk, b: ReviewRisk): number {
  return RISK_WEIGHT[a] - RISK_WEIGHT[b];
}

export function maxRisk(risks: readonly ReviewRisk[]): ReviewRisk | null {
  let best: ReviewRisk | null = null;
  for (const risk of risks) {
    if (!best || RISK_WEIGHT[risk] > RISK_WEIGHT[best]) {
      best = risk;
    }
  }
  return best;
}

export function riskLabel(risk: ReviewRisk, t: TranslateFn): string {
  switch (risk) {
    case "high":
      return t("mrRiskHigh");
    case "medium":
      return t("mrRiskMedium");
    case "low":
      return t("mrRiskLow");
    case "unknown":
      return t("mrRiskUnknown");
    case "none":
    default:
      return t("mrRiskNone");
  }
}

export function getRiskBadgeClass(risk: ReviewRisk): string {
  return `mr-risk-pill mr-risk-${risk}`;
}

export function getFileSummaryRisk(
  engineReviews: readonly EngineReviewResult[],
  synthesis: SynthesizedReviewResult | null,
): ReviewRisk | null {
  if (synthesis && synthesis.items.length > 0) {
    return maxRisk(synthesis.items.map((item) => item.risk));
  }
  const allRisks: ReviewRisk[] = [];
  for (const eng of engineReviews) {
    if (eng.error) continue;
    for (const item of eng.items) {
      allRisks.push(item.risk);
    }
  }
  return maxRisk(allRisks);
}

export type MoveClassification = "pure_move" | "mechanical_move" | "edited_move";

const IMPORT_OR_COMMENT_LINE_RE =
  /^\s*(package\s+|import\s+|from\s+[\w."']|export\s+.*\s+from\s+|#include\s+|#import\s+|using\s+|namespace\s+|\/\/|\/\*|\*)/;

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
  // Also align shared interior segments (e.g. `com/...` when top-level module also moved)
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

export function classifyMoveFile(file: MrFileDiff): MoveClassification | null {
  if (file.status !== "R" && (!file.oldPath || file.oldPath === file.path)) {
    return null;
  }
  if (file.plus === 0 && file.minus === 0 && !file.patch.includes("@@")) {
    return "pure_move";
  }

  const hunks = parseUnifiedDiffHunks(file.patch);
  if (hunks.length === 0) {
    return file.plus === 0 && file.minus === 0 ? "pure_move" : "edited_move";
  }

  const pairs = buildPathMigrationPairs(file.oldPath || file.path, file.path);

  for (const hunk of hunks) {
    const lines = hunk.lines;
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type !== "del" && lines[i].type !== "add") {
        i += 1;
        continue;
      }
      const dels: string[] = [];
      const adds: string[] = [];
      while (i < lines.length && (lines[i].type === "del" || lines[i].type === "add" || lines[i].type === "no_newline")) {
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

export function isTrivialMoveFile(file: MrFileDiff): boolean {
  const kind = classifyMoveFile(file);
  return kind === "pure_move" || kind === "mechanical_move";
}

export function parseUnifiedDiffHunks(patch: string): ParsedDiffHunk[] {
  if (!patch) return [];
  const hunks: ParsedDiffHunk[] = [];
  let current: ParsedDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const flush = () => {
    if (current) {
      hunks.push(current);
      current = null;
    }
  };

  for (const raw of patch.split("\n")) {
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const match = HUNK_HEADER_RE.exec(clean);
    if (match) {
      flush();
      const oldStart = Number.parseInt(match[1], 10);
      const oldCount = match[2] !== undefined ? Number.parseInt(match[2], 10) : 1;
      const newStart = Number.parseInt(match[3], 10);
      const newCount = match[4] !== undefined ? Number.parseInt(match[4], 10) : 1;
      oldLine = oldStart;
      newLine = newStart;
      current = {
        index: hunks.length + 1,
        header: clean,
        oldStart,
        oldCount,
        newStart,
        newCount,
        lines: [],
      };
      continue;
    }

    if (!current) continue;
    if (clean.startsWith("diff --git ")) {
      flush();
      continue;
    }
    if (clean.startsWith("\\")) {
      current.lines.push({
        type: "no_newline",
        content: clean,
        oldLine: null,
        newLine: null,
      });
    } else if (clean.startsWith("+")) {
      current.lines.push({
        type: "add",
        content: clean.slice(1),
        oldLine: null,
        newLine,
      });
      newLine += 1;
    } else if (clean.startsWith("-")) {
      current.lines.push({
        type: "del",
        content: clean.slice(1),
        oldLine,
        newLine: null,
      });
      oldLine += 1;
    } else if (clean.startsWith(" ")) {
      current.lines.push({
        type: "context",
        content: clean.slice(1),
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  flush();
  return hunks;
}

export function computeIntralineHighlight(
  oldText: string,
  newText: string,
): { left: IntralineSegment[]; right: IntralineSegment[] } {
  if (oldText === newText) {
    return {
      left: oldText ? [{ text: oldText, changed: false }] : [],
      right: newText ? [{ text: newText, changed: false }] : [],
    };
  }
  if (oldText.length > 2000 || newText.length > 2000) {
    return {
      left: oldText ? [{ text: oldText, changed: false }] : [],
      right: newText ? [{ text: newText, changed: false }] : [],
    };
  }

  const minLen = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix += 1;
  }

  if (prefix + suffix === 0) {
    return {
      left: oldText ? [{ text: oldText, changed: false }] : [],
      right: newText ? [{ text: newText, changed: false }] : [],
    };
  }

  const buildSegments = (text: string): IntralineSegment[] => {
    const segs: IntralineSegment[] = [];
    if (prefix > 0) {
      segs.push({ text: text.slice(0, prefix), changed: false });
    }
    const mid = text.slice(prefix, text.length - suffix);
    if (mid) {
      segs.push({ text: mid, changed: true });
    }
    if (suffix > 0) {
      segs.push({ text: text.slice(text.length - suffix), changed: false });
    }
    return segs;
  };

  return {
    left: buildSegments(oldText),
    right: buildSegments(newText),
  };
}

export function buildSplitDiffRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }

    if (line.type === "no_newline") {
      rows.push({ left: line, right: null });
      i += 1;
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    // Skip optional no_newline marker attached to deletions
    let delNoNewline: ParsedDiffLine | null = null;
    if (i < lines.length && lines[i].type === "no_newline" && dels.length > 0) {
      delNoNewline = lines[i];
      i += 1;
    }

    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }
    let addNoNewline: ParsedDiffLine | null = null;
    if (i < lines.length && lines[i].type === "no_newline" && adds.length > 0) {
      addNoNewline = lines[i];
      i += 1;
    }

    const pairCount = Math.min(dels.length, adds.length);
    const maxLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < maxLen; k += 1) {
      const left = k < dels.length ? dels[k] : null;
      const right = k < adds.length ? adds[k] : null;
      if (left && right && k < pairCount) {
        const hl = computeIntralineHighlight(left.content, right.content);
        rows.push({
          left,
          right,
          leftSegments: hl.left,
          rightSegments: hl.right,
        });
      } else {
        rows.push({ left, right });
      }
    }

    if (delNoNewline || addNoNewline) {
      rows.push({ left: delNoNewline, right: addNoNewline });
    }
  }

  return rows;
}

/** Pair consecutive del+add lines inside Unified mode for intraline highlights. */
export function computeUnifiedIntralineMap(
  lines: readonly ParsedDiffLine[],
): Map<ParsedDiffLine, IntralineSegment[]> {
  const map = new Map<ParsedDiffLine, IntralineSegment[]>();
  let i = 0;
  while (i < lines.length) {
    if (lines[i].type !== "del") {
      i += 1;
      continue;
    }
    const dels: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "del") {
      dels.push(lines[i]);
      i += 1;
    }
    if (i < lines.length && lines[i].type === "no_newline") {
      i += 1;
    }
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === "add") {
      adds.push(lines[i]);
      i += 1;
    }
    const pairCount = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairCount; k += 1) {
      const hl = computeIntralineHighlight(dels[k].content, adds[k].content);
      map.set(dels[k], hl.left);
      map.set(adds[k], hl.right);
    }
  }
  return map;
}

interface MutableDirNode {
  name: string;
  path: string;
  dirs: Map<string, MutableDirNode>;
  files: FileTreeFileNode[];
}

export type FileTreeFileComparator = (a: MrFileDiff, b: MrFileDiff) => number;

function finalizeDirNode(
  dir: MutableDirNode,
  fileComparator?: FileTreeFileComparator,
): FileTreeDirNode {
  const dirChildren = Array.from(dir.dirs.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((child) => finalizeDirNode(child, fileComparator));
  const fileChildren = [...dir.files].sort(
    fileComparator
      ? (a, b) => fileComparator(a.file, b.file)
      : (a, b) => a.name.localeCompare(b.name),
  );
  let children: FileTreeNode[] = [...dirChildren, ...fileChildren];

  // Fold single-child directory chains (no direct files, exactly 1 sub-directory)
  let foldedName = dir.name;
  let foldedPath = dir.path;
  while (children.length === 1 && children[0].type === "dir") {
    const onlyChild = children[0];
    foldedName = `${foldedName}/${onlyChild.name}`;
    foldedPath = onlyChild.path;
    children = onlyChild.children;
  }

  return {
    type: "dir",
    name: foldedName,
    path: foldedPath,
    children,
  };
}

export function buildCompressedFileTree(
  files: readonly MrFileDiff[],
  fileComparator?: FileTreeFileComparator,
): FileTreeNode[] {
  const root: MutableDirNode = {
    name: "",
    path: "",
    dirs: new Map(),
    files: [],
  };

  for (const file of files) {
    const segments = file.path.split("/").filter(Boolean);
    if (segments.length <= 1) {
      root.files.push({
        type: "file",
        name: segments[0] ?? file.path,
        path: file.path,
        file,
      });
      continue;
    }

    let cursor = root;
    let currentPath = "";
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i];
      currentPath = currentPath ? `${currentPath}/${seg}` : seg;
      let next = cursor.dirs.get(seg);
      if (!next) {
        next = {
          name: seg,
          path: currentPath,
          dirs: new Map(),
          files: [],
        };
        cursor.dirs.set(seg, next);
      }
      cursor = next;
    }
    const fileName = segments[segments.length - 1];
    cursor.files.push({
      type: "file",
      name: fileName,
      path: file.path,
      file,
    });
  }

  const dirs = Array.from(root.dirs.values())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((child) => finalizeDirNode(child, fileComparator));
  const topFiles = [...root.files].sort(
    fileComparator
      ? (a, b) => fileComparator(a.file, b.file)
      : (a, b) => a.name.localeCompare(b.name),
  );
  return [...dirs, ...topFiles];
}

export function collectAllDirPaths(nodes: readonly FileTreeNode[]): string[] {
  const out: string[] = [];
  const walk = (list: readonly FileTreeNode[]) => {
    for (const node of list) {
      if (node.type === "dir") {
        out.push(node.path);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return out;
}

export interface PaginatedHunkSlice {
  hunk: ParsedDiffHunk;
  lines: ParsedDiffLine[];
  isHunkStart: boolean;
  isHunkEnd: boolean;
}

export interface PaginatedDiffResult {
  page: number;
  totalPages: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  slices: PaginatedHunkSlice[];
}

export const DEFAULT_DIFF_PAGE_LINES = 1000;

export function paginateDiffHunks(
  hunks: readonly ParsedDiffHunk[],
  requestedPage: number,
  pageSize = DEFAULT_DIFF_PAGE_LINES,
): PaginatedDiffResult {
  let totalLines = 0;
  for (const h of hunks) {
    totalLines += Math.max(1, h.lines.length);
  }
  const safePageSize = Math.max(1, pageSize);
  const totalPages = Math.max(1, Math.ceil(totalLines / safePageSize));
  const page = Math.min(Math.max(1, requestedPage), totalPages);
  const pageStart = (page - 1) * safePageSize;
  const pageEnd = pageStart + safePageSize;

  const slices: PaginatedHunkSlice[] = [];
  let cursor = 0;

  for (const hunk of hunks) {
    const hunkLen = Math.max(1, hunk.lines.length);
    const hunkStart = cursor;
    const hunkEnd = cursor + hunkLen;
    cursor = hunkEnd;

    if (hunkEnd <= pageStart || hunkStart >= pageEnd) {
      continue;
    }

    const localStart = Math.max(0, pageStart - hunkStart);
    const localEnd = Math.min(hunk.lines.length, pageEnd - hunkStart);
    slices.push({
      hunk,
      lines: hunk.lines.slice(localStart, localEnd),
      isHunkStart: localStart === 0,
      isHunkEnd: localEnd >= hunk.lines.length,
    });
  }

  const startLine = totalLines === 0 ? 0 : pageStart + 1;
  const endLine = totalLines === 0 ? 0 : Math.min(totalLines, pageEnd);

  return {
    page,
    totalPages,
    totalLines,
    startLine,
    endLine,
    slices,
  };
}

export function getReviewFindingKey(item: ReviewHunkItem): string {
  if (item.id && item.id.trim()) {
    return item.id.trim();
  }
  return `${item.hunk}:${item.side ?? ""}:${item.newLine ?? item.oldLine ?? 0}:${item.reason.slice(0, 48)}`;
}

export function upsertReviewItems(
  existing: readonly ReviewHunkItem[],
  incoming: readonly ReviewHunkItem[],
): ReviewHunkItem[] {
  const map = new Map<string, ReviewHunkItem>();
  for (const item of existing) {
    map.set(getReviewFindingKey(item), item);
  }
  for (const item of incoming) {
    map.set(getReviewFindingKey(item), item);
  }
  return Array.from(map.values());
}

export function formatFindingAdoptedBody(item: ReviewHunkItem, t: TranslateFn): string {
  const title = item.title?.trim() ?? "";
  const reason = item.reason.trim();
  const suggestion = item.suggestion.trim();
  const bodyCore = title && reason ? `**${title}**\n${reason}` : reason || title;
  if (!suggestion || suggestion.toLowerCase() === "none") {
    return bodyCore;
  }
  if (!bodyCore) {
    return suggestion;
  }
  return `${bodyCore}\n\n${t("mrSuggestionLabel")} ${suggestion}`;
}

export function formatFindingAnchorTag(item: ReviewHunkItem, t: TranslateFn): string | null {
  if (item.side === "file" || item.hunk === 0) {
    return t("mrFileLevelCommentTag");
  }
  const targetSide: "old" | "new" | null =
    item.side === "old"
      ? "old"
      : item.side === "new"
        ? "new"
        : item.newLine !== undefined
          ? "new"
          : item.oldLine !== undefined
            ? "old"
            : null;
  if (targetSide === "old" && item.oldLine !== undefined) {
    if (item.endOldLine !== undefined && item.endOldLine > item.oldLine) {
      return `${t("mrLineCommentTagOld", { line: item.oldLine })}–${item.endOldLine}`;
    }
    return t("mrLineCommentTagOld", { line: item.oldLine });
  }
  if (targetSide === "new" && item.newLine !== undefined) {
    if (item.endNewLine !== undefined && item.endNewLine > item.newLine) {
      return `${t("mrLineCommentTagNew", { line: item.newLine })}–${item.endNewLine}`;
    }
    return t("mrLineCommentTagNew", { line: item.newLine });
  }
  return null;
}

export function extractLineWindowSnippet(
  hunk: ParsedDiffHunk,
  side?: MrCommentSide,
  oldLine?: number,
  newLine?: number,
  radius = 2,
): string | undefined {
  if (oldLine === undefined && newLine === undefined) return undefined;
  const idx = hunk.lines.findIndex((line) => {
    if (side === "old") {
      return oldLine !== undefined && line.oldLine === oldLine;
    }
    if (newLine !== undefined && line.newLine === newLine) return true;
    if (oldLine !== undefined && line.oldLine === oldLine) return true;
    return false;
  });
  if (idx < 0) return undefined;
  const start = Math.max(0, idx - radius);
  const end = Math.min(hunk.lines.length, idx + radius + 1);
  const formatted = hunk.lines.slice(start, end).map((line) => {
    const prefix = line.type === "add" ? "+" : line.type === "del" ? "-" : " ";
    return `${prefix}${line.content}`;
  });
  return formatted.length > 0 ? formatted.join("\n") : undefined;
}
