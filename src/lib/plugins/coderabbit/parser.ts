import crypto from "node:crypto";
import { isRecord } from "../../../types.js";
import { snapFindingToDiff } from "../../mr/context.js";
import type {
  MrCommentSide,
  MrFileDiff,
  ReviewHunkItem,
  ReviewRisk,
} from "../../mr/types.js";
import { nullableString } from "./runner.js";

export function mapCodeRabbitSeverity(rawSeverity: unknown): ReviewRisk {
  const normalized =
    typeof rawSeverity === "string" ? rawSeverity.trim().toLowerCase() : "";
  if (normalized === "critical" || normalized === "major" || normalized === "high") {
    return "high";
  }
  if (normalized === "minor" || normalized === "medium") {
    return "medium";
  }
  if (normalized === "trivial" || normalized === "info" || normalized === "low") {
    return "low";
  }
  return "unknown";
}

function normalizePosixPath(p: string): string {
  return p.replaceAll("\\", "/");
}

function matchTargetFile(
  rawPath: string | undefined,
  files: readonly MrFileDiff[],
): MrFileDiff | null {
  if (!rawPath) {
    return files.length === 1 ? files[0] : null;
  }
  const clean = normalizePosixPath(rawPath.trim()).replace(/^(?:\.\/|\/)+/, "");
  if (!clean) {
    return files.length === 1 ? files[0] : null;
  }
  const exact = files.find(
    (f) =>
      normalizePosixPath(f.path).replace(/^(?:\.\/|\/)+/, "") === clean ||
      normalizePosixPath(f.oldPath).replace(/^(?:\.\/|\/)+/, "") === clean,
  );
  if (exact) return exact;

  const suffixMatches = files.filter((f) => {
    const norm = normalizePosixPath(f.path).replace(/^(?:\.\/|\/)+/, "");
    return norm.endsWith(`/${clean}`) || clean.endsWith(`/${norm}`);
  });
  if (suffixMatches.length === 1) return suffixMatches[0];
  return null;
}

function positiveIntOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function extractSuggestionText(obj: Record<string, unknown>): string {
  const direct = nullableString(
    obj.suggestion ?? obj.fix ?? obj.recommendation ?? obj.proposedFix,
  );
  if (direct) return direct;
  const committable = obj.committableSuggestion ?? obj.committable_suggestion;
  if (typeof committable === "string" && committable.trim()) {
    return committable.trim();
  }
  if (isRecord(committable)) {
    const inner = nullableString(committable.code ?? committable.diff ?? committable.suggestion);
    if (inner) return inner;
  }
  return "";
}

export function parseCodeRabbitNdjsonFinding(
  obj: Record<string, unknown>,
  eventType: string,
  targetFiles: readonly MrFileDiff[],
): { file: MrFileDiff; item: ReviewHunkItem } | null {
  const rawPath =
    nullableString(obj.file) ??
    nullableString(obj.path) ??
    nullableString(obj.filePath) ??
    nullableString(obj.fileName) ??
    nullableString(obj.filename) ??
    undefined;
  const matched = matchTargetFile(rawPath, targetFiles);
  if (!matched) return null;

  const lineRange = isRecord(obj.lineRange)
    ? obj.lineRange
    : isRecord(obj.lines)
      ? obj.lines
      : undefined;

  const newLine = positiveIntOrUndefined(
    obj.newLine ??
      obj.new_line ??
      obj.line ??
      obj.startLine ??
      obj.start_line ??
      obj.lineNumber ??
      lineRange?.start,
  );
  const endNewLine = positiveIntOrUndefined(
    obj.endNewLine ?? obj.end_new_line ?? obj.endLine ?? obj.end_line ?? lineRange?.end,
  );
  const oldLine = positiveIntOrUndefined(obj.oldLine ?? obj.old_line);
  const endOldLine = positiveIntOrUndefined(obj.endOldLine ?? obj.end_old_line);

  let side: MrCommentSide | undefined;
  if (obj.side === "old" || obj.side === "new" || obj.side === "file") {
    side = obj.side;
  } else if (oldLine !== undefined && newLine === undefined) {
    side = "old";
  }

  const title = nullableString(obj.title ?? obj.shortTitle ?? obj.category) ?? undefined;
  const reason =
    nullableString(
      obj.description ?? obj.message ?? obj.reason ?? obj.comment ?? obj.body ?? obj.title,
    ) ?? "CodeRabbit finding";
  const suggestion = extractSuggestionText(obj);
  const codeSnippet =
    nullableString(obj.codeSnippet ?? obj.code_snippet ?? obj.code ?? obj.snippet) ??
    undefined;
  const securityFindingSeverity = isRecord(obj.securityFinding)
    ? nullableString(obj.securityFinding.severity)
    : null;
  const rawSeverity =
    nullableString(obj.severity) ??
    securityFindingSeverity ??
    nullableString(obj.risk) ??
    nullableString(obj.level) ??
    undefined;
  const risk = mapCodeRabbitSeverity(rawSeverity);

  const snapped = snapFindingToDiff(matched, {
    id: crypto.randomUUID(),
    path: matched.path,
    hunk: 0,
    ...(side ? { side } : {}),
    ...(oldLine !== undefined ? { oldLine } : {}),
    ...(newLine !== undefined ? { newLine } : {}),
    ...(endOldLine !== undefined ? { endOldLine } : {}),
    ...(endNewLine !== undefined ? { endNewLine } : {}),
    ...(codeSnippet ? { codeSnippet } : {}),
    ...(title ? { title } : {}),
    risk,
    reason,
    suggestion,
  });

  return {
    file: matched,
    item: {
      ...snapped,
      id: snapped.id ?? crypto.randomUUID(),
      path: matched.path,
    },
  };
}
