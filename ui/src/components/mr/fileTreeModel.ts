import type { FileTriageEntry, MrFileDiff, ReviewRisk, TranslateFn } from "../../types";
import {
  buildCompressedFileTree,
  isTrivialMoveFile,
  parseUnifiedDiffHunks,
  riskLabel,
  type FileTreeNode,
} from "./diffUtils";

export type FileTreeViewMode = "tree" | "flat";
export type FunnelStageFilter = "all" | "prefilter" | "l0" | "l1" | "deep";
export type RiskCategoryFilter = "all" | "risky" | "clean";
export type RiskLevelFilter = "high" | "medium" | "low";

export const EMPTY_RISK_LEVELS: ReadonlySet<RiskLevelFilter> = new Set();

export interface RiskStatsSummary {
  total: number;
  riskyCount: number;
  cleanCount: number;
  p0Count: number;
  p1Count: number;
  p2Count: number;
}

export function isRiskyLevel(risk: ReviewRisk | undefined): risk is RiskLevelFilter {
  return risk === "high" || risk === "medium" || risk === "low";
}

export function matchesRiskFilter(
  risk: ReviewRisk | undefined,
  riskCategory: RiskCategoryFilter,
  selectedRiskLevels?: ReadonlySet<RiskLevelFilter>,
): boolean {
  if (riskCategory === "all") return true;
  if (riskCategory === "clean") return risk === "none";
  if (!isRiskyLevel(risk)) return false;
  if (!selectedRiskLevels || selectedRiskLevels.size === 0) return true;
  return selectedRiskLevels.has(risk);
}

export function getFileRowRiskBadge(
  risk: ReviewRisk,
  t: TranslateFn,
): { label: string; title: string } {
  switch (risk) {
    case "high":
      return { label: t("mrRiskBadgeP0"), title: t("mrRiskTitleP0") };
    case "medium":
      return { label: t("mrRiskBadgeP1"), title: t("mrRiskTitleP1") };
    case "low":
      return { label: t("mrRiskBadgeP2"), title: t("mrRiskTitleP2") };
    default: {
      const label = riskLabel(risk, t);
      return { label, title: label };
    }
  }
}

interface CachedSearchKeys {
  path: string;
  oldPath: string | undefined;
  pathLower: string;
  oldPathLower: string;
}

interface CachedHasHunks {
  patch: string;
  hasHunks: boolean;
}

const fileSearchKeyCache = new WeakMap<MrFileDiff, CachedSearchKeys>();
const fileHasHunksCache = new WeakMap<MrFileDiff, CachedHasHunks>();

function getFileSearchKeys(file: MrFileDiff): CachedSearchKeys {
  const cached = fileSearchKeyCache.get(file);
  if (cached && cached.path === file.path && cached.oldPath === file.oldPath) {
    return cached;
  }
  const next: CachedSearchKeys = {
    path: file.path,
    oldPath: file.oldPath,
    pathLower: file.path.toLowerCase(),
    oldPathLower: file.oldPath ? file.oldPath.toLowerCase() : "",
  };
  fileSearchKeyCache.set(file, next);
  return next;
}

function fileHasDiffHunks(file: MrFileDiff): boolean {
  const cached = fileHasHunksCache.get(file);
  if (cached && cached.patch === file.patch) {
    return cached.hasHunks;
  }
  const hasHunks = parseUnifiedDiffHunks(file.patch).length > 0;
  fileHasHunksCache.set(file, { patch: file.patch, hasHunks });
  return hasHunks;
}

export function classifyFileFunnelStage(
  file: MrFileDiff,
  triageByPath?: ReadonlyMap<string, FileTriageEntry>,
): "l0" | "l1" | "l2" {
  const triage = triageByPath?.get(file.path);
  if (triage?.skipDeepCr) {
    return triage.layer === "l0" ? "l0" : "l1";
  }
  if (isTrivialMoveFile(file) || !fileHasDiffHunks(file)) {
    return "l0";
  }
  return "l2";
}

export function churnComparator(a: MrFileDiff, b: MrFileDiff): number {
  const diff = b.plus + b.minus - (a.plus + a.minus);
  return diff !== 0 ? diff : a.path.localeCompare(b.path);
}

export function selectScopeFiles(params: {
  files: readonly MrFileDiff[];
  hidePureMove?: boolean;
  hideFunnelFiltered?: boolean;
  funnelStageFilter?: FunnelStageFilter;
  triageByPath?: ReadonlyMap<string, FileTriageEntry>;
}): MrFileDiff[] {
  const stageFilter = params.funnelStageFilter ?? "all";
  return params.files.filter((file) => {
    if (params.hidePureMove && isTrivialMoveFile(file)) return false;
    const fileStage = classifyFileFunnelStage(file, params.triageByPath);
    if (params.hideFunnelFiltered && fileStage !== "l2") return false;
    if (stageFilter !== "all") {
      if (stageFilter === "prefilter" && fileStage === "l2") return false;
      if (stageFilter === "l0" && fileStage !== "l0") return false;
      if (stageFilter === "l1" && fileStage !== "l1") return false;
      if (stageFilter === "deep" && fileStage !== "l2") return false;
    }
    return true;
  });
}

