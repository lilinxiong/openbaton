import { normalizeTaskTitle } from "./mr/engines/task-title.js";
import { reviewTitle } from "./trace/review-title.js";
import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../types.js";
import { traceDir, type TraceEvent } from "./trace/index.js";

export interface TraceSummary {
  id: string;
  title?: string;
  provider?: string;
  sessionId?: string;
  totalFiles?: number;
  runtime: string;
  model: string;
  status: string;
  startedAt: number;
  endedAt?: number;
  stage?: string;
  engineId?: string;
  headSha?: string;
  callId?: string;
  parentTraceId?: string;
}

const TRACE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function checkedTraceDir(env: NodeJS.ProcessEnv): string {
  const dir = traceDir(env);
  if (!fs.lstatSync(dir).isDirectory()) throw new Error("Invalid trace directory");
  return dir;
}

export function openTrace(id: string, env: NodeJS.ProcessEnv): number {
  if (!TRACE_ID.test(id)) throw new Error("Invalid trace ID");
  const file = path.join(checkedTraceDir(env), `${id}.jsonl`);
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const stat = fs.fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1) {
    fs.closeSync(fd);
    throw new Error("Invalid trace file");
  }
  return fd;
}

function readTrace(id: string, env: NodeJS.ProcessEnv): string {
  const fd = openTrace(id, env);
  try {
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

// The SDK emits thread.start during initialization. Limit the lookup to a
// small window after run.start, even for multi-megabyte prompts and tool output.
function sessionFromHeader(fd: number, id: string, offset: number, size: number): string | undefined {
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(0, size - offset)));
  const bytes = fs.readSync(fd, buffer, 0, buffer.length, offset);
  const header = buffer.toString("utf8", 0, bytes);
  for (const line of header.slice(0, header.lastIndexOf("\n") + 1).split("\n")) {
    if (!line.includes('"thread.start"')) continue;
    try {
      const event = parseEvents(line, id)[0];
      if (event?.type === "thread.start" && typeof event.data.id === "string") return event.data.id;
    } catch { /* A damaged event must not hide the rest of the trace. */ }
  }
}

/** Read boundary records and a bounded SDK initialization window. */
function readBoundaryEvents(id: string, env: NodeJS.ProcessEnv, previous?: CachedTrace) {
  const knownStart = previous?.summary;
  const fd = openTrace(id, env);
  try {
    const size = fs.fstatSync(fd).size;
    const chunkSize = 64 * 1024;
    const first: Buffer[] = [];
    for (let offset = 0; !knownStart && offset < size;) {
      const chunk = Buffer.allocUnsafe(Math.min(chunkSize, size - offset));
      const count = fs.readSync(fd, chunk, 0, chunk.length, offset);
      if (!count) break;
      const newline = chunk.subarray(0, count).indexOf(10);
      first.push(chunk.subarray(0, newline >= 0 ? newline : count));
      if (newline >= 0) break;
      offset += count;
    }
    const events = knownStart ? [{
      id, time: knownStart.startedAt, seq: 1, type: "run.start", data: { ...knownStart },
    }] : parseEvents(Buffer.concat(first).toString("utf8"), id);
    const headerOffset = knownStart ? previous.headerOffset : first.reduce((n, part) => n + part.length, 1);
    const data = events[0]?.data;
    if (data && !data.sessionId && ["claude", "google", "codex"].includes(String(data.runtime))) {
      data.sessionId = sessionFromHeader(fd, id, headerOffset, size);
    }
    const last: Buffer[] = [];
    let foundNewline = false;
    // TraceRecorder caps terminal records at 1 MiB. Avoid loading a large
    // non-terminal payload simply to determine whether the run is still active.
    const tailLimit = Math.max(0, size - 2 * 1024 * 1024);
    for (let offset = size; offset > tailLimit;) {
      const length = Math.min(chunkSize, offset - tailLimit);
      offset -= length;
      const chunk = Buffer.allocUnsafe(length);
      const count = fs.readSync(fd, chunk, 0, length, offset);
      let end = count;
      if (!foundNewline) {
        const newline = chunk.subarray(0, count).lastIndexOf(10);
        if (newline < 0) continue;
        end = newline;
        foundNewline = true;
      }
      const newline = chunk.subarray(0, end).lastIndexOf(10);
      last.unshift(chunk.subarray(newline + 1, end));
      if (newline >= 0 || offset === 0) {
        const end = parseEvents(Buffer.concat(last).toString("utf8"), id)[0];
        if (end?.type === "run.end") events.push(end);
        break;
      }
    }
    return { events, headerOffset };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseEvents(raw: string, id: string): TraceEvent[] {
  const events: TraceEvent[] = [];
  const lines = raw.split("\n");
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      // The last line can be incomplete while a running trace is being written.
      if (index === lines.length - 1) break;
      throw new Error("Invalid trace event JSON");
    }
    if (!isRecord(event) || event.id !== id || typeof event.time !== "number" || !Number.isFinite(event.time) ||
        typeof event.seq !== "number" || typeof event.type !== "string" || !isRecord(event.data)) {
      throw new Error("Invalid trace event");
    }
    events.push(event as unknown as TraceEvent);
  }
  return events;
}

