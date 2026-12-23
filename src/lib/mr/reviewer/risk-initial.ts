import { providerConcurrencyLimit } from "../../providers/concurrency.js";
import { modelBudget } from "../../providers/model-limits.js";
import { invokeReviewEngine, type InvokeReviewEngineResult } from "../engines.js";
import { splitTriagePatch } from "../funnel/l1-segments.js";
import { jsonByteLength, throwIfAborted } from "./helpers.js";
import type { RiskAssessment, RiskEvidence, RiskOptions } from "./risk-contract.js";
import {
  initialPrompt, initialSchema, mergeInitialParts, parseInitialPart, type InitialPart,
} from "./risk-initial-schema.js";
import type { ReviewableMrFile } from "./types.js";

import { createRiskSnippets } from "./risk-snippets.js";
import { OmittedReviewFilesError } from "./cluster-scheduler.js";

type Owner = {
  file: ReviewableMrFile;
  remaining: number;
  results: Map<number, NonNullable<ReturnType<typeof parseInitialPart>>>;
};
type Work = {
  owner: Owner;
  input: InitialPart;
  offset: number;
};

// Keep the original numbered patch and offsets for validation and retries.
// Only the wire representation omits redundant annotations. A fragment may
// start mid-line, even midway through its prefix: recover it from the owner.
function compactInput({ input, owner, offset }: Work): InitialPart {
  const original = owner.file.annotatedPatch;
  const end = offset + input.annotatedPatch.length;
  let hunk = "";
  const out: string[] = [];
  for (let pos = offset; pos < end;) {
    const start = pos ? original.lastIndexOf("\n", pos - 1) + 1 : 0;
    const newline = original.indexOf("\n", pos);
    const stop = newline < 0 ? end : Math.min(end, newline + 1);
    const prefix = /^(\[H\d+\]) (?:([+-]\d+) \| |(\d+ \d+) \| |(?=@@ |\\ ))/.exec(original.slice(start, start + 96));
    if (!prefix) {
      out.push(original.slice(pos, stop));
    } else {
      const [, tag, changed, context] = prefix;
      const content = start + prefix[0].length;
      if (stop > content || (stop === content && stop === original.length)) {
        if (tag !== hunk) {
          out.push(tag, changed || context ? "\n" : " ");
          hunk = tag;
        }
        if (changed) out.push(changed, "|");
        if (context) out.push(" ");
        out.push(original.slice(Math.max(content, pos), stop));
      }
    }
    pos = stop;
  }
  return { ...input, annotatedPatch: out.join("") };
}

function orderedFiles(options: RiskOptions, evidence: RiskEvidence) {
  const pending = new Map(options.dirtyFiles.map(item => [item.file.path, item]));
  const files: ReviewableMrFile[] = [];
  function take(path: string) {
    const item = pending.get(path);
    if (!item) return;
    files.push(item);
    pending.delete(path);
  }
  function group(path: string) {
    take(path);
    for (const neighbor of evidence.related(path)) take(neighbor);
  }
  if (options.priorityPath && pending.has(options.priorityPath)) group(options.priorityPath);
  for (const path of pending.keys()) group(path);
  return files;
}

function splitToFit(patch: string, maxBytes: number): string[] {
  if (jsonByteLength(patch) <= maxBytes) return [patch];
  // Include UTF-8 and JSON escaping. Prefer a line boundary and keep surrogate pairs intact.
  const size = Math.max(2, Math.floor(patch.length * maxBytes / jsonByteLength(patch) * 0.95));
  return splitTriagePatch(patch, size).flatMap(piece => splitToFit(piece, maxBytes));
}

// Estimate review effort from changed code only. Multiple interacting control,
// lifecycle and concurrency changes need more reasoning space in the same request.
function reviewWeight(patch: string): number {
  const changed = patch.split("\n").filter(line => /^\[H\d+\] [+-]\d+ \| /.test(line));
  const signals = [
    /\b(?:async|await|suspend|yield|launch|dispatch|executor|thread|mutex|lock|atomic|synchronized|queue|callback|listener)\w*\b/i,
    /\b(?:cancel|dispose|release|close|stop|detach|unregister|invalidate|reset|rollback|retry|timeout|generation|version|epoch|token)\w*\b/i,
    /\b(?:if|when|switch|case|catch|finally|throw|return|guard|else)\b|&&|\|\||\?\./,
  ];
  const counts = signals.map(pattern => changed.filter(line => pattern.test(line)).length);
  if (!counts[0] && !counts[1]) return 1;
  const effort = counts.reduce((sum, count) => sum + Math.min(4, count), 0);
  return Math.min(4, 1 + Math.floor(effort / 2));
}

