import { isRecord } from "../../../types.js";
import { snapFindingToDiff, type ExtractedHunkContexts } from "../context.js";
import type { ResolvedReviewEngine } from "../engines.js";
import {
  normalizeReviewRisk,
  normalizeStringArray,
  normalizeSynthesisVerdict,
  resolveVerdictAndRisk,
} from "../synthesis-meta.js";
import type {
  EngineReviewContextMeta,
  MrFileDiff,
  ReviewHunkItem,
  ReviewRisk,
} from "../types.js";
import { RISK_ORDER } from "./types.js";

export {
  buildCurrentMrReviewConfigSnapshot,
  computeMrCustomPromptHash,
  engineCacheFields,
  computeMrReviewDrift,
  isSynthesizerProviderDisabled,
} from "./config-drift.js";
export { reconcileIncrementalComments } from "./comment-reconcile.js";

export function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "MR review aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw makeAbortError(signal.reason);
  }
}

export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export function serializePromptRow(item: {
  hunk: number;
  part: number;
  totalParts: number;
  header: string;
  text: string;
  context?: string;
}): Record<string, unknown> {
  return {
    hunk: item.hunk,
    part: item.part,
    totalParts: item.totalParts,
    header: item.header,
    diff: item.text,
    ...(item.context ? { context: item.context } : {}),
  };
}

export function buildReviewResponseSchema(
  itemCount?: number,
): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            hunk: { type: "integer" },
            side: { type: "string", enum: ["old", "new", "file"] },
            oldLine: { type: "integer" },
            newLine: { type: "integer" },
            endOldLine: { type: "integer" },
            endNewLine: { type: "integer" },
            codeSnippet: { type: "string" },
            title: { type: "string" },
            risk: { type: "string", enum: [...RISK_ORDER] },
            reason: { type: "string" },
            suggestion: { type: "string" },
          },
          required: ["hunk", "risk", "reason", "suggestion"],
          additionalProperties: false,
        },
        ...(itemCount !== undefined
          ? { minItems: itemCount, maxItems: itemCount }
          : {}),
      },
    },
    required: ["items"],
    additionalProperties: false,
  };
}

function hasAnyAnchorFields(rawItem: Record<string, unknown>): boolean {
  return (
    rawItem.side !== undefined ||
    rawItem.oldLine !== undefined ||
    rawItem.newLine !== undefined ||
    rawItem.endOldLine !== undefined ||
    rawItem.endNewLine !== undefined ||
    rawItem.codeSnippet !== undefined ||
    rawItem.title !== undefined
  );
}

export function validateReviewItems(
  parsed: unknown,
  expectedHunks: ReadonlySet<number>,
  file?: Pick<MrFileDiff, "path" | "patch">,
): Map<number, ReviewHunkItem> {
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
    throw new Error("Review response must be an object with an items array");
  }

  const byHunk = new Map<number, ReviewHunkItem>();
  for (const rawItem of parsed.items) {
    if (!isRecord(rawItem)) {
      throw new Error("Review response item must be an object");
    }
    const hunk = rawItem.hunk;
    const risk = rawItem.risk;
    const reason = typeof rawItem.reason === "string" ? rawItem.reason.trim() : "";
    const suggestion =
      typeof rawItem.suggestion === "string" ? rawItem.suggestion.trim() : "";

    if (
      typeof hunk !== "number" ||
      !Number.isSafeInteger(hunk) ||
      !expectedHunks.has(hunk)
    ) {
      throw new Error(`Unexpected or invalid hunk number: ${String(hunk)}`);
    }
    if (byHunk.has(hunk)) {
      throw new Error(`Duplicate review item for hunk #${hunk}`);
    }
    if (typeof risk !== "string" || !(RISK_ORDER as readonly string[]).includes(risk)) {
      throw new Error(`Invalid review risk "${String(risk)}" for hunk #${hunk}`);
    }
    if (!reason || !suggestion) {
      throw new Error(`Empty reason or suggestion for hunk #${hunk}`);
    }

    if (file && hasAnyAnchorFields(rawItem)) {
      const snapped = snapFindingToDiff(file, {
        hunk,
        side:
          rawItem.side === "old" || rawItem.side === "new" || rawItem.side === "file"
            ? rawItem.side
            : undefined,
        oldLine: typeof rawItem.oldLine === "number" ? rawItem.oldLine : undefined,
        newLine: typeof rawItem.newLine === "number" ? rawItem.newLine : undefined,
        endOldLine: typeof rawItem.endOldLine === "number" ? rawItem.endOldLine : undefined,
        endNewLine: typeof rawItem.endNewLine === "number" ? rawItem.endNewLine : undefined,
        codeSnippet: typeof rawItem.codeSnippet === "string" ? rawItem.codeSnippet : undefined,
        title: typeof rawItem.title === "string" ? rawItem.title : undefined,
        risk: risk as ReviewRisk,
        reason,
        suggestion,
      });
      byHunk.set(hunk, {
        ...snapped,
        hunk,
        path: undefined,
      });
    } else {
      byHunk.set(hunk, {
        hunk,
        risk: risk as ReviewRisk,
        reason,
        suggestion,
      });
    }
  }

  if (byHunk.size !== expectedHunks.size) {
    const missing = [...expectedHunks].filter((n) => !byHunk.has(n));
    throw new Error(
      `Review response missing hunks: ${missing.join(", ")}`,
    );
  }
  return byHunk;
}

