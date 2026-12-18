/** @jsxImportSource preact */
import type { MrReviewComment, ReviewHunkItem, TranslateFn } from "../../../types";
import type { HunkEngineFindingState, InlineAiFindingEntry } from "../HunkReviewCard";
import { getReviewFindingKey } from "./review-helpers";
import type { IntralineSegment, ParsedDiffHunk, ParsedDiffLine, SplitDiffRow } from "./types";
import type { CommentComposerTarget, DiffViewMode, FileReviewRuntimeState } from "./viewer-types";

export function renderHighlightedSegments(
  segments: readonly IntralineSegment[] | undefined,
  fallbackText: string,
  lineType: "add" | "del" | "context" | "no_newline",
) {
  if (!segments || segments.length === 0) {
    return fallbackText || " ";
  }
  const markClass =
    lineType === "add"
      ? "mr-intraline-mark mr-intraline-add"
      : lineType === "del"
        ? "mr-intraline-mark mr-intraline-del"
        : "mr-intraline-mark";
  return segments.map((seg, idx) =>
    seg.changed ? (
      <mark key={idx} class={markClass}>
        {seg.text}
      </mark>
    ) : (
      <span key={idx}>{seg.text}</span>
    ),
  );
}

export function extractHunkSnippet(hunk: ParsedDiffHunk, maxLines = 8): string | undefined {
  const changed = hunk.lines
    .filter((l) => l.type === "add" || l.type === "del")
    .slice(0, maxLines)
    .map((l) => `${l.type === "add" ? "+" : "-"}${l.content}`);
  if (changed.length > 0) return changed.join("\n");
  const fallback = hunk.lines
    .filter((l) => l.type === "context")
    .slice(0, maxLines)
    .map((l) => ` ${l.content}`);
  return fallback.length > 0 ? fallback.join("\n") : undefined;
}

export function formatCommentLocationLabel(comment: MrReviewComment, t: TranslateFn): string {
  if (comment.side === "file") {
    return t("mrFileLevelCommentTag");
  }
  if (comment.side === "old" && comment.oldLine !== undefined) {
    return t("mrLineCommentTagOld", { line: comment.oldLine });
  }
  if (comment.newLine !== undefined) {
    return t("mrLineCommentTagNew", { line: comment.newLine });
  }
  if (comment.oldLine !== undefined) {
    return t("mrLineCommentTagOld", { line: comment.oldLine });
  }
  if (comment.hunkIndex !== undefined) {
    return t("mrHunkCommentTag", { index: comment.hunkIndex });
  }
  return t("mrFileLevelCommentTag");
}

export function isSameLineTarget(
  a: CommentComposerTarget,
  hunkIndex: number,
  side: "old" | "new",
  lineNum: number,
): boolean {
  if (a.kind !== "line" || a.hunkIndex !== hunkIndex || a.side !== side) return false;
  return side === "old" ? a.oldLine === lineNum : a.newLine === lineNum;
}

export function resolveFindingLineTarget(
  item: ReviewHunkItem,
): { side: "old" | "new"; line: number } | null {
  if (item.side === "file" || item.hunk === 0) return null;
  const targetOld = item.endOldLine ?? item.oldLine;
  const targetNew = item.endNewLine ?? item.newLine;
  if (item.side === "old" && targetOld !== undefined) {
    return { side: "old", line: targetOld };
  }
  if (targetNew !== undefined) {
    return { side: "new", line: targetNew };
  }
  if (targetOld !== undefined) {
    return { side: "old", line: targetOld };
  }
  return null;
}

export function doesFindingMatchUnifiedLine(item: ReviewHunkItem, line: ParsedDiffLine): boolean {
  const target = resolveFindingLineTarget(item);
  if (!target) return false;
  if (target.side === "old") {
    return (line.type === "del" || line.type === "context") && line.oldLine === target.line;
  }
  return (line.type === "add" || line.type === "context") && line.newLine === target.line;
}

export function doesFindingMatchSplitRow(
  item: ReviewHunkItem,
  left: ParsedDiffLine | null,
  right: ParsedDiffLine | null,
): boolean {
  const target = resolveFindingLineTarget(item);
  if (!target) return false;
  if (target.side === "old") {
    return left !== null && left.oldLine !== null && left.oldLine === target.line;
  }
  return right !== null && right.newLine !== null && right.newLine === target.line;
}

