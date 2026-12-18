import crypto from "node:crypto";
import type { ParsedPatchHunk } from "../context.js";
import type {
  EngineReviewResult,
  ReviewHunkItem,
  ReviewRisk,
} from "../types.js";
import { jsonByteLength, serializePromptRow, summarizeDiffForSynthesis } from "./helpers.js";
import {
  CONTEXT_CHARS,
  INPUT_BYTES,
  MAX_HUNKS_PER_BATCH,
  RISK_RANK,
  type BuildHunkBatchesOptions,
  type HunkBatchItem,
  type SynthesisHunkInput,
} from "./types.js";

function splitHunkFragments(
  hunk: ParsedPatchHunk,
  rawContext: string | undefined,
  budget: number,
): HunkBatchItem[] {
  const initialContext =
    typeof rawContext === "string" && rawContext
      ? rawContext.slice(0, CONTEXT_CHARS)
      : "";

  const draftParts: Array<{ part: number; text: string; context?: string }> = [];
  let remaining = hunk.text;
  let part = 1;

  while (true) {
    let partContext = part === 1 && initialContext ? initialContext : "";
    const buildProbe = (diffText: string, ctx: string) => ({
      hunk: hunk.index,
      part,
      totalParts: 999,
      header: hunk.header,
      diff: diffText,
      ...(ctx ? { context: ctx } : {}),
    });

    if (jsonByteLength(buildProbe(remaining, partContext)) <= budget) {
      draftParts.push({
        part,
        text: remaining,
        ...(partContext ? { context: partContext } : {}),
      });
      break;
    }

    let available = budget - jsonByteLength(buildProbe("", partContext));
    if (available < 12 && partContext) {
      const overheadWithoutContext = jsonByteLength(buildProbe("", ""));
      const maxCtxBytes = Math.max(0, budget - overheadWithoutContext - 24);
      if (maxCtxBytes < 32) {
        partContext = "";
      } else {
        partContext = partContext.slice(0, Math.min(partContext.length, maxCtxBytes));
        while (
          partContext.length > 0 &&
          budget - jsonByteLength(buildProbe("", partContext)) < 24
        ) {
          partContext = partContext.slice(0, Math.floor(partContext.length * 0.7));
        }
      }
      available = budget - jsonByteLength(buildProbe("", partContext));
    }

    if (available < 12) {
      throw new Error(
        `Hunk #${hunk.index} header exceeds batch input budget (${budget} bytes)`,
      );
    }

    // Reserve room for JSON string quotes and multi-byte escaping.
    let end = Math.max(1, Math.min(remaining.length, Math.floor(available / 6)));
    while (end < remaining.length) {
      const nextEnd = Math.min(remaining.length, end * 2);
      if (jsonByteLength(remaining.slice(0, nextEnd)) - 2 > available) {
        break;
      }
      end = nextEnd;
    }

    // Binary search exact max character index within [end, min(len, end*2)]
    let lo = end;
    let hi = Math.min(remaining.length, end * 2);
    if (jsonByteLength(remaining.slice(0, lo)) - 2 > available) {
      lo = 1;
      hi = end;
    }
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (jsonByteLength(remaining.slice(0, mid)) - 2 <= available) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    end = Math.max(1, lo);

    if (end < remaining.length) {
      const newline = remaining.lastIndexOf("\n", end - 1);
      if (newline >= Math.floor(end / 2)) {
        end = newline + 1;
      }
    }

    draftParts.push({
      part,
      text: remaining.slice(0, end),
      ...(partContext ? { context: partContext } : {}),
    });
    remaining = remaining.slice(end);
    part += 1;
  }

  const totalParts = draftParts.length;
  return draftParts.map((draft) => ({
    hunk: hunk.index,
    part: draft.part,
    totalParts,
    header: hunk.header,
    text: draft.text,
    ...(draft.context ? { context: draft.context } : {}),
  }));
}

