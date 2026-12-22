import { setTimeout as delay } from "node:timers/promises";
import type { MrFileDiff } from "../types.js";
import { parseSegmentTriage, splitTriagePatch, type SegmentTriage } from "./l1-segments.js";

export type L1SegmentInput = Pick<MrFileDiff, "path" | "oldPath" | "status" | "plus" | "minus"> & {
  segmentIndex: number;
  segmentCount: number;
  diffSnippet: string;
  // A provider may require splitting a previously numbered segment.
  segmentOffset?: number;
};

interface CompletedFile<T> {
  item: T;
  evidence: SegmentTriage[];
  complete: boolean;
  errors: string[];
  model?: string;
}

interface SchedulerOptions<T> {
  items: readonly T[];
  invoke: (files: L1SegmentInput[], signal?: AbortSignal) => Promise<{ parsed?: unknown; model?: string }>;
  hasCustomPrompt: boolean;
  contextWindowTokens?: number;
  promptTokens?: number;
  maxOutputTokens?: number;
  signal?: AbortSignal;
  onFileComplete: (result: CompletedFile<T>) => void | Promise<void>;
  onProgress?: (stats: {
    requestsDone: number; requestsTotal: number; inFlight: number; concurrency: number; etaSeconds?: number;
  }) => void | Promise<void>;
}

interface FileState<T> {
  item: T;
  evidence: Map<number, SegmentTriage>;
  remaining: number;
  errors: string[];
  model?: string;
}

interface Work<T> {
  owner: FileState<T>;
  input: L1SegmentInput;
  offset: number;
  cost: number;
  attempts: number;
  readyAt: number;
}

const MAX_CONCURRENCY = 10;
const MAX_ATTEMPTS = 3;
const SLOW_RESPONSE_MS = 20_000;
const OUTPUT_TOKENS_PER_FILE = 512;

function tokenCost(input: L1SegmentInput): number {
  // Reserve structured output and include JSON escaping in the input estimate.
  return Math.ceil(Buffer.byteLength(JSON.stringify(input)) / 2) + OUTPUT_TOKENS_PER_FILE;
}

function classifyFailure(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  const status = (error as { httpStatus?: number })?.httpStatus;
  if (status === 429 || /\b429\b|rate.limit|too many requests/i.test(message)) return "rate";
  if (status === 413 || /\b413\b|context.length|context.window|too (?:large|long)|maximum context|token limit|payload size|truncat/i.test(message)) return "size";
  if (/\b50[0234]\b|overload|timeout|timed out|capacity/i.test(message)) return "overload";
  if (/\b(?:401|403)\b|unauthenticated|forbidden/i.test(message)) return "auth";
  return "other";
}