export interface ValidatedSynthesisItem {
  item: ReviewHunkItem;
  sourceFindingIds: string[];
}

export function buildSynthesisResponseSchema(): Record<string, unknown> {
  return {
    type: "object",
    properties: {
      items: {
        type: "array",
        items: {
          type: "object",
          properties: {
            hunk: { type: "integer" },
            side: { type: "string", enum: ["old", "new", "file"] },
            oldLine: { type: "integer" },
            newLine: { type: "integer" },
            endOldLine: { type: "integer" },
            endNewLine: { type: "integer" },
            codeSnippet: { type: "string" },
            title: { type: "string" },
            verdict: {
              type: "string",
              enum: ["adopted", "rejected", "needs_verification"],
            },
            risk: { type: "string", enum: [...RISK_ORDER] },
            originalRisk: { type: "string", enum: [...RISK_ORDER] },
            sourceEngines: { type: "array", items: { type: "string" } },
            sourceFindingIds: { type: "array", items: { type: "string" } },
            reason: { type: "string" },
            suggestion: { type: "string" },
          },
          required: ["hunk", "risk", "reason", "suggestion"],
          additionalProperties: false,
        },
      },
    },
    required: ["items"],
    additionalProperties: false,
  };
}

export function validateSynthesisItems(
  parsed: unknown,
  expectedHunks: ReadonlySet<number>,
  file?: Pick<MrFileDiff, "path" | "patch">,
): ValidatedSynthesisItem[] {
  if (!isRecord(parsed) || !Array.isArray(parsed.items)) {
    throw new Error("Synthesis response must be an object with an items array");
  }

  const out: ValidatedSynthesisItem[] = [];
  for (const rawItem of parsed.items) {
    if (!isRecord(rawItem)) {
      throw new Error("Synthesis response item must be an object");
    }
    const hunk = rawItem.hunk;
    if (
      typeof hunk !== "number" ||
      !Number.isSafeInteger(hunk) ||
      (!expectedHunks.has(hunk) && hunk !== 0)
    ) {
      throw new Error(`Unexpected or invalid hunk number: ${String(hunk)}`);
    }

    const verdict = normalizeSynthesisVerdict(rawItem.verdict);
    const rawRisk = rawItem.risk;
    if (rawRisk !== undefined) {
      if (typeof rawRisk !== "string" || !(RISK_ORDER as readonly string[]).includes(rawRisk)) {
        throw new Error(`Invalid synthesis risk "${String(rawRisk)}" for hunk #${hunk}`);
      }
    } else if (verdict !== "rejected") {
      throw new Error(`Missing synthesis risk for hunk #${hunk}`);
    }

    const reason = typeof rawItem.reason === "string" ? rawItem.reason.trim() : "";
    const rawSuggestion =
      typeof rawItem.suggestion === "string" ? rawItem.suggestion.trim() : "";
    const suggestion = rawSuggestion || (verdict === "rejected" ? "无需修改" : "");
    if (!reason || !suggestion) {
      throw new Error(`Empty reason or suggestion for hunk #${hunk}`);
    }

    const incomingOriginalRisk = normalizeReviewRisk(
      rawItem.originalRisk ?? rawItem.original_risk,
    );
    const resolved = resolveVerdictAndRisk({
      risk: rawRisk ?? "none",
      verdict,
      originalRisk: incomingOriginalRisk,
      defaultRisk: "unknown",
    });
    const sourceEngines = normalizeStringArray(
      rawItem.sourceEngines ?? rawItem.source_engines,
    );
    const sourceFindingIds =
      normalizeStringArray(rawItem.sourceFindingIds ?? rawItem.source_finding_ids) ?? [];

    let item: ReviewHunkItem;
    if (file && hasAnyAnchorFields(rawItem)) {
      const snapped = snapFindingToDiff(file, {
        hunk,
        side:
          rawItem.side === "old" || rawItem.side === "new" || rawItem.side === "file"
            ? rawItem.side
            : undefined,
        oldLine: typeof rawItem.oldLine === "number" ? rawItem.oldLine : undefined,
        newLine: typeof rawItem.newLine === "number" ? rawItem.newLine : undefined,
        endOldLine: typeof rawItem.endOldLine === "number" ? rawItem.endOldLine : undefined,
        endNewLine: typeof rawItem.endNewLine === "number" ? rawItem.endNewLine : undefined,
        codeSnippet: typeof rawItem.codeSnippet === "string" ? rawItem.codeSnippet : undefined,
        title: typeof rawItem.title === "string" ? rawItem.title : undefined,
        risk: resolved.risk,
        verdict: resolved.verdict,
        originalRisk: resolved.originalRisk,
        sourceEngines,
        reason,
        suggestion,
      });
      item = {
        ...snapped,
        hunk:
          snapped.side === "file" && hunk !== 0 && rawItem.side !== "file"
            ? hunk
            : snapped.hunk,
        path: undefined,
      };
    } else {
      item = {
        hunk,
        risk: resolved.risk,
        reason,
        suggestion,
        ...(resolved.verdict ? { verdict: resolved.verdict } : {}),
        ...(resolved.originalRisk ? { originalRisk: resolved.originalRisk } : {}),
        ...(sourceEngines ? { sourceEngines } : {}),
      };
    }

    out.push({ item, sourceFindingIds });
  }

  return out;
}

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<{
    resolve: (result: IteratorResult<T>) => void;
    reject: (error: unknown) => void;
  }> = [];
  private closed = false;
  private failure: unknown = null;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve({ value: item, done: false });
    } else {
      this.buffer.push(item);
    }
  }

  finish(): void {
    if (this.closed) return;
    this.closed = true;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.resolve({ value: undefined as unknown as T, done: true });
    }
  }

  fail(error: unknown): void {
    if (this.closed) return;
    this.closed = true;
    this.failure = error;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.reject(error);
    }
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.buffer.length > 0) {
      return { value: this.buffer.shift()!, done: false };
    }
    if (this.failure !== null) {
      const err = this.failure;
      this.failure = null;
      throw err;
    }
    if (this.closed) {
      return { value: undefined as unknown as T, done: true };
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return this;
  }
}

