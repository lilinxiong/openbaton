import { normalizeStringArray, resolveVerdictAndRisk } from "../synthesis-meta.js";
import type {
  MrCommentSide,
  MrFileDiff,
  ReviewHunkItem,
  ReviewRisk,
  SynthesisVerdict,
} from "../types.js";
import { parsePatchLines, type ParsedPatchLine } from "./patch-lines.js";

function positiveIntOrUndefined(val: unknown): number | undefined {
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 1 ? val : undefined;
}

function extractFirstNonEmptyLine(snippet: unknown): string {
  if (typeof snippet !== "string") return "";
  for (const line of snippet.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function scoreSnippetMatch(lineContent: string, snippetLine: string): number {
  const a = lineContent.trim();
  const b = snippetLine.trim();
  if (!b) return 0;
  if (a === b) return 2;
  if ((a.length >= 6 && b.includes(a)) || (b.length >= 6 && a.includes(b))) {
    return 1;
  }
  return 0;
}

interface CandidateMatch {
  line: ParsedPatchLine;
  score: number;
  dist?: number;
}

function compareCandidateMatches(
  a: CandidateMatch,
  b: CandidateMatch,
  requestedHunk?: number,
): number {
  if (b.score !== a.score) return b.score - a.score;
  if (a.dist !== undefined && b.dist !== undefined && a.dist !== b.dist) {
    return a.dist - b.dist;
  }
  if (requestedHunk) {
    const aHunk = a.line.hunkIndex === requestedHunk ? 0 : 1;
    const bHunk = b.line.hunkIndex === requestedHunk ? 0 : 1;
    if (aHunk !== bHunk) return aHunk - bHunk;
  }
  const aChanged = a.line.kind !== "context" ? 0 : 1;
  const bChanged = b.line.kind !== "context" ? 0 : 1;
  return aChanged - bChanged;
}

export function snapFindingToDiff(
  file: Pick<MrFileDiff, "path" | "patch">,
  rawFinding: Omit<Partial<ReviewHunkItem>, "risk" | "verdict" | "originalRisk"> & {
    hunk?: number;
    risk?: ReviewRisk | string;
    verdict?: SynthesisVerdict | string;
    originalRisk?: ReviewRisk | string;
    reason?: string;
    suggestion?: string;
  },
): ReviewHunkItem {
  const { risk, verdict, originalRisk } = resolveVerdictAndRisk({
    risk: rawFinding.risk,
    verdict: rawFinding.verdict,
    originalRisk: rawFinding.originalRisk,
  });
  const sourceEngines = normalizeStringArray(rawFinding.sourceEngines);
  const reason = typeof rawFinding.reason === "string" ? rawFinding.reason.trim() : "";
  const suggestion = typeof rawFinding.suggestion === "string" ? rawFinding.suggestion.trim() : "";
  const id = typeof rawFinding.id === "string" && rawFinding.id.trim() ? rawFinding.id.trim() : undefined;
  const title =
    typeof rawFinding.title === "string" && rawFinding.title.trim() ? rawFinding.title.trim() : undefined;
  const findingPath =
    typeof rawFinding.path === "string" && rawFinding.path.trim()
      ? rawFinding.path.trim()
      : file.path;
  const rawSnippet =
    typeof rawFinding.codeSnippet === "string" && rawFinding.codeSnippet.trim()
      ? rawFinding.codeSnippet.trim()
      : undefined;

  const fileFallback = (): ReviewHunkItem => ({
    ...(id ? { id } : {}),
    ...(findingPath ? { path: findingPath } : {}),
    hunk: 0,
    side: "file",
    ...(rawSnippet ? { codeSnippet: rawSnippet } : {}),
    ...(title ? { title } : {}),
    risk,
    reason,
    suggestion,
    ...(verdict ? { verdict } : {}),
    ...(sourceEngines ? { sourceEngines } : {}),
    ...(originalRisk ? { originalRisk } : {}),
  });

  if (rawFinding.side === "file") {
    return fileFallback();
  }

  const diffLines = parsePatchLines(file.patch).filter((l) => l.kind !== "no_newline");
  if (diffLines.length === 0) {
    return fileFallback();
  }

  const requestedHunk = positiveIntOrUndefined(rawFinding.hunk);
  const rawOldLine = positiveIntOrUndefined(rawFinding.oldLine);
  const rawNewLine = positiveIntOrUndefined(rawFinding.newLine);
  const rawEndOldLine = positiveIntOrUndefined(rawFinding.endOldLine);
  const rawEndNewLine = positiveIntOrUndefined(rawFinding.endNewLine);
  const snippetFirstLine = extractFirstNonEmptyLine(rawSnippet);

  const searchOnSide = (
    side: "old" | "new",
    targetLine: number | undefined,
  ): ParsedPatchLine | null => {
    const sideLines = diffLines.filter((l) =>
      side === "new" ? l.newLine !== null : l.oldLine !== null,
    );
    if (sideLines.length === 0) return null;
    const getLineNo = (l: ParsedPatchLine) => (side === "new" ? l.newLine! : l.oldLine!);

    if (targetLine !== undefined) {
      const exactLine =
        (requestedHunk
          ? sideLines.find((l) => l.hunkIndex === requestedHunk && getLineNo(l) === targetLine)
          : undefined) ?? sideLines.find((l) => getLineNo(l) === targetLine);

      if (snippetFirstLine) {
        if (exactLine && scoreSnippetMatch(exactLine.content, snippetFirstLine) > 0) {
          return exactLine;
        }
        const nearby = sideLines
          .map((l) => ({
            line: l,
            score: scoreSnippetMatch(l.content, snippetFirstLine),
            dist: Math.abs(getLineNo(l) - targetLine),
          }))
          .filter((c) => c.score > 0 && c.dist <= 5)
          .sort((a, b) => compareCandidateMatches(a, b, requestedHunk));
        return nearby[0]?.line ?? null;
      }

      return exactLine ?? null;
    }

    if (snippetFirstLine) {
      const matches = sideLines
        .map((l) => ({
          line: l,
          score: scoreSnippetMatch(l.content, snippetFirstLine),
        }))
        .filter((c) => c.score > 0)
        .sort((a, b) => compareCandidateMatches(a, b, requestedHunk));
      return matches[0]?.line ?? null;
    }

    return null;
  };

  let resolvedSide: MrCommentSide | null = null;
  let matched: ParsedPatchLine | null = null;

  if (rawFinding.side === "old") {
    matched = searchOnSide("old", rawOldLine);
    if (matched) resolvedSide = "old";
  } else if (rawFinding.side === "new") {
    matched = searchOnSide("new", rawNewLine);
    if (matched) resolvedSide = "new";
  } else if (rawNewLine !== undefined) {
    matched = searchOnSide("new", rawNewLine);
    if (matched) {
      resolvedSide = "new";
    } else if (rawOldLine !== undefined) {
      matched = searchOnSide("old", rawOldLine);
      if (matched) resolvedSide = "old";
    }
  } else if (rawOldLine !== undefined) {
    matched = searchOnSide("old", rawOldLine);
    if (matched) resolvedSide = "old";
  } else if (snippetFirstLine) {
    matched = searchOnSide("new", undefined);
    if (matched) {
      resolvedSide = "new";
    } else {
      matched = searchOnSide("old", undefined);
      if (matched) resolvedSide = "old";
    }
  }

  if (!matched || !resolvedSide) {
    return fileFallback();
  }

  let outOldLine: number | undefined;
  let outNewLine: number | undefined;
  let outEndOldLine: number | undefined;
  let outEndNewLine: number | undefined;

  if (resolvedSide === "new") {
    outNewLine = matched.newLine!;
    if (matched.kind === "context" && matched.oldLine !== null) {
      outOldLine = matched.oldLine;
    }
    if (rawEndNewLine !== undefined && rawEndNewLine >= outNewLine) {
      const endExists = diffLines.some(
        (l) => l.hunkIndex === matched!.hunkIndex && l.newLine === rawEndNewLine,
      );
      if (endExists) outEndNewLine = rawEndNewLine;
    }
  } else {
    outOldLine = matched.oldLine!;
    if (matched.kind === "context" && matched.newLine !== null) {
      outNewLine = matched.newLine;
    }
    if (rawEndOldLine !== undefined && rawEndOldLine >= outOldLine) {
      const endExists = diffLines.some(
        (l) => l.hunkIndex === matched!.hunkIndex && l.oldLine === rawEndOldLine,
      );
      if (endExists) outEndOldLine = rawEndOldLine;
    }
  }

  return {
    ...(id ? { id } : {}),
    ...(findingPath ? { path: findingPath } : {}),
    hunk: matched.hunkIndex,
    side: resolvedSide,
    ...(outOldLine !== undefined ? { oldLine: outOldLine } : {}),
    ...(outNewLine !== undefined ? { newLine: outNewLine } : {}),
    ...(outEndOldLine !== undefined ? { endOldLine: outEndOldLine } : {}),
    ...(outEndNewLine !== undefined ? { endNewLine: outEndNewLine } : {}),
    codeSnippet: rawSnippet ?? matched.content,
    ...(title ? { title } : {}),
    risk,
    reason,
    suggestion,
    ...(verdict ? { verdict } : {}),
    ...(sourceEngines ? { sourceEngines } : {}),
    ...(originalRisk ? { originalRisk } : {}),
  };
}
