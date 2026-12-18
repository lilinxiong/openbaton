import type { ResolvedReviewEngine } from "../engines.js";
import type {
  EngineReviewResult,
  MrReviewComment,
  ReviewHunkItem,
  SynthesizedReviewResult,
} from "../types.js";

function normalizeMatchText(text: string | undefined): string {
  return (text ?? "").trim().replace(/\s+/g, " ").toLowerCase();
}

function itemAnchorLine(item: ReviewHunkItem): {
  side: "old" | "new" | "file";
  line?: number;
} {
  if (item.side === "file" || item.hunk === 0) {
    return { side: "file" };
  }
  if (
    item.side === "old" ||
    (item.oldLine !== undefined && item.newLine === undefined)
  ) {
    return { side: "old", line: item.oldLine };
  }
  return { side: "new", line: item.newLine };
}

function commentAnchorLine(comment: MrReviewComment): {
  side: "old" | "new" | "file";
  line?: number;
} {
  if (comment.side === "file") {
    return { side: "file" };
  }
  if (
    comment.side === "old" ||
    (comment.oldLine !== undefined && comment.newLine === undefined)
  ) {
    return { side: "old", line: comment.oldLine };
  }
  if (comment.newLine !== undefined) {
    return { side: "new", line: comment.newLine };
  }
  return { side: "file" };
}

function findingMatchesComment(
  item: ReviewHunkItem,
  comment: MrReviewComment,
): boolean {
  if (item.risk === "none" || item.verdict === "rejected") return false;
  const bodyNorm = normalizeMatchText(comment.body);
  const titleNorm = normalizeMatchText(item.title);
  const reasonNorm = normalizeMatchText(item.reason);
  if (titleNorm && bodyNorm.includes(titleNorm)) {
    return true;
  }
  if (reasonNorm && bodyNorm.includes(reasonNorm)) {
    return true;
  }
  const itemAnchor = itemAnchorLine(item);
  const commentAnchor = commentAnchorLine(comment);
  if (
    itemAnchor.side !== "file" &&
    commentAnchor.side === itemAnchor.side &&
    itemAnchor.line !== undefined &&
    commentAnchor.line !== undefined &&
    itemAnchor.line === commentAnchor.line
  ) {
    return true;
  }
  return false;
}

function matchCommentEngines(
  comment: MrReviewComment,
  targetEngines: readonly ResolvedReviewEngine[],
): ResolvedReviewEngine[] {
  if (comment.sourceEngineId) {
    const byId = targetEngines.filter(
      (e) =>
        e.id === comment.sourceEngineId ||
        (e.providerId ? `provider:${e.providerId}` === comment.sourceEngineId : false),
    );
    if (byId.length > 0) return byId;
    return [];
  }
  if (comment.sourceEngine) {
    const raw = comment.sourceEngine.trim();
    return targetEngines.filter((e) => e.name === raw || e.id === raw);
  }
  return [];
}

/**
 * Reconcile persisted MR comments after an incremental update review:
 * - Prune any comment on paths filtered out by L0/L1.
 * - Prune AI-adopted comments whose source engine/synthesis is gone or no longer reports the issue.
 * - Preserve manual user comments on non-filtered files.
 */
export function reconcileIncrementalComments(params: {
  comments: readonly MrReviewComment[];
  skippedPathSet: ReadonlySet<string>;
  targetEngines: readonly ResolvedReviewEngine[];
  resultsByPath: ReadonlyMap<string, ReadonlyMap<string, EngineReviewResult>>;
  synthesesByPath: ReadonlyMap<string, SynthesizedReviewResult>;
  synthesisEnabled: boolean;
}): { remainingComments: MrReviewComment[]; prunedCommentIds: string[] } {
  const {
    comments,
    skippedPathSet,
    targetEngines,
    resultsByPath,
    synthesesByPath,
    synthesisEnabled,
  } = params;

  const remainingComments: MrReviewComment[] = [];
  const prunedCommentIds: string[] = [];

  for (const comment of comments) {
    if (skippedPathSet.has(comment.path)) {
      prunedCommentIds.push(comment.id);
      continue;
    }

    if (!comment.sourceEngineId && !comment.sourceEngine) {
      remainingComments.push(comment);
      continue;
    }

    const isSynthesisComment =
      comment.sourceEngineId === "__synthesis__" ||
      Boolean(comment.sourceEngine?.endsWith(" (Synthesis)"));

    if (isSynthesisComment) {
      if (!synthesisEnabled) {
        prunedCommentIds.push(comment.id);
        continue;
      }
      const synth = synthesesByPath.get(comment.path);
      if (!synth || !synth.items.some((it) => findingMatchesComment(it, comment))) {
        prunedCommentIds.push(comment.id);
        continue;
      }
      remainingComments.push(comment);
      continue;
    }

    const matchedEngines = matchCommentEngines(comment, targetEngines);
    if (matchedEngines.length === 0) {
      prunedCommentIds.push(comment.id);
      continue;
    }

    const perPathResults = resultsByPath.get(comment.path);
    const hasMatchingFinding = matchedEngines.some((eng) => {
      const review = perPathResults?.get(eng.id);
      if (!review || review.error) return false;
      return review.items.some((it) => findingMatchesComment(it, comment));
    });
    if (!hasMatchingFinding) {
      prunedCommentIds.push(comment.id);
      continue;
    }
    remainingComments.push(comment);
  }

  return { remainingComments, prunedCommentIds };
}