export function buildHunkBatches(
  hunks: readonly ParsedPatchHunk[],
  contexts: Record<number, string> = {},
  options: BuildHunkBatchesOptions = {},
): HunkBatchItem[][] {
  if (hunks.length === 0) return [];
  const filePath = options.filePath ?? "";
  const maxInputBytes = options.maxInputBytes ?? INPUT_BYTES;
  const maxHunksPerBatch = options.maxHunksPerBatch ?? MAX_HUNKS_PER_BATCH;

  const prefixBytes = jsonByteLength({ path: filePath, hunks: [] });
  const fragmentBudget = maxInputBytes - prefixBytes;
  if (fragmentBudget < 64) {
    throw new Error(`Batch input budget too small (${maxInputBytes} bytes)`);
  }

  const batches: HunkBatchItem[][] = [];
  let currentBatch: HunkBatchItem[] = [];
  let currentBytes = prefixBytes;

  for (const hunk of hunks) {
    const fragments = splitHunkFragments(
      hunk,
      contexts[hunk.index],
      fragmentBudget,
    );
    for (const item of fragments) {
      const rowBytes = jsonByteLength(serializePromptRow(item));
      const needsFlush =
        currentBatch.length > 0 &&
        (currentBytes + rowBytes + 1 > maxInputBytes ||
          currentBatch.length >= maxHunksPerBatch ||
          currentBatch[currentBatch.length - 1].hunk === item.hunk);

      if (needsFlush) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = prefixBytes;
      }

      currentBytes += rowBytes + (currentBatch.length > 0 ? 1 : 0);
      currentBatch.push(item);
    }
  }

  if (currentBatch.length > 0) {
    batches.push(currentBatch);
  }
  return batches;
}

export function mergePartResults(
  parts: ReadonlyArray<ReviewHunkItem>,
): ReviewHunkItem {
  if (parts.length === 0) {
    throw new Error("Cannot merge empty hunk part results");
  }
  if (parts.length === 1) {
    return { ...parts[0] };
  }

  let maxRisk: ReviewRisk = parts[0].risk;
  for (const item of parts) {
    if (RISK_RANK[item.risk] > RISK_RANK[maxRisk]) {
      maxRisk = item.risk;
    }
  }

  const relevant = parts
    .map((item, idx) => ({ partNumber: idx + 1, item }))
    .filter(({ item }) => item.risk !== "none" || maxRisk === "none");

  const anchorSource = relevant.find(
    ({ item }) =>
      item.side !== undefined ||
      item.oldLine !== undefined ||
      item.newLine !== undefined ||
      item.codeSnippet !== undefined ||
      item.title !== undefined,
  )?.item;

  return {
    hunk: parts[0].hunk,
    ...(anchorSource?.side ? { side: anchorSource.side } : {}),
    ...(anchorSource?.oldLine !== undefined ? { oldLine: anchorSource.oldLine } : {}),
    ...(anchorSource?.newLine !== undefined ? { newLine: anchorSource.newLine } : {}),
    ...(anchorSource?.endOldLine !== undefined ? { endOldLine: anchorSource.endOldLine } : {}),
    ...(anchorSource?.endNewLine !== undefined ? { endNewLine: anchorSource.endNewLine } : {}),
    ...(anchorSource?.codeSnippet ? { codeSnippet: anchorSource.codeSnippet } : {}),
    ...(anchorSource?.title ? { title: anchorSource.title } : {}),
    risk: maxRisk,
    reason: relevant
      .map(({ partNumber, item }) => `第 ${partNumber} 段：${item.reason}`)
      .join("\n"),
    suggestion: relevant
      .map(({ partNumber, item }) => `第 ${partNumber} 段：${item.suggestion}`)
      .join("\n"),
  };
}

