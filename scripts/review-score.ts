import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { ReviewHunkItem } from "../src/lib/mr/types.js";

const defaultGold = resolve(import.meta.dirname, "../benchmarks/code-review-benchmark/golden.jsonl");

export interface GoldComment {
  comment_id: string;
  message: string;
  context_required: string;
  label: "tp" | "fp";
  original_metadata?: { path_in_patch?: boolean };
  location: { file: string; side: string; start_line: number; end_line: number };
}
export interface GoldCase {
  id: string;
  golden_comments: GoldComment[];
}

export async function loadGold(path = defaultGold): Promise<GoldCase[]> {
  const cases: GoldCase[] = [];
  const seen = new Set<string>();
  for (const [index, line] of (await readFile(path, "utf8")).split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    const item = JSON.parse(line) as GoldCase;
    if (!item || typeof item.id !== "string" || seen.has(item.id) || !Array.isArray(item.golden_comments)) {
      throw new Error(`Invalid or duplicate gold case at ${path}:${index + 1}`);
    }
    const ids = new Set<string>();
    for (const comment of item.golden_comments.filter(c => c.context_required === "diff")) {
      if (!comment.comment_id || ids.has(comment.comment_id) || typeof comment.message !== "string" ||
        !["tp", "fp"].includes(comment.label) || typeof comment.location?.file !== "string" ||
        !["left", "right"].includes(comment.location.side) ||
        !Number.isInteger(comment.location.start_line) || !Number.isInteger(comment.location.end_line) ||
        comment.location.start_line > comment.location.end_line) {
        throw new Error(`Invalid diff-only gold comment at ${path}:${index + 1}`);
      }
      ids.add(comment.comment_id);
    }
    seen.add(item.id);
    cases.push({ id: item.id, golden_comments: item.golden_comments });
  }
  return cases;
}

export interface ReviewRun {
  id: string;
  status: string;
  offline?: boolean;
  requiredScope?: string;
  errors?: unknown[];
  syntheses?: Array<{ path: string; result: { items: ReviewHunkItem[]; inputsHash?: string } }>;
}

export type Adjudication = {
  caseId: string;
  findingId: string;
  verdict: "match" | "novel_tp" | "invalid" | "unknown";
  commentId?: string;
  reason: string;
};

function checkAdjudications(input: unknown): asserts input is Adjudication[] {
  if (!Array.isArray(input)) throw new Error("Adjudications must be a JSON array");
  const seen = new Set<string>();
  for (const entry of input) {
    if (!entry || typeof entry.caseId !== "string" || typeof entry.findingId !== "string" ||
      typeof entry.reason !== "string" || !entry.reason.trim() ||
      !["match", "novel_tp", "invalid", "unknown"].includes(entry.verdict) ||
      (entry.verdict === "match" ? typeof entry.commentId !== "string" : entry.commentId !== undefined)) {
      throw new Error("Invalid adjudication");
    }
    const key = JSON.stringify([entry.caseId, entry.findingId]);
    if (seen.has(key)) throw new Error(`Duplicate adjudication for ${entry.caseId}/${entry.findingId}`);
    seen.add(key);
  }
}

export async function loadAdjudications(path: string): Promise<Adjudication[]> {
  const input: unknown = JSON.parse(await readFile(path, "utf8"));
  checkAdjudications(input);
  return input;
}

export type FindingVerdict = "matched_tp" | "matched_fp" | "novel_tp" | "invalid" | "unknown";
export interface ScoredFinding {
  findingId: string;
  path: string;
  item: ReviewHunkItem;
  verdict: FindingVerdict;
  commentId?: string;
  method?: "automatic" | "manual";
  reason?: string;
}

export interface ScoreCounts {
  goldTP: number;
  goldFP: number;
  adopted: number;
  matchedTP: number;
  matchedFP: number;
  novelTP: number;
  invalid: number;
  unknown: number;
  missedTP: number;
}