export function computeRiskStats(
  scopeFiles: readonly MrFileDiff[],
  riskByPath: ReadonlyMap<string, ReviewRisk>,
): RiskStatsSummary {
  let p0 = 0;
  let p1 = 0;
  let p2 = 0;
  let clean = 0;
  for (const file of scopeFiles) {
    const risk = riskByPath.get(file.path);
    if (risk === "high") p0 += 1;
    else if (risk === "medium") p1 += 1;
    else if (risk === "low") p2 += 1;
    else if (risk === "none") clean += 1;
  }
  return {
    total: scopeFiles.length,
    riskyCount: p0 + p1 + p2,
    cleanCount: clean,
    p0Count: p0,
    p1Count: p1,
    p2Count: p2,
  };
}

export function flattenTreePaths(nodes: readonly FileTreeNode[]): string[] {
  const paths: string[] = [];
  const walk = (list: readonly FileTreeNode[]) => {
    for (const node of list) {
      if (node.type === "file") {
        paths.push(node.path);
      } else {
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return paths;
}

export function filterAndSortMrFiles(params: {
  files: readonly MrFileDiff[];
  scopeFiles?: MrFileDiff[];
  readPaths: ReadonlySet<string>;
  searchQuery: string;
  unreadOnly: boolean;
  hidePureMove?: boolean;
  hideFunnelFiltered?: boolean;
  funnelStageFilter?: FunnelStageFilter;
  triageByPath?: ReadonlyMap<string, FileTriageEntry>;
  riskByPath?: ReadonlyMap<string, ReviewRisk>;
  riskCategory?: RiskCategoryFilter;
  selectedRiskLevels?: ReadonlySet<RiskLevelFilter>;
  sortByChurn: boolean;
  viewMode: FileTreeViewMode;
}): {
  scopeFiles: MrFileDiff[];
  riskFilteredFiles: MrFileDiff[];
  filtered: MrFileDiff[];
  orderedPaths: string[];
  treeNodes: FileTreeNode[];
  changedFiles: MrFileDiff[];
  movedFiles: MrFileDiff[];
} {
  const q = params.searchQuery.trim().toLowerCase();
  // Stage 1: scope exclusions determine the active reviewable denominator and risk counts.
  const scopeFiles = params.scopeFiles ?? selectScopeFiles(params);
  const riskCategory = params.riskCategory ?? "all";
  const riskFilteredFiles =
    riskCategory === "all"
      ? scopeFiles
      : scopeFiles.filter((file) =>
          matchesRiskFilter(
            params.riskByPath?.get(file.path),
            riskCategory,
            params.selectedRiskLevels,
          ),
        );

  // Stage 2: view-level narrowing (unread-only + search query) within the active risk scope.
  const filtered: MrFileDiff[] = [];
  const changedFiles: MrFileDiff[] = [];
  const movedFiles: MrFileDiff[] = [];
  for (const file of riskFilteredFiles) {
    if (params.unreadOnly && params.readPaths.has(file.path)) continue;
    if (q) {
      const keys = getFileSearchKeys(file);
      if (!keys.pathLower.includes(q) && !(keys.oldPathLower && keys.oldPathLower.includes(q))) {
        continue;
      }
    }
    filtered.push(file);
    if (isTrivialMoveFile(file)) {
      movedFiles.push(file);
    } else {
      changedFiles.push(file);
    }
  }

  if (params.sortByChurn) {
    changedFiles.sort(churnComparator);
    movedFiles.sort(churnComparator);
  }

  let orderedPaths: string[];
  let treeNodes: FileTreeNode[];
  if (params.viewMode === "flat") {
    treeNodes = [];
    orderedPaths = [...changedFiles, ...movedFiles].map((f) => f.path);
  } else {
    treeNodes = buildCompressedFileTree(
      filtered,
      params.sortByChurn ? churnComparator : undefined,
    );
    orderedPaths = flattenTreePaths(treeNodes);
  }

  return {
    scopeFiles,
    riskFilteredFiles,
    filtered,
    orderedPaths,
    treeNodes,
    changedFiles,
    movedFiles,
  };
}

export function formatStagePillLabel(funnelStageFilter: FunnelStageFilter, t: TranslateFn): string {
  if (funnelStageFilter === "all") return "";
  const key = `mrFunnelFilterPill_${funnelStageFilter}`;
  const translated = t(key);
  if (translated !== key) return translated;
  if (funnelStageFilter === "l1") return t("mrFunnelPrefilterAiTitle");
  if (funnelStageFilter === "l0") return t("mrFunnelPrefilterRuleTitle");
  return translated;
}
