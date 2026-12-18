import crypto from "node:crypto";
import type {
  MrCommentSide,
  ReviewHunkItem,
  ReviewRisk,
  SynthesisVerdict,
} from "./types.js";

const VALID_RISKS = new Set<ReviewRisk>(["none", "unknown", "low", "medium", "high"]);

const RISK_RANK: Record<ReviewRisk, number> = {
  none: 0,
  unknown: 1,
  low: 2,
  medium: 3,
  high: 4,
};

const VERDICT_SYNONYMS: Record<string, SynthesisVerdict> = {
  adopted: "adopted",
  accepted: "adopted",
  confirmed: "adopted",
  retained: "adopted",
  rejected: "rejected",
  not_adopted: "rejected",
  discarded: "rejected",
  false_positive: "rejected",
  dismissed: "rejected",
  needs_verification: "needs_verification",
  uncertain: "needs_verification",
  pending: "needs_verification",
};

/** Normalize synthesis verdict strings and synonyms into canonical `SynthesisVerdict`. */
export function normalizeSynthesisVerdict(raw: unknown): SynthesisVerdict | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return VERDICT_SYNONYMS[key];
}

/** Normalize an incoming risk string into a valid `ReviewRisk` if recognized. */
export function normalizeReviewRisk(raw: unknown): ReviewRisk | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  return VALID_RISKS.has(key as ReviewRisk) ? (key as ReviewRisk) : undefined;
}

/** Normalize an array (or single non-empty string) into deduplicated trimmed strings. */
export function normalizeStringArray(raw: unknown): string[] | undefined {
  if (Array.isArray(raw)) {
    const out = [
      ...new Set(
        raw
          .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
          .filter(Boolean),
      ),
    ];
    return out.length > 0 ? out : undefined;
  }
  if (typeof raw === "string" && raw.trim()) {
    return [raw.trim()];
  }
  return undefined;
}

/**
 * Resolve risk, verdict, and originalRisk while enforcing the invariant that
 * `verdict === "rejected"` forces `risk = "none"` and captures any prior non-none risk.
 */
export function resolveVerdictAndRisk(params: {
  risk?: unknown;
  verdict?: unknown;
  originalRisk?: unknown;
  defaultRisk?: ReviewRisk;
}): {
  risk: ReviewRisk;
  verdict?: SynthesisVerdict;
  originalRisk?: ReviewRisk;
} {
  const verdict = normalizeSynthesisVerdict(params.verdict);
  const incomingRisk = normalizeReviewRisk(params.risk) ?? params.defaultRisk ?? "unknown";
  const incomingOriginalRisk = normalizeReviewRisk(params.originalRisk);

  if (verdict === "rejected") {
    const originalRisk =
      incomingOriginalRisk ?? (incomingRisk !== "none" ? incomingRisk : undefined);
    return {
      risk: "none",
      verdict,
      ...(originalRisk ? { originalRisk } : {}),
    };
  }

  return {
    risk: incomingRisk,
    ...(verdict ? { verdict } : {}),
    ...(incomingOriginalRisk ? { originalRisk: incomingOriginalRisk } : {}),
  };
}

export interface SynthesisInputFindingRef {
  findingId: string;
  engineName: string;
  item: {
    hunk: number;
    side?: MrCommentSide;
    oldLine?: number;
    newLine?: number;
    endOldLine?: number;
    endNewLine?: number;
    codeSnippet?: string;
    title?: string;
    risk: ReviewRisk;
    reason: string;
    suggestion: string;
  };
}

/**
 * Backfill `sourceEngines` and max `originalRisk` from matched `sourceFindingIds`,
 * and rescue any uncovered non-`none` input findings when the verdict protocol is active
 * or no findings were emitted (while preserving legacy mocks that omit verdict & IDs).
 */
export function reconcileSynthesisFindings(params: {
  emitted: ReadonlyArray<{
    item: ReviewHunkItem;
    sourceFindingIds?: readonly string[];
  }>;
  inputFindings: ReadonlyArray<SynthesisInputFindingRef>;
  filePath?: string;
}): ReviewHunkItem[] {
  const { emitted, inputFindings, filePath } = params;
  const inputById = new Map(inputFindings.map((entry) => [entry.findingId, entry]));
  const coveredIds = new Set<string>();
  const verdictProtocolActive = emitted.some(
    (entry) =>
      entry.item.verdict !== undefined || (entry.sourceFindingIds?.length ?? 0) > 0,
  );

  const out: ReviewHunkItem[] = [];
  for (const entry of emitted) {
    const ids = entry.sourceFindingIds ?? [];
    const matchedRefs = ids
      .map((id) => inputById.get(id))
      .filter((ref): ref is SynthesisInputFindingRef => Boolean(ref));

    for (const ref of matchedRefs) {
      coveredIds.add(ref.findingId);
    }

    const mergedEngines = [
      ...new Set(
        [
          ...(entry.item.sourceEngines ?? []),
          ...matchedRefs.map((ref) => ref.engineName),
        ].filter(Boolean),
      ),
    ];

    let maxInputRisk: ReviewRisk | undefined;
    for (const ref of matchedRefs) {
      if (!maxInputRisk || RISK_RANK[ref.item.risk] > RISK_RANK[maxInputRisk]) {
        maxInputRisk = ref.item.risk;
      }
    }

    const inferredVerdict =
      entry.item.verdict ??
      (ids.length > 0 ? (entry.item.risk === "none" ? "rejected" : "adopted") : undefined);
    const baseOriginalRisk =
      entry.item.originalRisk ??
      (maxInputRisk && maxInputRisk !== "none" ? maxInputRisk : undefined);

    const resolved = resolveVerdictAndRisk({
      risk: entry.item.risk,
      verdict: inferredVerdict,
      originalRisk: baseOriginalRisk,
      defaultRisk: entry.item.risk,
    });

    const nextItem: ReviewHunkItem = {
      ...entry.item,
      risk: resolved.risk,
    };
    if (resolved.verdict) {
      nextItem.verdict = resolved.verdict;
    } else {
      delete nextItem.verdict;
    }
    if (resolved.originalRisk) {
      nextItem.originalRisk = resolved.originalRisk;
    } else {
      delete nextItem.originalRisk;
    }
    if (mergedEngines.length > 0) {
      nextItem.sourceEngines = mergedEngines;
    }
    out.push(nextItem);
  }

  if (verdictProtocolActive || emitted.length === 0) {
    for (const ref of inputFindings) {
      if (ref.item.risk === "none" || coveredIds.has(ref.findingId)) continue;
      out.push({
        ...(filePath ? { id: crypto.randomUUID(), path: filePath } : {}),
        hunk: ref.item.hunk,
        ...(ref.item.side ? { side: ref.item.side } : {}),
        ...(ref.item.oldLine !== undefined ? { oldLine: ref.item.oldLine } : {}),
        ...(ref.item.newLine !== undefined ? { newLine: ref.item.newLine } : {}),
        ...(ref.item.endOldLine !== undefined ? { endOldLine: ref.item.endOldLine } : {}),
        ...(ref.item.endNewLine !== undefined ? { endNewLine: ref.item.endNewLine } : {}),
        ...(ref.item.codeSnippet !== undefined ? { codeSnippet: ref.item.codeSnippet } : {}),
        ...(ref.item.title ? { title: ref.item.title } : {}),
        verdict: "needs_verification",
        risk: "unknown",
        originalRisk: ref.item.risk,
        sourceEngines: [ref.engineName],
        reason: ref.item.reason,
        suggestion: ref.item.suggestion,
      });
    }
  }

  return out;
}