export function summarizeDiffForSynthesis(diffText: string, maxChars = 1200): string {
  if (diffText.length <= maxChars) return diffText;
  return `${diffText.slice(0, maxChars - 16)}\n…[truncated]`;
}

export function isEngineUsableForSynthesis(engine: ResolvedReviewEngine): boolean {
  if (engine.kind === "plugin") {
    return false;
  }
  if (engine.providerId && !engine.enabled) {
    return false;
  }
  if (engine.kind === "builtin-cli") {
    return engine.candidateModels.length > 0;
  }
  if (engine.kind === "local-cli") {
    return engine.cliPreset === "gemini-api" || Boolean(engine.command?.trim());
  }
  return Boolean(engine.hasApiKey && engine.baseUrl && engine.model);
}

export function isCodeRabbitPluginEngine(engine: ResolvedReviewEngine): boolean {
  return engine.kind === "plugin" && engine.id === "coderabbit";
}

export function collectMrChangedPaths(files: readonly MrFileDiff[]): string[] {
  const paths = new Set<string>();
  for (const file of files) {
    const p = file.path?.trim();
    if (p) paths.add(p);
    const oldP = file.oldPath?.trim();
    if (oldP) paths.add(oldP);
  }
  return [...paths];
}

export function toContextMeta(ctx: ExtractedHunkContexts): EngineReviewContextMeta {
  return {
    mode: ctx.mode,
    complete: ctx.complete,
    ...(ctx.truncated ? { truncated: true } : {}),
  };
}

export function normalizePosixPath(p: string): string {
  return p.replaceAll("\\", "/");
}

export function dirOfPath(p: string): string {
  const normalized = normalizePosixPath(p);
  const idx = normalized.lastIndexOf("/");
  return idx > 0 ? normalized.slice(0, idx) : ".";
}
