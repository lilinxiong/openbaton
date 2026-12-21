import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../../../types.js";
import type { ReviewHunkItem, ReviewRisk } from "../../mr/types.js";
import { mapCodeRabbitSeverity } from "./parser.js";
import { nullableString } from "./runner.js";

export interface CodeRabbitArtifactSeverityEntry {
  fileName: string;
  startLine?: number;
  endLine?: number;
  risk: Exclude<ReviewRisk, "unknown" | "none">;
}

export interface BackfillCodeRabbitArtifactSeveritiesOptions {
  /** Override the `~/.coderabbit/reviews` root directory (useful in tests). */
  reviewsRoot?: string;
  /** Override home directory used to derive `<home>/.coderabbit/reviews`. */
  homeDir?: string;
}

function normalizeArtifactPath(rawPath: string): string {
  return rawPath.trim().replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/, "");
}

function positiveIntOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function extractEntrySeverity(obj: Record<string, unknown>): ReviewRisk {
  const securityFindingSeverity = isRecord(obj.securityFinding)
    ? nullableString(obj.securityFinding.severity)
    : null;
  const rawSeverity =
    nullableString(obj.severity) ??
    securityFindingSeverity ??
    nullableString(obj.risk) ??
    nullableString(obj.level) ??
    undefined;
  return mapCodeRabbitSeverity(rawSeverity);
}

interface ReviewDirCandidate {
  dirPath: string;
  name: string;
  mtimeMs: number;
}

function compareReviewDirCandidatesDesc(
  a: ReviewDirCandidate,
  b: ReviewDirCandidate,
): number {
  const aNumeric = /^\d+$/.test(a.name);
  const bNumeric = /^\d+$/.test(b.name);
  if (aNumeric && bNumeric) {
    const diff = Number(b.name) - Number(a.name);
    if (diff !== 0) return diff;
  }
  const aIso = /^\d{4}-\d{2}-\d{2}/.test(a.name);
  const bIso = /^\d{4}-\d{2}-\d{2}/.test(b.name);
  if (aIso && bIso) {
    const cmp = b.name.localeCompare(a.name);
    if (cmp !== 0) return cmp;
  }
  if (b.mtimeMs !== a.mtimeMs) {
    return b.mtimeMs - a.mtimeMs;
  }
  return b.name.localeCompare(a.name);
}