export function computeSynthesisInputsHash(
  synthesizerEngineId: string,
  engineResults: ReadonlyArray<EngineReviewResult>,
  options?: {
    synthesizerModel?: string | null;
    customPromptHash?: string;
  },
): string {
  const normalized = [...engineResults]
    .sort((a, b) => a.engineId.localeCompare(b.engineId))
    .map((engine) => ({
      engineId: engine.engineId,
      model: engine.model,
      items: [...engine.items]
        .sort((a, b) => a.hunk - b.hunk)
        .map((item) => ({
          hunk: item.hunk,
          risk: item.risk,
          reason: item.reason,
          suggestion: item.suggestion,
        })),
    }));

  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        synthesisProtocolVersion: 2,
        synthesizerEngineId,
        ...(options?.synthesizerModel !== undefined
          ? { synthesizerModel: options.synthesizerModel ?? "" }
          : {}),
        ...(options?.customPromptHash !== undefined
          ? { customPromptHash: options.customPromptHash }
          : {}),
        engines: normalized,
      }),
      "utf8",
    )
    .digest("hex");
}

export function buildSynthesisBatches(
  filePath: string,
  hunks: readonly ParsedPatchHunk[],
  succeededEngines: readonly EngineReviewResult[],
): SynthesisHunkInput[][] {
  const engineItemsByHunk = new Map<number, SynthesisHunkInput["findings"]>();
  for (const hunk of hunks) {
    engineItemsByHunk.set(hunk.index, []);
  }
  const hunk0Findings: SynthesisHunkInput["findings"] = [];
  const sortedEngines = [...succeededEngines].sort((a, b) =>
    a.engineId.localeCompare(b.engineId),
  );
  let findingSeq = 0;

  for (const engine of sortedEngines) {
    for (const item of engine.items) {
      const targetList =
        item.hunk > 0 ? engineItemsByHunk.get(item.hunk) : undefined;
      if (!targetList && item.risk === "none") {
        continue;
      }
      const findingId =
        item.risk !== "none" ? `F${(findingSeq += 1)}` : undefined;
      const entry: SynthesisHunkInput["findings"][number] = {
        ...(findingId ? { findingId } : {}),
        engineId: engine.engineId,
        engineName: engine.engineName,
        model: engine.model,
        ...(item.side ? { side: item.side } : {}),
        ...(item.oldLine !== undefined ? { oldLine: item.oldLine } : {}),
        ...(item.newLine !== undefined ? { newLine: item.newLine } : {}),
        ...(item.endOldLine !== undefined ? { endOldLine: item.endOldLine } : {}),
        ...(item.endNewLine !== undefined ? { endNewLine: item.endNewLine } : {}),
        ...(item.codeSnippet ? { codeSnippet: item.codeSnippet } : {}),
        ...(item.title ? { title: item.title } : {}),
        risk: item.risk,
        reason: item.reason,
        suggestion: item.suggestion,
      };
      if (targetList) {
        targetList.push(entry);
      } else {
        hunk0Findings.push(entry);
      }
    }
  }

  const allInputs: SynthesisHunkInput[] = [
    ...(hunk0Findings.length > 0
      ? [
          {
            hunk: 0,
            header: "File-level findings",
            diffSummary: "",
            findings: hunk0Findings,
          },
        ]
      : []),
    ...hunks.map((hunk) => ({
      hunk: hunk.index,
      header: hunk.header,
      diffSummary: summarizeDiffForSynthesis(hunk.text),
      findings: engineItemsByHunk.get(hunk.index) ?? [],
    })),
  ];

  const prefixBytes = jsonByteLength({ path: filePath, hunks: [] });
  const batches: SynthesisHunkInput[][] = [];
  let current: SynthesisHunkInput[] = [];
  let currentBytes = prefixBytes;

  for (const entry of allInputs) {
    const entryBytes = jsonByteLength(entry);
    if (
      current.length > 0 &&
      (currentBytes + entryBytes + 1 > INPUT_BYTES ||
        current.length >= MAX_HUNKS_PER_BATCH)
    ) {
      batches.push(current);
      current = [];
      currentBytes = prefixBytes;
    }
    currentBytes += entryBytes + (current.length > 0 ? 1 : 0);
    current.push(entry);
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}