function buildBatches(
  files: ReviewableMrFile[], maxBytes: number, maxFiles: number, warmup: number, warmupBytes: number,
) {
  const batches: Work[][] = [];
  let batch: Work[] = [];
  let used = 0;
  let weight = 0;
  let id = 0;
  const byteLimit = () => warmup > 0 && batches.length <= warmup ? warmupBytes : maxBytes;
  for (const file of files) {
    const { path, status, oldPath } = file.file;
    const meta = { path, status, ...(oldPath !== path ? { oldPath } : {}) };
    const available = byteLimit() - jsonByteLength(meta) - 100;
    if (available < 128) throw new Error("Initial review prompt exceeds model context");
    if (!file.annotatedPatch) throw new Error(`Missing annotated patch for ${path}`);
    const pieces = splitToFit(file.annotatedPatch, available);
    const owner: Owner = { file, remaining: pieces.length, results: new Map() };
    let offset = 0;
    for (const [index, annotatedPatch] of pieces.entries()) {
      const input = { ...meta, id: String(++id), part: index + 1, parts: pieces.length, annotatedPatch };
      const bytes = jsonByteLength(input) + 1;
      const effort = reviewWeight(annotatedPatch);
      const count = batches.length <= warmup ? Math.min(6, maxFiles) : maxFiles;
      if (batch.length && (weight + effort > count || used + bytes > byteLimit())) {
        batch = [];
        used = 0;
        weight = 0;
      }
      if (!batch.length) batches.push(batch);
      batch.push({ owner, offset, input });
      used += bytes;
      weight += effort;
      offset += annotatedPatch.length;
    }
  }
  return batches;
}