function findLatestReviewArtifactDir(repoHashDir: string): string | null {
  let sessionEntries: fs.Dirent[];
  try {
    sessionEntries = fs.readdirSync(repoHashDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates: ReviewDirCandidate[] = [];
  for (const sessionEntry of sessionEntries) {
    if (!sessionEntry.isDirectory()) continue;
    const reviewsDir = path.join(repoHashDir, sessionEntry.name, "reviews");
    let runEntries: fs.Dirent[];
    try {
      runEntries = fs.readdirSync(reviewsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const runEntry of runEntries) {
      if (!runEntry.isDirectory()) continue;
      const runDir = path.join(reviewsDir, runEntry.name);
      try {
        const stat = fs.statSync(runDir);
        candidates.push({
          dirPath: runDir,
          name: runEntry.name,
          mtimeMs: stat.mtimeMs,
        });
      } catch {
        continue;
      }
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort(compareReviewDirCandidatesDesc);
  return candidates[0].dirPath;
}

/**
 * Load parsed severity entries from all `*.json` comment files inside a single
 * CodeRabbit review artifact directory (`~/.coderabbit/reviews/<hash>/*\/reviews/<ts>`).
 */
export function loadCodeRabbitReviewArtifactSeverities(
  reviewDir: string,
): CodeRabbitArtifactSeverityEntry[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(reviewDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const results: CodeRabbitArtifactSeverityEntry[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(".json")) {
      continue;
    }
    const filePath = path.join(reviewDir, entry.name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;

    const rawFile =
      nullableString(parsed.fileName) ??
      nullableString(parsed.file) ??
      nullableString(parsed.path) ??
      nullableString(parsed.filename);
    if (!rawFile) continue;

    const risk = extractEntrySeverity(parsed);
    if (risk === "unknown" || risk === "none") continue;

    const startLine = positiveIntOrUndefined(
      parsed.startLine ?? parsed.start_line ?? parsed.line ?? parsed.newLine ?? parsed.new_line,
    );
    const endLine = positiveIntOrUndefined(
      parsed.endLine ?? parsed.end_line ?? parsed.endNewLine ?? parsed.end_new_line,
    );

    results.push({
      fileName: normalizeArtifactPath(rawFile),
      ...(startLine !== undefined ? { startLine } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      risk,
    });
  }
  return results;
}

function matchEntryRiskForItem(
  candidates: readonly CodeRabbitArtifactSeverityEntry[],
  item: ReviewHunkItem,
): Exclude<ReviewRisk, "unknown" | "none"> | null {
  if (candidates.length === 0) return null;

  const startLine = item.newLine ?? item.oldLine;
  const endLine = item.endNewLine ?? item.endOldLine;

  if (startLine !== undefined && endLine !== undefined) {
    const exactRange = candidates.filter(
      (c) => c.startLine === startLine && c.endLine === endLine,
    );
    if (exactRange.length === 1) return exactRange[0].risk;
    if (exactRange.length > 1) {
      const uniqueRisks = new Set(exactRange.map((c) => c.risk));
      if (uniqueRisks.size === 1) return exactRange[0].risk;
    }
  }

  if (startLine !== undefined) {
    const byStartLine = candidates.filter((c) => c.startLine === startLine);
    if (byStartLine.length === 1) return byStartLine[0].risk;
    if (byStartLine.length > 1) {
      const uniqueRisks = new Set(byStartLine.map((c) => c.risk));
      if (uniqueRisks.size === 1) return byStartLine[0].risk;
    }
  }

  if (candidates.length === 1) {
    return candidates[0].risk;
  }
  return null;
}

/**
 * Backfill `risk` on `risk === "unknown"` CodeRabbit findings by reading the latest
 * local review artifact directory under `~/.coderabbit/reviews/<md5(realpath)[0:8]>`.
 * Errors and missing directories degrade silently and return `0`.
 */
export function backfillCodeRabbitArtifactSeverities(
  reviewCwd: string,
  itemsByFile: ReadonlyMap<string, ReviewHunkItem[]>,
  options?: BackfillCodeRabbitArtifactSeveritiesOptions,
): number {
  let hasUnknown = false;
  for (const items of itemsByFile.values()) {
    if (items.some((item) => item.risk === "unknown")) {
      hasUnknown = true;
      break;
    }
  }
  if (!hasUnknown) return 0;

  try {
    let resolvedCwd: string;
    try {
      resolvedCwd = fs.realpathSync(reviewCwd);
    } catch {
      resolvedCwd = path.resolve(reviewCwd);
    }
    const hash = crypto.createHash("md5").update(resolvedCwd).digest("hex").slice(0, 8);
    const reviewsRoot =
      options?.reviewsRoot ??
      path.join(options?.homeDir ?? os.homedir(), ".coderabbit", "reviews");
    const latestDir = findLatestReviewArtifactDir(path.join(reviewsRoot, hash));
    if (!latestDir) return 0;

    const entries = loadCodeRabbitReviewArtifactSeverities(latestDir);
    if (entries.length === 0) return 0;

    let backfilledCount = 0;
    for (const [filePath, items] of itemsByFile.entries()) {
      if (!items.some((item) => item.risk === "unknown")) continue;
      const targetNorm = normalizeArtifactPath(filePath);
      const exactMatches = entries.filter((e) => e.fileName === targetNorm);
      const suffixMatches = entries.filter(
        (e) =>
          e.fileName.endsWith(`/${targetNorm}`) ||
          targetNorm.endsWith(`/${e.fileName}`),
      );
      const uniqueSuffixFiles = new Set(suffixMatches.map((e) => e.fileName));
      const candidates =
        exactMatches.length > 0
          ? exactMatches
          : uniqueSuffixFiles.size === 1
            ? suffixMatches
            : [];
      if (candidates.length === 0) continue;

      for (const item of items) {
        if (item.risk !== "unknown") continue;
        const resolvedRisk = matchEntryRiskForItem(candidates, item);
        if (resolvedRisk) {
          item.risk = resolvedRisk;
          backfilledCount += 1;
        }
      }
    }
    return backfilledCount;
  } catch {
    return 0;
  }
}