function summary(id: string, events: TraceEvent[], previous?: TraceSummary): TraceSummary | undefined {
  const start = events.find(event => event.type === "run.start");
  if (!start) return undefined;
  const end = events.slice().reverse().find(event => event.type === "run.end");
  const result: TraceSummary = {
    id,
    runtime: typeof start.data.runtime === "string" ? start.data.runtime : "unknown",
    model: typeof start.data.model === "string" ? start.data.model : "unknown",
    status: end ? (typeof end.data.status === "string" ? end.data.status : "unknown") : "running",
    startedAt: start.time,
  };
  if (end) result.endedAt = end.time;
  for (const key of ["stage", "engineId", "headSha", "callId", "parentTraceId"] as const) {
    if (typeof start.data[key] === "string") result[key] = start.data[key];
  }
  if (typeof start.data.totalFiles === "number" && Number.isSafeInteger(start.data.totalFiles) && start.data.totalFiles >= 0) {
    result.totalFiles = start.data.totalFiles;
  }
  const provider = start.data.provider ?? start.data.providerId;
  if (typeof provider === "string" && provider.trim()) result.provider = provider.trim();
  else if (result.engineId?.startsWith("provider:")) result.provider = result.engineId.slice("provider:".length);
  else if (result.runtime === "workflow" && result.stage === "planner" && result.engineId) result.provider = result.engineId;
  const sessionId = end?.data.sessionId ?? start.data.sessionId;
  if (typeof sessionId === "string" && sessionId.trim()) result.sessionId = sessionId;
  const scope = previous?.title ?? reviewTitle(start.data);
  const task = result.stage === "prefilter" && result.status === "success"
    ? normalizeTaskTitle(end?.data.taskTitle) : undefined;
  const title = [task, scope].filter(Boolean).join(" · ");
  if (title) result.title = title;
  return result;
}

interface CachedTrace { stamp: string; identity: string; size: number; headerOffset: number; summary?: TraceSummary }
export type TraceSummaryCache = Map<string, CachedTrace>;