export function collectFileLevelAiFindings(
  reviewState: FileReviewRuntimeState | null,
  enginePresetsById: ReadonlyMap<string, string> | undefined,
  showNoneFindings: boolean | undefined,
): InlineAiFindingEntry[] {
  const out: InlineAiFindingEntry[] = [];
  if (reviewState?.synthesis) {
    reviewState.synthesis.items.forEach((item, idx) => {
      if (item.hunk !== 0 && item.side !== "file") return;
      if (item.risk === "none" && !item.verdict && !showNoneFindings) return;
      out.push({
        key: `file:syn:${getReviewFindingKey(item)}:${idx}`,
        kind: "synthesis",
        engineId: reviewState.synthesis!.synthesizerEngineId,
        engineName: reviewState.synthesis!.synthesizerName,
        model: reviewState.synthesis!.model,
        item,
      });
    });
  }
  if (reviewState) {
    for (const eng of reviewState.engineStates) {
      const items = eng.result?.items ?? [];
      items.forEach((item, idx) => {
        if (item.hunk !== 0 && item.side !== "file") return;
        if (item.risk === "none" && !showNoneFindings) return;
        out.push({
          key: `file:eng:${eng.engineId}:${getReviewFindingKey(item)}:${idx}`,
          kind: "engine",
          engineId: eng.engineId,
          engineName: eng.engineName,
          preset: enginePresetsById?.get(eng.engineId),
          model: eng.model ?? eng.result?.model,
          item,
        });
      });
    }
  }
  return out;
}

export interface HunkAnnotations {
  hunkAllComments: MrReviewComment[];
  unifiedLineComments: MrReviewComment[][] | null;
  unifiedLineFindings: InlineAiFindingEntry[][] | null;
  splitRowComments: MrReviewComment[][] | null;
  splitRowFindings: InlineAiFindingEntry[][] | null;
  fallbackSynthesisItems: ReviewHunkItem[];
  hunkEngineStates: HunkEngineFindingState[];
  hunkOnlyComments: MrReviewComment[];
}

