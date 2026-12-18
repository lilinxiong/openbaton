export {
  DEFAULT_DIFF_PAGE_LINES,
  type FileTreeDirNode,
  type FileTreeFileComparator,
  type FileTreeFileNode,
  type FileTreeNode,
  type IntralineSegment,
  type MoveClassification,
  type PaginatedDiffResult,
  type PaginatedHunkSlice,
  type ParsedDiffHunk,
  type ParsedDiffLine,
  type ParsedDiffLineType,
  type SplitDiffRow,
} from "./diff/types";

export {
  buildSplitDiffRows,
  computeIntralineHighlight,
  computeUnifiedIntralineMap,
  extractLineWindowSnippet,
  paginateDiffHunks,
  parseUnifiedDiffHunks,
} from "./diff/patch";

export { classifyMoveFile, isPureMoveFile, isTrivialMoveFile } from "./diff/move";

export { buildCompressedFileTree, collectAllDirPaths } from "./diff/file-tree";

export {
  compareRisk,
  formatFindingAdoptedBody,
  formatFindingAnchorTag,
  getFileSummaryRisk,
  getReviewFindingKey,
  getRiskBadgeClass,
  maxRisk,
  resolveSynthesisVerdict,
  RISK_WEIGHT,
  riskLabel,
  shouldShowOriginalRisk,
  upsertReviewItems,
} from "./diff/review-helpers";
