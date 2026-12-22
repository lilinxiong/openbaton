import type { MrFileDiff, ReviewRisk } from "../../../types";

export type ParsedDiffLineType = "context" | "add" | "del" | "no_newline";

export interface ParsedDiffLine {
  type: ParsedDiffLineType;
  content: string;
  oldLine: number | null;
  newLine: number | null;
  expandedContext?: true;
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

export type FileTreeFileComparator = (a: MrFileDiff, b: MrFileDiff) => number;

export type MoveClassification = "pure_move" | "mechanical_move" | "edited_move";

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

export type RiskBadgeWeightMap = Record<ReviewRisk, number>;

export const DEFAULT_DIFF_PAGE_LINES = 1000;
