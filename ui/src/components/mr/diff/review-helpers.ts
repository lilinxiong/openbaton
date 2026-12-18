import type {
  EngineReviewResult,
  ReviewHunkItem,
  ReviewRisk,
  SynthesisVerdict,
  SynthesizedReviewResult,
  TranslateFn,
} from "../../../types";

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

export function resolveSynthesisVerdict(item: ReviewHunkItem): SynthesisVerdict | null {
  if (item.verdict !== undefined) {
    return item.verdict;
  }
  return item.risk !== "none" ? "adopted" : null;
}

export function shouldShowOriginalRisk(item: ReviewHunkItem): boolean {
  if (!item.originalRisk) return false;
  const verdict = resolveSynthesisVerdict(item);
  if (verdict === "rejected") {
    return item.originalRisk !== "none";
  }
  return RISK_WEIGHT[item.originalRisk] > RISK_WEIGHT[item.risk];
}

export function getFileSummaryRisk(
  engineReviews: readonly EngineReviewResult[],
  synthesis: SynthesizedReviewResult | null,
): ReviewRisk | null {
  if (synthesis) {
    const nonNoneRisks = synthesis.items
      .filter((item) => resolveSynthesisVerdict(item) !== "rejected")
      .map((item) => item.risk)
      .filter((risk) => risk !== "none");
    if (nonNoneRisks.length === 0) return "none";
    return maxRisk(nonNoneRisks) ?? "none";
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