export interface ScoreMetrics {
  precision: number | null;
  recall: number | null;
  f1: number | null;
  precisionLowerBound: number | null;
  precisionUpperBound: number | null;
}

export type ScoreStatus = "scored" | "pending" | "unscored" | "incomplete" | "failed" | "smoke";
export interface CaseScore {
  id: string;
  status: ScoreStatus;
  reason?: string;
  counts: ScoreCounts;
  metrics: ScoreMetrics;
  findings: ScoredFinding[];
  missingGold: GoldComment[];
}

const emptyCounts = (): ScoreCounts => ({
  goldTP: 0, goldFP: 0, adopted: 0, matchedTP: 0, matchedFP: 0, novelTP: 0, invalid: 0, unknown: 0, missedTP: 0,
});
const emptyMetrics = (): ScoreMetrics => ({
  precision: null, recall: null, f1: null, precisionLowerBound: null, precisionUpperBound: null,
});

function metrics(counts: ScoreCounts): ScoreMetrics {
  const acceptedTP = counts.matchedTP + counts.novelTP;
  const precisionLowerBound = counts.adopted ? acceptedTP / counts.adopted : null;
  const precisionUpperBound = counts.adopted ? (acceptedTP + counts.unknown) / counts.adopted : null;
  const precision = counts.unknown ? null : precisionLowerBound;
  const recall = counts.goldTP && !counts.unknown ? counts.matchedTP / counts.goldTP : null;
  const f1 = precision !== null && recall !== null ? (precision + recall ? 2 * precision * recall / (precision + recall) : 0) : null;
  return { precision, recall, f1, precisionLowerBound, precisionUpperBound };
}

function adopted(run: ReviewRun): ScoredFinding[] {
  const occurrences = new Map<string, number>();
  return (run.syntheses ?? []).flatMap(({ path, result }) => result.items
    .filter(item => item.verdict === "adopted")
    .map(item => {
      const actualPath = item.path ?? path;
      const key = createHash("sha256").update(JSON.stringify([
        actualPath, item.side, item.oldLine, item.newLine, item.endOldLine, item.endNewLine,
        item.title, item.reason, item.suggestion, item.codeSnippet, item.risk,
      ])).digest("hex");
      const ordinal = (occurrences.get(key) ?? 0) + 1;
      occurrences.set(key, ordinal);
      return { findingId: `${key}-${ordinal}`, path: actualPath, item, verdict: "unknown" as const };
    }));
}

function normalized(text: string): string {
  return text.normalize("NFKC").trim().replace(/\s+/g, " ");
}

// Exact wording plus overlapping, same-side file anchors is deliberately strict.
// A location or shared identifier alone cannot establish semantic equivalence.
function automaticMatch(finding: ScoredFinding, gold: GoldComment): boolean {
  const { item, path } = finding;
  const { file, side, start_line, end_line } = gold.location;
  const start = item.side === "old" ? item.oldLine : item.newLine;
  const end = item.side === "old" ? item.endOldLine ?? start : item.endNewLine ?? start;
  if (path !== file || (side === "left" ? item.side !== "old" : item.side !== "new") ||
    start === undefined || end === undefined || start > end_line || end < start_line) return false;
  const message = normalized(gold.message);
  return message.length > 0 && normalized(item.reason) === message;
}

