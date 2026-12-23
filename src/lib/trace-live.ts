import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { openTrace, parseEvents, listTraces, type TraceSummaryCache } from "./trace-export.js";
import type { TraceEvent } from "./trace/index.js";
import { createRedactor } from "./trace/redact.js";

const CHUNK_BYTES = 64 * 1024;
const PAGE_BYTES = 2 * 1024 * 1024;
const PAGE_EVENTS = 128;
const POLL_MS = 500;
const redact = createRedactor([]);

export interface TraceEventSummary extends Omit<TraceEvent, "data"> {
  cursor: number;
  data: Record<string, unknown>;
}

export interface TraceHistoryPage {
  type: "snapshot";
  events: TraceEventSummary[];
  cursor: number;
  truncated: boolean;
}

type Write = (message: object) => void;

const scalarFields = new Set([
  "name", "id", "status", "failed", "phase", "attempt", "timeoutMs", "stage", "model", "runtime",
  "engineId", "headSha", "baseSha", "callId", "traceId", "total", "stopReason", "code", "index", "reason", "subtype", "durationMs",
  "retryAfterMs", "size", "chars", "outputChars", "answerChars", "planChars", "responseChars", "errorName", "dropped", "truncated",
  "kind", "taskIndex", "field", "message", "totalFiles", "taskCount", "outputTokens", "reasoningTokens",
]);

function preview(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const safe = redact({ preview: value }).preview;
  if (typeof safe !== "string") return undefined;
  return safe.length > 160 ? `${safe.slice(0, 160)}…` : safe;
}

export function summarizeTraceEvent(event: TraceEvent, cursor: number): TraceEventSummary {
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(event.data)) {
    if (scalarFields.has(key) && ["string", "number", "boolean"].includes(typeof value)) {
      data[key] = typeof value === "string" ? preview(value) : value;
    }
    if (event.type === "usage" && typeof value === "number") data[key] = value;
  }
  if (event.data.usage && typeof event.data.usage === "object") {
    data.usage = Object.fromEntries(Object.entries(event.data.usage).filter(([, value]) => typeof value === "number"));
  }
  // Prompts, text, structured tool results and arguments are available on demand.
  for (const key of ["error", "reason", "message", "path", "output", "result"]) {
    const value = preview(event.data[key]);
    if (value !== undefined) {
      data.preview = value;
      break;
    }
  }
  if (data.preview === undefined && event.data.arguments && typeof event.data.arguments === "object") {
    const args = event.data.arguments as Record<string, unknown>;
    data.preview = preview(args.path) ?? preview(args.query);
  }
  return { id: event.id, time: event.time, seq: event.seq, type: event.type, cursor, data };
}

function read(fd: number, offset: number, length: number): Buffer {
  const bytes = Buffer.allocUnsafe(length);
  return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, offset));
}

function boundary(fd: number, cursor: number, size: number): boolean {
  return Number.isSafeInteger(cursor) && cursor >= 0 && cursor <= size &&
    (cursor === 0 || read(fd, cursor - 1, 1)[0] === 10);
}

/** Locate the last complete line even when the writer has appended a partial record. */
function completeEnd(fd: number, size: number): number {
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - CHUNK_BYTES);
    const newline = read(fd, start, end - start).lastIndexOf(10);
    if (newline !== -1) return start + newline + 1;
    end = start;
  }
  return 0;
}

function parseLine(id: string, chunks: Buffer[]): TraceEvent | undefined {
  const raw = Buffer.concat(chunks).toString("utf8");
  try {
    const [event] = parseEvents(raw, id);
    if (event) return event;
  } catch { /* a malformed complete record must not hide later valid records */ }
  return undefined;
}

/** An oversized record remains selectable, but its contents are parsed only on demand. */
function summaryAt(fd: number, id: string, cursor: number, end: number): TraceEventSummary | undefined {
  const length = end - cursor - 1;
  if (length <= PAGE_BYTES) {
    const event = parseLine(id, [read(fd, cursor, length)]);
    return event && summarizeTraceEvent(event, cursor);
  }
  // TraceRecorder writes metadata before data and the event type after data.
  // Keep only bounded edge reads for unusually large records.
  const head = read(fd, cursor, CHUNK_BYTES).toString("utf8");
  const tail = read(fd, end - CHUNK_BYTES, CHUNK_BYTES).toString("utf8");
  const metadata = /^\{"id":"([^"\\]+)","time":(\d+),"seq":(\d+),"data":/.exec(head);
  const type = /,"type":"([a-zA-Z0-9._-]+)"\}\n$/.exec(tail);
  if (!metadata || metadata[1] !== id || !type) return undefined;
  return { id, time: Number(metadata[2]), seq: Number(metadata[3]), type: type[1], cursor, data: { truncated: true } };
}

