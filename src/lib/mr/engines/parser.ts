import { isRecord } from "../../../types.js";
import {
  normalizeReviewRisk,
  normalizeStringArray,
  normalizeSynthesisVerdict,
} from "../synthesis-meta.js";
import type { MrCommentSide } from "../types.js";
import type {
  ParsedNdjsonFindingEvent,
  ParsedNdjsonStreamEvent,
} from "./types.js";

/** Parse JSON from raw engine output, tolerating Markdown code fences and surrounding prose. */
export function parseJsonResponseText(rawText: string): unknown {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error("Engine returned empty output");
  }

  const candidates: string[] = [trimmed];
  const fenceMatch = trimmed.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      return JSON.parse(candidate);
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `Engine returned invalid JSON: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/** Return true when an engine failure message indicates transient quota, capacity, or model mismatch. */
export function isRetryableModelOrCapacityError(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    /\b429\b/.test(lower) ||
    /\b503\b/.test(lower) ||
    /\b529\b/.test(lower) ||
    lower.includes("quota") ||
    lower.includes("rate limit") ||
    lower.includes("rate_limit") ||
    lower.includes("resource_exhausted") ||
    lower.includes("no capacity") ||
    lower.includes("capacity") ||
    lower.includes("overloaded") ||
    lower.includes("timed out after") ||
    lower.includes("iteration failed") ||
    lower.includes("model_not_found") ||
    lower.includes("model not found") ||
    lower.includes("unknown model") ||
    lower.includes("unsupported model") ||
    lower.includes("model is not supported") ||
    lower.includes("unavailable")
  );
}

function parseOptionalInt(val: unknown): number | undefined {
  return typeof val === "number" && Number.isSafeInteger(val) ? val : undefined;
}

function parseOptionalSide(val: unknown): MrCommentSide | undefined {
  return val === "old" || val === "new" || val === "file" ? val : undefined;
}

function parseOptionalString(val: unknown): string | undefined {
  return typeof val === "string" && val.trim() ? val.trim() : undefined;
}

function normalizeFindingObject(
  raw: Record<string, unknown>,
  fallbackPath?: string,
): ParsedNdjsonFindingEvent {
  const source = isRecord(raw.finding) ? raw.finding : raw;
  const pathStr = parseOptionalString(source.path ?? raw.path) ?? fallbackPath;
  const hunk = parseOptionalInt(source.hunk);
  const side = parseOptionalSide(source.side);
  const oldLine = parseOptionalInt(source.oldLine ?? source.old_line);
  const newLine = parseOptionalInt(source.newLine ?? source.new_line);
  const endOldLine = parseOptionalInt(source.endOldLine ?? source.end_old_line);
  const endNewLine = parseOptionalInt(source.endNewLine ?? source.end_new_line);
  const codeSnippet =
    typeof (source.codeSnippet ?? source.code_snippet) === "string"
      ? String(source.codeSnippet ?? source.code_snippet)
      : undefined;
  const title = parseOptionalString(source.title);
  const rawRisk = parseOptionalString(source.risk);
  const reason = parseOptionalString(source.reason ?? source.message);
  const suggestion = parseOptionalString(source.suggestion);
  const verdict = normalizeSynthesisVerdict(source.verdict ?? raw.verdict);
  const sourceEngines = normalizeStringArray(
    source.sourceEngines ?? source.source_engines ?? raw.sourceEngines ?? raw.source_engines,
  );
  const sourceFindingIds = normalizeStringArray(
    source.sourceFindingIds ??
      source.source_finding_ids ??
      raw.sourceFindingIds ??
      raw.source_finding_ids,
  );
  const incomingOriginalRisk = normalizeReviewRisk(
    source.originalRisk ?? source.original_risk ?? raw.originalRisk ?? raw.original_risk,
  );
  const parsedRawRisk = normalizeReviewRisk(rawRisk);
  const originalRisk =
    verdict === "rejected"
      ? incomingOriginalRisk ??
        (parsedRawRisk && parsedRawRisk !== "none" ? parsedRawRisk : undefined)
      : incomingOriginalRisk;
  const risk = verdict === "rejected" ? "none" : rawRisk;

  return {
    type: "finding",
    ...(pathStr ? { path: pathStr } : {}),
    ...(hunk !== undefined ? { hunk } : {}),
    ...(side ? { side } : {}),
    ...(oldLine !== undefined ? { oldLine } : {}),
    ...(newLine !== undefined ? { newLine } : {}),
    ...(endOldLine !== undefined ? { endOldLine } : {}),
    ...(endNewLine !== undefined ? { endNewLine } : {}),
    ...(codeSnippet !== undefined ? { codeSnippet } : {}),
    ...(title ? { title } : {}),
    ...(risk ? { risk } : {}),
    ...(reason ? { reason } : {}),
    ...(suggestion ? { suggestion } : {}),
    ...(verdict ? { verdict } : {}),
    ...(sourceEngines ? { sourceEngines } : {}),
    ...(originalRisk ? { originalRisk } : {}),
    ...(sourceFindingIds ? { sourceFindingIds } : {}),
  };
}

/**
 * Incremental parser for NDJSON code review streams (`finding`, `file_reviewed`, `summary`)
 * with end-of-stream full-JSON fallback when an engine emits a single JSON envelope instead of NDJSON.
 */
export class NdjsonFindingStreamParser {
  private lineBuffer = "";
  private rawText = "";
  private emittedCount = 0;

  push(chunk: string): ParsedNdjsonStreamEvent[] {
    if (!chunk) return [];
    this.rawText += chunk;
    this.lineBuffer += chunk;
    const events: ParsedNdjsonStreamEvent[] = [];

    let idx = this.lineBuffer.indexOf("\n");
    while (idx !== -1) {
      const line = this.lineBuffer.slice(0, idx);
      this.lineBuffer = this.lineBuffer.slice(idx + 1);
      const parsed = this.parseLine(line);
      if (parsed) {
        this.emittedCount += 1;
        events.push(parsed);
      }
      idx = this.lineBuffer.indexOf("\n");
    }

    return events;
  }

  flush(): ParsedNdjsonStreamEvent[] {
    const events: ParsedNdjsonStreamEvent[] = [];
    if (this.lineBuffer.trim()) {
      const parsed = this.parseLine(this.lineBuffer);
      this.lineBuffer = "";
      if (parsed) {
        this.emittedCount += 1;
        events.push(parsed);
      }
    } else {
      this.lineBuffer = "";
    }

    if (this.emittedCount === 0 && this.rawText.trim()) {
      const fallback = this.parseFallbackJson(this.rawText);
      for (const ev of fallback) {
        this.emittedCount += 1;
        events.push(ev);
      }
    }
    return events;
  }

  private parseLine(rawLine: string): ParsedNdjsonStreamEvent | null {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (!trimmed || trimmed.startsWith("```")) return null;

    let parsed: unknown = null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      const first = trimmed.indexOf("{");
      const last = trimmed.lastIndexOf("}");
      if (first !== -1 && last > first) {
        try {
          parsed = JSON.parse(trimmed.slice(first, last + 1));
        } catch {
          return null;
        }
      }
    }

    if (!isRecord(parsed)) return null;
    return this.interpretObject(parsed);
  }

  private interpretObject(obj: Record<string, unknown>): ParsedNdjsonStreamEvent | null {
    const type = typeof obj.type === "string" ? obj.type.trim() : "";
    if (type === "finding") {
      return normalizeFindingObject(obj);
    }
    if (type === "file_reviewed" || type === "file_done") {
      const filePath = parseOptionalString(obj.path);
      if (!filePath) return null;
      const risk = parseOptionalString(obj.risk);
      const summary = parseOptionalString(obj.summary);
      return {
        type: "file_reviewed",
        path: filePath,
        ...(risk ? { risk } : {}),
        ...(summary ? { summary } : {}),
      };
    }
    if (type === "summary") {
      const summary = parseOptionalString(obj.summary) ?? "";
      const overallRisk = parseOptionalString(obj.overallRisk ?? obj.overall_risk ?? obj.risk);
      return {
        type: "summary",
        summary,
        ...(overallRisk ? { overallRisk } : {}),
      };
    }
    return null;
  }

  private parseFallbackJson(raw: string): ParsedNdjsonStreamEvent[] {
    let parsed: unknown;
    try {
      parsed = parseJsonResponseText(raw);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];

    const direct = this.interpretObject(parsed);
    if (direct) return [direct];

    const out: ParsedNdjsonStreamEvent[] = [];

    if (Array.isArray(parsed.findings)) {
      for (const entry of parsed.findings) {
        if (isRecord(entry)) {
          out.push(normalizeFindingObject(entry));
        }
      }
    }

    if (Array.isArray(parsed.items)) {
      for (const entry of parsed.items) {
        if (isRecord(entry)) {
          out.push(normalizeFindingObject(entry));
        }
      }
    }

    if (Array.isArray(parsed.files)) {
      for (const fileEntry of parsed.files) {
        if (!isRecord(fileEntry)) continue;
        const filePath = parseOptionalString(fileEntry.path);
        const list = Array.isArray(fileEntry.findings)
          ? fileEntry.findings
          : Array.isArray(fileEntry.items)
            ? fileEntry.items
            : [];
        for (const item of list) {
          if (isRecord(item)) {
            out.push(normalizeFindingObject(item, filePath));
          }
        }
        if (filePath) {
          const risk = parseOptionalString(fileEntry.risk);
          const summary = parseOptionalString(fileEntry.summary);
          out.push({
            type: "file_reviewed",
            path: filePath,
            ...(risk ? { risk } : {}),
            ...(summary ? { summary } : {}),
          });
        }
      }
    }

    if (Array.isArray(parsed.files_reviewed)) {
      for (const entry of parsed.files_reviewed) {
        if (typeof entry === "string" && entry.trim()) {
          out.push({ type: "file_reviewed", path: entry.trim() });
        } else if (isRecord(entry)) {
          const filePath = parseOptionalString(entry.path);
          if (filePath) {
            const risk = parseOptionalString(entry.risk);
            const summary = parseOptionalString(entry.summary);
            out.push({
              type: "file_reviewed",
              path: filePath,
              ...(risk ? { risk } : {}),
              ...(summary ? { summary } : {}),
            });
          }
        }
      }
    }

    if (typeof parsed.summary === "string" && parsed.summary.trim()) {
      const overallRisk = parseOptionalString(parsed.overallRisk ?? parsed.overall_risk);
      out.push({
        type: "summary",
        summary: parsed.summary.trim(),
        ...(overallRisk ? { overallRisk } : {}),
      });
    }

    return out;
  }
}

/** Create an incremental line splitter that invokes `onLine` for each newline-delimited record. */
export function createLineBuffer(onLine: (line: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
} {
  let buf = "";
  return {
    push(chunk: string) {
      if (!chunk) return;
      buf += chunk;
      let idx = buf.indexOf("\n");
      while (idx !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        onLine(line);
        idx = buf.indexOf("\n");
      }
    },
    flush() {
      if (buf) {
        const rest = buf;
        buf = "";
        onLine(rest);
      }
    },
  };
}