export function scoreCase(run: ReviewRun, goldCase?: GoldCase, adjudications: Adjudication[] = []): CaseScore {
  const findings = adopted(run);
  const counts = emptyCounts();
  const empty = { id: run.id, counts, findings, metrics: emptyMetrics(), missingGold: [] };
  if (run.offline) return { ...empty, status: "smoke", reason: "Offline fixture" };
  // A partial review can still contain final adopted items. Keep their
  // adjudications for the effort metric, never count unresolved labels as misses.
  const partial = run.status === "incomplete";
  if ((!partial && run.status !== "completed") || run.errors?.length || !Array.isArray(run.syntheses) ||
    (!partial && run.syntheses.some(row => row.result.inputsHash?.startsWith("incomplete:")))) {
    return { ...empty, status: "failed", reason: "Review or final synthesis did not complete" };
  }
  if (goldCase && goldCase.id !== run.id) throw new Error("Gold case ID differs from run");
  const gold = goldCase?.golden_comments.filter(comment =>
    comment.context_required === "diff" && comment.original_metadata?.path_in_patch === true) ?? [];
  if (run.requiredScope !== "diff" || !gold.length) {
    return { ...empty, status: "unscored", reason: "No diff-only gold for this diff-only evaluation" };
  }

  checkAdjudications(adjudications);
  const claimed = new Set<string>();
  function match(finding: ScoredFinding, comment: GoldComment, method: "automatic" | "manual", reason: string) {
    if (claimed.has(comment.comment_id)) throw new Error(`Gold comment already matched: ${comment.comment_id}`);
    claimed.add(comment.comment_id);
    finding.verdict = comment.label === "tp" ? "matched_tp" : "matched_fp";
    finding.commentId = comment.comment_id;
    finding.method = method;
    finding.reason = reason;
  }

  for (const decision of adjudications.filter(decision => decision.caseId === run.id)) {
    const finding = findings.find(f => f.findingId === decision.findingId);
    if (!finding) throw new Error(`Unknown finding in adjudication: ${decision.findingId}`);
    if (decision.verdict === "match") {
      const comment = gold.find(g => g.comment_id === decision.commentId);
      if (!comment) throw new Error(`Unknown diff-only gold comment: ${decision.commentId}`);
      match(finding, comment, "manual", decision.reason);
    } else {
      finding.verdict = decision.verdict;
      finding.method = "manual";
      finding.reason = decision.reason;
    }
  }

  const candidates = new Map<ScoredFinding, GoldComment[]>();
  for (const finding of findings.filter(f => !f.method)) {
    candidates.set(finding, gold.filter(g => !claimed.has(g.comment_id) && automaticMatch(finding, g)));
  }
  for (const [finding, matches] of candidates) {
    if (matches.length === 1 && [...candidates.values()].filter(rows => rows.includes(matches[0])).length === 1) {
      match(finding, matches[0], "automatic", "Exact normalized reason and overlapping file/side/line anchor");
    } else {
      finding.reason = "Manual semantic adjudication required";
    }
  }

  const missingGold = gold.filter(g => g.label === "tp" && !claimed.has(g.comment_id));
  counts.goldTP = gold.filter(g => g.label === "tp").length;
  counts.goldFP = gold.filter(g => g.label === "fp").length;
  counts.adopted = findings.length;
  counts.matchedTP = findings.filter(f => f.verdict === "matched_tp").length;
  counts.matchedFP = findings.filter(f => f.verdict === "matched_fp").length;
  counts.novelTP = findings.filter(f => f.verdict === "novel_tp").length;
  counts.invalid = findings.filter(f => f.verdict === "invalid").length;
  counts.unknown = findings.filter(f => f.verdict === "unknown").length;
  if (partial) return { ...empty, status: "incomplete", reason: "Only adopted findings counted for efficiency" };
  counts.missedTP = missingGold.length;
  return { id: run.id, status: counts.unknown ? "pending" : "scored", counts, metrics: metrics(counts), findings, missingGold };
}

export interface ScoreSummary {
  counts: ScoreCounts;
  metrics: ScoreMetrics;
  statusCounts: Record<ScoreStatus, number>;
}

export function summarizeScores(scores: CaseScore[]): ScoreSummary {
  const counts = emptyCounts();
  const statusCounts: Record<ScoreStatus, number> = { scored: 0, pending: 0, unscored: 0, incomplete: 0, failed: 0, smoke: 0 };
  for (const score of scores) {
    statusCounts[score.status]++;
    if (score.status !== "scored" && score.status !== "pending") continue;
    for (const key of Object.keys(counts) as Array<keyof ScoreCounts>) counts[key] += score.counts[key];
  }
  return { counts, metrics: metrics(counts), statusCounts };
}