export async function runRiskInitial(
  options: RiskOptions, evidence: RiskEvidence, onAssessment: (item: RiskAssessment) => void,
): Promise<void> {
  const { config, engine, signal, env, emit, mrMeta } = options;
  throwIfAborted(signal);
  if (!options.dirtyFiles.length) return;
  if (engine.kind !== "api-key") throw new Error("Initial risk review requires a plain API model");
  const providerId = engine.providerId || engine.id.replace(/^provider:/, "");
  const limit = providerConcurrencyLimit({ providerId, limit: config.providers?.[providerId]?.max_concurrency, env });
  const model = engine.candidateModels[0] ?? engine.model;
  const limits = modelBudget(providerId, engine.baseUrl ?? "", model, env);
  const systemPrompt = initialPrompt(config.mr);
  const envelope = { title: mrMeta.title, files: [] };
  const overhead = jsonByteLength(envelope) + jsonByteLength(systemPrompt) + jsonByteLength(initialSchema);
  // Reserve output space for findings, not just the common short 'ok' rows.
  // Annotated code has many short numeric tokens. Budget two UTF-8 bytes per token
  // and leave extra headroom for the provider's chat template and reasoning.
  const context = limits.contextWindowTokens ?? 128_000;
  const output = Math.min(limits.maxOutputTokens ?? 8192, engine.protocol === "anthropic" ? 4096 : 8192,
    Math.floor(context / 5));
  // A large context window is not a useful latency target for a reasoning model.
  const maxBytes = Math.min(160 * 1024, Math.floor((context * 0.9 - output) * 2)) - overhead;
  // Aim to finish the first pass within three minutes. With a tight budget
  // amortize more paths per request, subject to the model's output ceiling.
  const remaining = Math.min(180_000, options.riskBudget.reviewUntil - Date.now());
  const waves = Math.max(1, Math.floor(remaining / 30_000));
  const target = Math.max(12, Math.ceil(options.dirtyFiles.length / (waves * limit)));
  const maxFiles = Math.max(1, Math.min(target, 24, Math.floor(output / 200)));
  const warmup = remaining >= 90_000 && overhead < 24 * 1024 ? limit : 0;
  const warmupBytes = Math.min(maxBytes, 32 * 1024 - overhead);
  const files = orderedFiles(options, evidence);
  // Prefer complete files in the first wave. A single large patch split
  // across all slots would produce no checkpoint until its last part arrived.
  const early = new Set<ReviewableMrFile>();
  if (warmup) {
    for (const file of files) {
      if (file.file.path === options.priorityPath || file.patchBytes < warmupBytes * 0.8) early.add(file);
      if (early.size >= warmup * 6) break;
    }
  }
  const batches = buildBatches([...early, ...files.filter(f => !early.has(f))], maxBytes, maxFiles, warmup, warmupBytes);
  let snippets: ReturnType<typeof createRiskSnippets> | undefined;
  const queue = batches.map((batch, i) => ({ batch, index: i + 1, attempt: 0 }));
  const missing = new Set<string>();
  let failed = false;
  let failure: unknown;

  function retry(batch: Work[], index: number, attempt: number, oversized: boolean) {
    if (attempt >= (oversized ? 3 : 1)) {
      for (const work of batch) missing.add(work.input.path);
      return;
    }
    if (batch.length === 1 && batch[0].input.annotatedPatch.length > (oversized ? 8 : 8192)) {
      const { owner, input, offset } = batch[0];
      const parts = splitTriagePatch(input.annotatedPatch, Math.ceil(input.annotatedPatch.length / 2));
      owner.remaining += parts.length - 1;
      let cursor = offset;
      for (const [i, annotatedPatch] of parts.entries()) {
        const fragment = { ...input, id: input.id + "." + (i + 1), annotatedPatch, segmentOffset: cursor };
        queue.push({ batch: [{ owner, input: fragment, offset: cursor }], index, attempt: attempt + 1 });
        cursor += annotatedPatch.length;
      }
      return;
    }
    const size = Math.ceil(batch.length / 2);
    for (let i = 0; i < batch.length; i += size) {
      queue.push({ batch: batch.slice(i, i + size), index, attempt: attempt + 1 });
    }
  }

  function batchPrompt(batch: Work[], index: number) {
    const files = batch.map(compactInput);
    const payload = { ...envelope, files };
    const batchBytes = jsonByteLength(files);
    const byteLimit = warmup && index <= warmup + 1 ? warmupBytes : maxBytes;
    // Only add reference excerpts when the unchanged target payload leaves space.
    const extraBudget = Math.min(9000, Math.floor(batchBytes / 10), byteLimit - batchBytes);
    const complex = batch.filter(work => reviewWeight(work.input.annotatedPatch) > 1);
    if (extraBudget < 100 || !complex.length) return JSON.stringify(payload);
    snippets ??= createRiskSnippets(options.dirtyFiles);
    const paths = new Set(batch.map(work => work.input.path));
    const references = new Set<string>();
    const baseBytes = jsonByteLength(payload);
    const share = Math.max(100, Math.floor(extraBudget / complex.length));
    for (const { input } of complex) {
      for (const snippet of snippets(input.path, input.annotatedPatch, share)) {
        const header = snippet.slice(0, snippet.indexOf("\n"));
        if ([...paths].some(path => header.startsWith(path + " [H")) || references.has(snippet)) continue;
        const next = [...references, snippet];
        if (jsonByteLength({ ...payload, references: next }) - baseBytes <= extraBudget) references.add(snippet);
      }
    }
    return JSON.stringify(references.size ? { ...payload, references: [...references] } : payload);
  }

  async function worker() {
    while (!failed && queue.length) {
      throwIfAborted(signal);
      const { batch, index, attempt } = queue.shift()!;
      const remainingMs = Math.min(options.riskBudget.reviewUntil, options.riskBudget.deadlineAt) - Date.now();
      if (remainingMs <= 0) throw new DOMException("Initial review deadline exceeded", "TimeoutError");
      const timeoutMs = Math.min(90_000, options.timeoutMs || 90_000, remainingMs);
      // Bound the whole call, including SDK retries and time queued for a slot.
      const timeout = AbortSignal.timeout(timeoutMs);
      const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
      let response: InvokeReviewEngineResult;
      try {
        response = await invokeReviewEngine({
          engine, config, secrets: options.secrets, env, signal: requestSignal, fetchOverride: options.fetchOverride,
          strictModel: true, plainModelOnly: true, fastInitialPass: true, outputMode: "json", jsonSchema: initialSchema,
          canonicalUrl: mrMeta.canonicalUrl, repoDir: options.repoDir,
          baseSha: mrMeta.baseSha, headSha: mrMeta.headSha,
          systemPrompt, userPrompt: batchPrompt(batch, index),
          timeoutMs, totalTimeoutMs: timeoutMs, reviewStage: "prefilter",
          reviewScope: { path: batch[0].input.path, count: batch.length, batch: index, batches: batches.length },
          onTokenSpeed: sample => emit({ type: "token_speed", stage: "prefilter", engineId: engine.id, ...sample }),
        });
      } catch (error) {
        throwIfAborted(signal);
        const message = error instanceof Error ? error.message : String(error);
        const status = (error as { httpStatus?: number })?.httpStatus;
        const oversized = status === 413 ||
          /\b413\b|context.length|context.window|maximum context|too many tokens|payload too large/i.test(message);
        // Do not replay an authorization or provider configuration failure.
        // Other network errors and malformed answers are local to this batch.
        if ([401, 402, 403].includes(status) ||
          /^(?:Global provider |Provider "|Host "|Local repository origin remote host|Unable to verify local repository|Invalid MR\/PR URL|Missing (?:API key|baseUrl|model|MR canonicalUrl))/.test(message)) throw error;
        retry(batch, index, attempt, oversized);
        continue;
      }
      throwIfAborted(signal);
      const omitted: Work[] = [];
      for (const work of batch) {
        const { owner, input, offset } = work;
        const part = parseInitialPart(response.parsed, input, response.model, owner.file.annotatedPatch, offset, config.mr);
        if (!part) {
          omitted.push(work);
          continue;
        }
        owner.results.set(offset, part);
        if (--owner.remaining === 0) {
          const ordered = [...owner.results.entries()].sort(([a], [b]) => a - b).map(([, item]) => item);
          onAssessment(mergeInitialParts(owner.file, ordered));
        }
      }
      if (omitted.length) retry(omitted, index, attempt, false);
    }
  }

  // Stop scheduling after a fatal provider error, but drain siblings before
  // returning so no callbacks can race the next phase or error checkpoint.
  await Promise.all(Array.from({ length: Math.min(queue.length, limit) }, () => worker().catch(error => {
    if (!failed) failure = error;
    failed = true;
  })));
  throwIfAborted(signal);
  if (failed) throw failure;
  if (missing.size) throw new OmittedReviewFilesError(`Initial review missing or invalid for ${missing.size} files: ${[...missing].slice(0, 5).join(", ")}`);
}