/** Read a bounded history page backwards using complete-line byte offsets. */
function history(fd: number, id: string, end: number): TraceHistoryPage {
  const events: TraceEventSummary[] = [];
  let scan = Math.max(0, end - 1);
  let lineEnd = end;
  const append = (cursor: number) => {
    const event = summaryAt(fd, id, cursor, lineEnd);
    if (event) events.push(event);
    lineEnd = cursor;
  };
  const reachedLimit = () => events.length >= PAGE_EVENTS || (events.length > 0 && end - lineEnd >= PAGE_BYTES);
  while (scan > 0 && !reachedLimit()) {
    const start = Math.max(0, scan - CHUNK_BYTES);
    const block = read(fd, start, scan - start);
    let at = block.length;
    while (at > 0) {
      const newline = block.lastIndexOf(10, at - 1);
      if (newline < 0) break;
      append(start + newline + 1);
      if (reachedLimit()) break;
      at = newline;
    }
    scan = start;
  }
  if (!reachedLimit() && lineEnd > 0) append(0);
  return { type: "snapshot", events: events.reverse(), cursor: end, truncated: lineEnd > 0 };
}

export function readTraceHistory(id: string, before: number | undefined, env: NodeJS.ProcessEnv): TraceHistoryPage {
  const fd = openTrace(id, env);
  try {
    const size = fs.fstatSync(fd).size;
    if (before !== undefined && !boundary(fd, before, size)) throw new RangeError("Invalid trace cursor");
    return history(fd, id, before ?? completeEnd(fd, size));
  } finally {
    fs.closeSync(fd);
  }
}

function* nextSummary(fd: number, id: string, cursor: number, size: number): Generator<{ event?: TraceEventSummary; cursor: number }> {
  let lineStart = cursor;
  for (let start = cursor; start < size;) {
    const block = read(fd, start, Math.min(CHUNK_BYTES, size - start));
    if (!block.length) break;
    for (let newline = block.indexOf(10); newline >= 0; newline = block.indexOf(10, newline + 1)) {
      const end = start + newline + 1;
      yield { event: summaryAt(fd, id, lineStart, end), cursor: end };
      lineStart = end;
    }
    start += block.length;
  }
}

function nextLine(fd: number, id: string, cursor: number, size: number): { event?: TraceEvent; cursor: number } | undefined {
  const chunks: Buffer[] = [];
  for (let start = cursor; start < size;) {
    const block = read(fd, start, Math.min(CHUNK_BYTES, size - start));
    if (!block.length) break;
    const newline = block.indexOf(10);
    chunks.push(newline < 0 ? block : block.subarray(0, newline));
    if (newline >= 0) return { event: parseLine(id, chunks), cursor: start + newline + 1 };
    start += block.length;
  }
  return undefined;
}

export function validateTraceCursor(id: string, cursor: number, env: NodeJS.ProcessEnv): void {
  const fd = openTrace(id, env);
  try {
    if (!boundary(fd, cursor, fs.fstatSync(fd).size)) throw new RangeError("Invalid trace cursor");
  } finally {
    fs.closeSync(fd);
  }
}

export function readTraceEvent(id: string, cursor: number, env: NodeJS.ProcessEnv): TraceEvent | undefined {
  const fd = openTrace(id, env);
  try {
    const size = fs.fstatSync(fd).size;
    if (!boundary(fd, cursor, size)) throw new RangeError("Invalid trace cursor");
    return nextLine(fd, id, cursor, size)?.event;
  } finally {
    fs.closeSync(fd);
  }
}

export async function followTraceList(env: NodeJS.ProcessEnv, signal: AbortSignal, write: Write): Promise<void> {
  const cache: TraceSummaryCache = new Map();
  let previous: string | undefined;
  while (!signal.aborted) {
    const traces = listTraces(env, cache);
    const serialized = JSON.stringify(traces);
    if (serialized !== previous) {
      write({ type: "snapshot", traces });
      previous = serialized;
    }
    await delay(POLL_MS, undefined, { signal });
  }
}

/** Reopen each poll so cross-process appends and retention are observable. */
export async function followTrace(id: string, cursor: number | undefined, env: NodeJS.ProcessEnv, signal: AbortSignal, write: Write): Promise<void> {
  let previousIdentity: string | undefined;
  let firstPoll = true;
  while (!signal.aborted) {
    const fd = openTrace(id, env);
    let caughtUp = true;
    let terminal = false;
    try {
      const stat = fs.fstatSync(fd);
      const identity = `${stat.dev}:${stat.ino}`;
      if (previousIdentity !== undefined && previousIdentity !== identity) throw new Error("Trace file replaced");
      previousIdentity = identity;
      if (cursor === undefined) {
        const page = history(fd, id, completeEnd(fd, stat.size));
        write(page);
        cursor = page.cursor;
        terminal = page.events.at(-1)?.type === "run.end";
      } else {
        if (!boundary(fd, cursor, stat.size)) throw new RangeError("Invalid trace cursor");
        const initialCursor = cursor;
        let count = 0;
        for (const next of nextSummary(fd, id, cursor, stat.size)) {
          if (signal.aborted) break;
          const event = next.event;
          if (event) write({ type: "event", event, cursor: next.cursor });
          cursor = next.cursor;
          terminal = event?.type === "run.end";
          if (++count >= PAGE_EVENTS || terminal) break;
        }
        if (cursor > initialCursor && cursor < stat.size) caughtUp = false;
        if (firstPoll && cursor === stat.size && cursor === initialCursor) {
          terminal = history(fd, id, cursor).events.at(-1)?.type === "run.end";
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    firstPoll = false;
    if (terminal) {
      write({ type: "end" });
      return;
    }
    await delay(caughtUp ? POLL_MS : 20, undefined, { signal });
  }
}