export async function runAdaptiveL1Scheduler<T extends { file: MrFileDiff }>(options: SchedulerOptions<T>): Promise<void> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  function checkAbort() {
    if (signal.aborted) throw Object.assign(new Error("L1 triage aborted"), { name: "AbortError" });
  }
  checkAbort();
  // A long window is a ceiling, not a target. Keep responses short enough to
  // pipeline independent calls and bound the cost of retrying a rejected batch.
  const capacity = (options.contextWindowTokens ?? 32_768) - (options.promptTokens ?? 4_000);
  const maxBudget = Math.max(1, Math.min(64_000, Math.floor(capacity * 0.9)));
  const maxPaths = Math.max(1, Math.min(24, Math.floor((options.maxOutputTokens ?? 8_192) / OUTPUT_TOKENS_PER_FILE)));
  const minimumBudget = Math.min(maxBudget, 4_000);
  let budget = Math.min(maxBudget, 24_000);
  let concurrency = 5;
  let successes = 0;
  let completed = 0;
  let cooldownUntil = 0;
  let latency = 0;
  let throughput = 0;
  let previousThroughput = 0;
  let authFailure: string | undefined;
  const pending: Work<T>[] = [];

  async function finish(owner: FileState<T>) {
    checkAbort();
    await options.onFileComplete({
      item: owner.item,
      evidence: [...owner.evidence.entries()].sort(([a], [b]) => a - b).map(([, evidence]) => evidence),
      complete: !owner.errors.length && owner.evidence.size > 0,
      errors: owner.errors,
      model: owner.model,
    });
  }

  for (const item of options.items) {
    const { patch, path, oldPath, status, plus, minus } = item.file;
    const owner: FileState<T> = { item, evidence: new Map(), remaining: 0, errors: [] };
    const meta = { path, oldPath, status, plus, minus };
    const available = maxBudget - tokenCost({ ...meta, segmentIndex: 1, segmentCount: 1, diffSnippet: "" });
    if (!patch || available < 8) {
      owner.errors.push(!patch ? "Empty L1 patch" : "L1 prompt exceeds model capacity");
      await finish(owner);
      continue;
    }
    const segments = splitTriagePatch(patch, Math.min(32_000, Math.floor(available * 1.5)));
    let offset = 0;
    for (const [index, diffSnippet] of segments.entries()) {
      const input = { ...meta, segmentIndex: index + 1, segmentCount: segments.length, diffSnippet };
      pending.push({ owner, input, offset, cost: tokenCost(input), attempts: 0, readyAt: 0 });
      owner.remaining++;
      offset += diffSnippet.length;
    }
  }

  // Keep the original segment number stable while already-dispatched siblings
  // are running. Offsets give re-split fragments a deterministic merge order.
  function subdivide(work: Work<T>) {
    const { input, owner } = work;
    if (input.diffSnippet.length < 4) return false;
    const pieces = splitTriagePatch(input.diffSnippet, Math.ceil(input.diffSnippet.length / 2));
    let offset = work.offset;
    owner.remaining += pieces.length - 1;
    for (const diffSnippet of pieces) {
      const part = { ...input, diffSnippet, segmentOffset: offset };
      pending.push({ ...work, input: part, cost: tokenCost(part), offset });
      offset += diffSnippet.length;
    }
    return true;
  }

  function pack(now: number): Work<T>[] {
    const paths = new Set<string>();
    const batch: Work<T>[] = [];
    let cost = 0;
    for (let index = 0; index < pending.length && batch.length < maxPaths;) {
      const work = pending[index];
      if (work.readyAt > now || paths.has(work.input.path) || (batch.length && cost + work.cost > budget)) {
        index++;
        continue;
      }
      pending.splice(index, 1);
      if (work.cost > budget && work.input.diffSnippet.length > 128 && subdivide(work)) continue;
      paths.add(work.input.path);
      batch.push(work);
      cost += work.cost;
    }
    return batch;
  }

  async function settle(work: Work<T>, evidence?: SegmentTriage, error?: string, model?: string) {
    const owner = work.owner;
    if (evidence) {
      owner.evidence.set(work.offset, evidence);
      if (model) owner.model = model;
    } else if (!authFailure && work.attempts < MAX_ATTEMPTS) {
      work.readyAt = Date.now() + 250 * 2 ** (work.attempts - 1);
      pending.push(work);
      return;
    } else {
      owner.errors.push(error ?? authFailure ?? "L1 segment response missing or malformed");
    }
    if (--owner.remaining === 0) await finish(owner);
  }

  async function execute(batch: Work<T>[]) {
    const start = Date.now();
    for (const work of batch) work.attempts++;
    try {
      const response = await options.invoke(batch.map(work => work.input), signal);
      return { batch, response, elapsed: Date.now() - start };
    } catch (error) {
      return { batch, error, elapsed: Date.now() - start };
    }
  }

  async function accept(result: Awaited<ReturnType<typeof execute>>) {
    const { batch, elapsed } = result;
    completed++;
    latency = latency ? latency * 0.7 + elapsed * 0.3 : Math.max(1, elapsed);
    if ("error" in result) {
      const { error } = result;
      if (error instanceof Error && error.name === "AbortError") throw error;
      const type = classifyFailure(error);
      const message = error instanceof Error ? error.message : String(error);
      successes = 0;
      if (type === "auth") authFailure = message;
      budget = Math.max(minimumBudget, Math.floor(budget * 0.6));
      if (type === "rate" || type === "overload") {
        concurrency = Math.max(1, Math.floor(concurrency / 2));
        const backoff = (type === "rate" ? 1000 : 500) * 2 ** (batch[0].attempts - 1);
        cooldownUntil = Math.max(cooldownUntil, Date.now() + backoff);
      }
      for (const work of batch) {
        if (type === "size" && batch.length === 1 && work.attempts < MAX_ATTEMPTS && subdivide(work)) continue;
        await settle(work, undefined, message);
      }
      return;
    }
    const { response } = result;
    const parsed = batch.map(work => parseSegmentTriage(response.parsed, work.input.path, options.hasCustomPrompt));
    if (parsed.some(value => !value)) {
      successes = 0;
      budget = Math.max(minimumBudget, Math.floor(budget * 0.75));
    } else {
      // Slow but steady providers still benefit from batching. Shrink on a
      // sustained loss of work per second, not on high fixed latency alone.
      const rate = batch.reduce((sum, w) => sum + w.cost, 0) / Math.max(1, elapsed);
      throughput = throughput ? throughput * 0.8 + rate * 0.2 : rate;
      if (++successes >= concurrency) {
        successes = 0;
        if (latency > SLOW_RESPONSE_MS && throughput < previousThroughput * 0.75) {
          budget = Math.max(minimumBudget, Math.floor(budget * 0.8));
          concurrency = Math.max(1, concurrency - 1);
        } else {
          concurrency = Math.min(MAX_CONCURRENCY, concurrency + 1);
          budget = Math.min(maxBudget, Math.floor(budget * 1.25));
        }
        previousThroughput = throughput;
      }
    }
    for (const [i, work] of batch.entries()) await settle(work, parsed[i], undefined, response.model);
  }

  const running = new Map<number, Promise<{ id: number; result: Awaited<ReturnType<typeof execute>> }>>();
  let sequence = 0;
  async function report() {
    const counts = new Map<string, number>();
    let tokens = 0;
    let mostParts = 0;
    for (const work of pending) {
      const count = (counts.get(work.input.path) ?? 0) + 1;
      counts.set(work.input.path, count);
      mostParts = Math.max(mostParts, count);
      tokens += work.cost;
    }
    const remaining = running.size + Math.max(mostParts, Math.ceil(tokens / budget), Math.ceil(pending.length / maxPaths));
    await options.onProgress?.({
      requestsDone: completed, requestsTotal: completed + remaining, inFlight: running.size, concurrency,
      ...(completed ? { etaSeconds: Math.ceil(Math.ceil(remaining / concurrency) * latency / 1000) } : {}),
    });
  }

  try {
    while (true) {
      checkAbort();
      if (authFailure) {
        for (const work of pending.splice(0)) await settle(work, undefined, authFailure);
      }
      const now = Date.now();
      while (running.size < concurrency && now >= cooldownUntil) {
        const batch = pack(now);
        if (!batch.length) break;
        const id = ++sequence;
        running.set(id, execute(batch).then(result => ({ id, result })));
      }
      await report();
      if (running.size) {
        const { id, result } = await Promise.race(running.values());
        running.delete(id);
        checkAbort();
        await accept(result);
      } else if (pending.length) {
        const next = Math.max(cooldownUntil, pending.reduce((t, work) => Math.min(t, work.readyAt), Infinity));
        await delay(Math.max(1, next - Date.now()), undefined, { signal });
      } else break;
    }
  } finally {
    controller.abort();
    await Promise.allSettled(running.values());
  }
}