export function partitionHunkAnnotations(params: {
  hunk: ParsedDiffHunk;
  sliceLines: readonly ParsedDiffLine[];
  isHunkEnd: boolean;
  diffMode: DiffViewMode;
  splitRows: readonly SplitDiffRow[] | null;
  fileComments: readonly MrReviewComment[];
  reviewState: FileReviewRuntimeState | null;
  enginePresetsById?: ReadonlyMap<string, string>;
  showNoneFindings?: boolean;
}): HunkAnnotations {
  const {
    hunk,
    sliceLines,
    isHunkEnd,
    diffMode,
    splitRows,
    fileComments,
    reviewState,
    enginePresetsById,
    showNoneFindings,
  } = params;

  const hunkAllComments = fileComments.filter(
    (c) => c.hunkIndex === hunk.index && c.side !== "file",
  );
  const matchedLineCommentIds = new Set<string>();

  const findUnifiedLineComments = (line: ParsedDiffLine): MrReviewComment[] => {
    const matched: MrReviewComment[] = [];
    for (const c of hunkAllComments) {
      if (c.oldLine === undefined && c.newLine === undefined) continue;
      const hits =
        line.type === "del"
          ? c.side === "old" && c.oldLine !== undefined && c.oldLine === line.oldLine
          : line.type === "add"
            ? c.side !== "old" && c.newLine !== undefined && c.newLine === line.newLine
            : line.type === "context"
              ? (c.side === "old" && c.oldLine !== undefined && c.oldLine === line.oldLine) ||
                (c.side !== "old" && c.newLine !== undefined && c.newLine === line.newLine)
              : false;
      if (hits) {
        matchedLineCommentIds.add(c.id);
        matched.push(c);
      }
    }
    return matched;
  };

  const findSplitRowComments = (
    left: ParsedDiffLine | null,
    right: ParsedDiffLine | null,
  ): MrReviewComment[] => {
    const matched: MrReviewComment[] = [];
    for (const c of hunkAllComments) {
      if (c.oldLine === undefined && c.newLine === undefined) continue;
      const hitLeft =
        left && left.oldLine !== null && c.side === "old" && c.oldLine === left.oldLine;
      const hitRight =
        right && right.newLine !== null && c.side !== "old" && c.newLine === right.newLine;
      if (hitLeft || hitRight) {
        matchedLineCommentIds.add(c.id);
        matched.push(c);
      }
    }
    return matched;
  };

  const rawHunkSynthesisItems = (reviewState?.synthesis?.items ?? []).filter(
    (it) => it.hunk === hunk.index && it.side !== "file",
  );
  const rawHunkEngineEntries = (reviewState?.engineStates ?? []).map((eng) => ({
    eng,
    items: (eng.result?.items ?? []).filter(
      (it) => it.hunk === hunk.index && it.side !== "file",
    ),
  }));

  const candidateLineFindings: InlineAiFindingEntry[] = [];
  rawHunkSynthesisItems.forEach((item, idx) => {
    if (!resolveFindingLineTarget(item)) return;
    if (item.risk === "none" && !item.verdict && !showNoneFindings) return;
    candidateLineFindings.push({
      key: `h${hunk.index}:syn:${getReviewFindingKey(item)}:${idx}`,
      kind: "synthesis",
      engineId: reviewState!.synthesis!.synthesizerEngineId,
      engineName: reviewState!.synthesis!.synthesizerName,
      model: reviewState!.synthesis!.model,
      item,
    });
  });
  for (const { eng, items } of rawHunkEngineEntries) {
    items.forEach((item, idx) => {
      if (!resolveFindingLineTarget(item)) return;
      if (item.risk === "none" && !showNoneFindings) return;
      candidateLineFindings.push({
        key: `h${hunk.index}:eng:${eng.engineId}:${getReviewFindingKey(item)}:${idx}`,
        kind: "engine",
        engineId: eng.engineId,
        engineName: eng.engineName,
        preset: enginePresetsById?.get(eng.engineId),
        model: eng.model ?? eng.result?.model,
        item,
      });
    });
  }

  // Check against the full hunk.lines so paginated slices don't dump matched findings to hunk end
  const fullHunkMatchedKeys = new Set<string>();
  for (const entry of candidateLineFindings) {
    if (hunk.lines.some((line) => doesFindingMatchUnifiedLine(entry.item, line))) {
      fullHunkMatchedKeys.add(entry.key);
    }
  }

  const sliceMatchedFindingKeys = new Set<string>();
  const unifiedLineComments =
    diffMode === "unified" ? sliceLines.map((line) => findUnifiedLineComments(line)) : null;
  const unifiedLineFindings =
    diffMode === "unified"
      ? sliceLines.map((line) => {
          const matched: InlineAiFindingEntry[] = [];
          for (const entry of candidateLineFindings) {
            if (sliceMatchedFindingKeys.has(entry.key)) continue;
            if (doesFindingMatchUnifiedLine(entry.item, line)) {
              sliceMatchedFindingKeys.add(entry.key);
              matched.push(entry);
            }
          }
          return matched;
        })
      : null;

  const splitRowComments =
    diffMode === "split"
      ? splitRows!.map((row) => findSplitRowComments(row.left, row.right))
      : null;
  const splitRowFindings =
    diffMode === "split"
      ? splitRows!.map((row) => {
          const matched: InlineAiFindingEntry[] = [];
          for (const entry of candidateLineFindings) {
            if (sliceMatchedFindingKeys.has(entry.key)) continue;
            if (doesFindingMatchSplitRow(entry.item, row.left, row.right)) {
              sliceMatchedFindingKeys.add(entry.key);
              matched.push(entry);
            }
          }
          return matched;
        })
      : null;

  const fallbackSynthesisItems = rawHunkSynthesisItems.filter(
    (item, idx) =>
      !fullHunkMatchedKeys.has(`h${hunk.index}:syn:${getReviewFindingKey(item)}:${idx}`),
  );
  const hunkEngineStates: HunkEngineFindingState[] = rawHunkEngineEntries.map(
    ({ eng, items }) => ({
      engineId: eng.engineId,
      engineName: eng.engineName,
      preset: enginePresetsById?.get(eng.engineId),
      model: eng.model ?? eng.result?.model,
      status: eng.status,
      batchDone: eng.batchDone,
      batchTotal: eng.batchTotal,
      items: items.filter(
        (item, idx) =>
          !fullHunkMatchedKeys.has(
            `h${hunk.index}:eng:${eng.engineId}:${getReviewFindingKey(item)}:${idx}`,
          ),
      ),
      error: eng.error ?? eng.result?.error,
    }),
  );

  const hunkOnlyComments = isHunkEnd
    ? hunkAllComments.filter(
        (c) =>
          (c.oldLine === undefined && c.newLine === undefined) ||
          !matchedLineCommentIds.has(c.id),
      )
    : [];

  return {
    hunkAllComments,
    unifiedLineComments,
    unifiedLineFindings,
    splitRowComments,
    splitRowFindings,
    fallbackSynthesisItems,
    hunkEngineStates,
    hunkOnlyComments,
  };
}
