import type {
  EngineReviewResult,
  MrFileDiff,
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

export function isPureMoveFile(file: MrFileDiff): boolean {
  return (
    file.status === "R" &&
    file.plus === 0 &&
    file.minus === 0 &&
    !file.patch.includes("@@")
  );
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
