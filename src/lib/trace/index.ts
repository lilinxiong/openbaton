import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { batonHomeDir } from "../paths.js";
import { createRedactor, protectDeltas } from "./redact.js";

type Data = Record<string, unknown>;
export interface TraceEvent {
  id: string;
  time: number;
  seq: number;
  type: string;
  data: Data;
}

export interface TraceRecorder {
  id: string;
  event(type: string, data: Data): void;
  finish(status: "success" | "error" | "timeout" | "cancelled", data?: Data): void;
}

export function traceDir(env?: NodeJS.ProcessEnv): string {
  return path.join(batonHomeDir(env), "traces");
}

const MiB = 1024 * 1024;
const maxRunBytes = 256 * MiB;
const maxHistoryBytes = 1024 * MiB;
const maxHistoryFiles = 100;
const traceName = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\.jsonl$/;
const noTrace: TraceRecorder = Object.freeze({ id: "", event() {}, finish() {} });

// Read only a small tail when under retention pressure. An interrupted run
// with no terminal event becomes eligible after a day of inactivity.
function inactive(file: string, stat: fs.Stats): boolean {
  if (Date.now() - stat.mtimeMs > 86_400_000) return true;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const tail = Buffer.alloc(Math.min(stat.size, 4096));
    fs.readSync(fd, tail, 0, tail.length, stat.size - tail.length);
    const last = tail.toString().trimEnd().split("\n").pop();
    return last?.endsWith(',"type":"run.end"}') || JSON.parse(last).type === "run.end";
  } finally {
    fs.closeSync(fd);
  }
}

function prune(dir: string) {
  const files = fs.readdirSync(dir).filter(name => traceName.test(name)).flatMap(name => {
    const file = path.join(dir, name);
    try {
      const stat = fs.lstatSync(file);
      return stat.isFile() ? [{ file, stat }] : [];
    } catch { return []; }
  }).sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs);
  let count = files.length;
  let bytes = files.reduce((sum, { stat }) => sum + stat.size, 0);
  for (const { file, stat } of files) {
    if (count <= maxHistoryFiles && bytes <= maxHistoryBytes) break;
    try {
      if (!inactive(file, stat)) continue;
      fs.unlinkSync(file);
      count--;
      bytes -= stat.size;
    } catch { /* concurrent cleanup or incomplete last line */ }
  }
}

export function startTrace(meta: Data, env = process.env, secrets: string[] = []): TraceRecorder {
  if (env.BATON_TRACE === "0") return noTrace;
  try {
    const dir = traceDir(env);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = fs.lstatSync(dir);
    if (!info.isDirectory()) return noTrace;
    if ((info.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
    const id = randomUUID();
    const file = path.join(dir, id + ".jsonl");
    const redact = createRedactor(secrets);
    let seq = 0;
    let bytes = 0;
    let finished = false;
    let dropped = 0;
    let sessionId: string | undefined;

    function write(type: string, data: Data) {
      const terminal = type === "run.end";
      if (!terminal && bytes >= maxRunBytes - MiB) {
        dropped++;
        return;
      }
      try {
        const event: TraceEvent = { id, time: Date.now(), seq: seq + 1, data: redact(data), type };
        if (type === "thread.start" && typeof event.data.id === "string") sessionId = event.data.id;
        let line = JSON.stringify(event) + "\n";
        const limit = terminal ? MiB : maxRunBytes - bytes - MiB;
        if (Buffer.byteLength(line) > limit) {
          if (!terminal && seq > 0) {
            dropped++;
            return;
          }
          event.data = terminal ? { status: data.status, truncated: true, dropped } : { truncated: true };
          line = JSON.stringify(event) + "\n";
        }
        const flag = fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW |
          (seq ? fs.constants.O_APPEND : fs.constants.O_CREAT | fs.constants.O_EXCL);
        const fd = fs.openSync(file, flag | fs.constants.O_NONBLOCK, 0o600);
        try {
          fs.writeFileSync(fd, line);
        } finally {
          fs.closeSync(fd);
        }
        bytes += Buffer.byteLength(line);
        seq++;
      } catch { dropped++; }
    }

    const record = protectDeltas(secrets, write);
    write("run.start", meta);
    if (!seq) return noTrace;
    try { prune(dir); } catch { /* retention must not prevent recording */ }
    return {
      id,
      event(type, data) {
        if (finished || type === "run.start" || type === "run.end") return;
        try { record(type, data); } catch { dropped++; }
      },
      finish(status, data) {
        if (finished) return;
        finished = true;
        try {
          record("run.end", { ...data, status, ...(sessionId ? { sessionId } : {}), ...(dropped ? { dropped } : {}) });
        } catch {
          write("run.end", { status, truncated: true });
        }
      },
    };
  } catch {
    return noTrace;
  }
}