export function listTraces(env: NodeJS.ProcessEnv = process.env, cache?: TraceSummaryCache): TraceSummary[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(checkedTraceDir(env), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const traces: TraceSummary[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    const id = entry.name.slice(0, -6);
    if (!TRACE_ID.test(id)) continue;
    try {
      seen.add(id);
      let trace: TraceSummary | undefined;
      if (cache) {
        const stat = fs.lstatSync(path.join(checkedTraceDir(env), entry.name));
        const identity = `${stat.dev}:${stat.ino}`;
        const stamp = `${identity}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        const cached = cache.get(id);
        if (cached?.stamp === stamp) trace = cached.summary;
        else {
          const previous = cached?.identity === identity && cached.size < stat.size ? cached : undefined;
          const { events, headerOffset } = readBoundaryEvents(id, env, previous);
          trace = summary(id, events, previous?.summary);
          cache.set(id, { stamp, identity, size: stat.size, headerOffset, summary: trace });
        }
      } else {
        trace = summary(id, readBoundaryEvents(id, env).events);
      }
      if (trace) traces.push(trace);
    } catch {
      // Ignore files removed concurrently or damaged by an interrupted writer.
    }
  }
  if (cache) for (const id of cache.keys()) if (!seen.has(id)) cache.delete(id);
  return traces.sort((a, b) => b.startedAt - a.startedAt || a.id.localeCompare(b.id));
}

interface PerfettoEvent {
  name: string;
  cat?: string;
  ph: "M" | "X" | "i";
  pid: number;
  tid: number;
  ts?: number;
  dur?: number;
  s?: "t";
  args: Record<string, unknown>;
}

function toPerfetto(events: TraceEvent[]): string {
  const traceEvents: PerfettoEvent[] = [];
  const tools = new Map<string, { event: TraceEvent; tid: number; track: string }>();
  const idleThreads = new Map<string, number[]>();
  let nextThread = 2;
  const metadata = (name: string, tid: number, label: string) =>
    traceEvents.push({ name, ph: "M", pid: 1, tid, args: { name: label } });
  metadata("process_name", 0, "OpenBaton Agent Trace");
  metadata("thread_name", 1, "Agent");
  const instant = (event: TraceEvent, tid = 1) => traceEvents.push({
    name: event.type, cat: "agent", ph: "i", s: "t", pid: 1, tid,
    ts: event.time * 1000, args: { ...event.data, seq: event.seq },
  });
  const span = (name: string, category: string, tid: number, start: TraceEvent, end: TraceEvent) => traceEvents.push({
    name, cat: category, ph: "X", pid: 1, tid,
    ts: start.time * 1000, dur: Math.max(0, end.time - start.time) * 1000,
    args: { start: start.data, end: end.data },
  });
  const start = events.find(event => event.type === "run.start");
  const end = events.slice().reverse().find(event => event.type === "run.end");
  if (start && end) span(String(start.data.model ?? "Agent run"), "run", 1, start, end);
  for (const event of events) {
    const category = event.type.startsWith("mcp.") ? "mcp" : "tool";
    const toolId = typeof event.data.id === "string" ? `${category}:${event.data.id}` : undefined;
    if ((event.type === "tool.start" || event.type === "mcp.start") && toolId) {
      const track = `${category}: ${String(event.data.name ?? "Tool")}`;
      const idle = idleThreads.get(track);
      let tid = idle?.pop();
      if (tid === undefined) {
        tid = nextThread++;
        metadata("thread_name", tid, track);
      }
      tools.set(toolId, { event, tid, track });
      instant(event, tid);
    } else if ((event.type === "tool.end" || event.type === "mcp.end") && toolId && tools.has(toolId)) {
      const tool = tools.get(toolId)!;
      span(String(tool.event.data.name ?? "Tool"), category, tool.tid, tool.event, event);
      instant(event, tool.tid);
      tools.delete(toolId);
      const idle = idleThreads.get(tool.track) ?? [];
      idle.push(tool.tid);
      idleThreads.set(tool.track, idle);
    } else {
      instant(event);
    }
  }
  return `${JSON.stringify({ traceEvents, displayTimeUnit: "ms" })}\n`;
}

export function exportTrace(id: string, format: "jsonl" | "perfetto", env: NodeJS.ProcessEnv = process.env): string {
  const raw = readTrace(id, env);
  if (format === "jsonl") return raw;
  if (format === "perfetto") return toPerfetto(parseEvents(raw, id));
  throw new Error("Invalid trace format");
}
