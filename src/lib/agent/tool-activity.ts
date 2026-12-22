import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { join } from "node:path";
import { batonHomeDir } from "../paths.js";
import type { ToolActivity } from "../mr/token-speed.js";
import type { AgentRuntime } from "./index.js";

export interface ReviewTelemetry {
  runtime: AgentRuntime;
  engineId?: string;
  stage?: string;
  env?: NodeJS.ProcessEnv;
  reviewCallId?: string;
  onToolActivity?: (activity: ToolActivity) => void;
}

// Keep one previous 1 MiB generation. Open each event independently so
// long-running reviews pick up rotations by other Baton processes.
function appendEvent(env: NodeJS.ProcessEnv | undefined, line: string) {
  const dir = join(batonHomeDir(env), "logs");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) return;
  const file = join(dir, "review-tools.jsonl");
  const { O_APPEND, O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  for (let i = 0; i < 2; i++) {
    const fd = fs.openSync(file, O_APPEND | O_CREAT | O_WRONLY | O_NOFOLLOW | O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return;
      if ((stat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
      if (stat.size + Buffer.byteLength(line) <= 1024 * 1024) {
        fs.writeSync(fd, line);
        return;
      }
      if (fs.lstatSync(file).ino === stat.ino) fs.renameSync(file, file + ".1");
    } finally {
      fs.closeSync(fd);
    }
  }
}

export function createToolTracker(options?: ReviewTelemetry) {
  const callId = options?.reviewCallId ?? randomUUID();
  const active = new Map<string, ToolActivity["active"][number]>();
  let count = 0;
  let elapsedMs = 0;
  let last: ToolActivity["last"];
  function report(id: string, name: string, time: number, end?: { durationMs: number; failed: boolean }) {
    try {
      appendEvent(options.env, JSON.stringify({
        callId, id, name, time, runtime: options.runtime, engineId: options.engineId, stage: options.stage,
        event: end ? "end" : "start", ...end,
      }) + "\n");
    } catch { /* Diagnostics must never interrupt review. */ }
    try {
      options.onToolActivity?.({ count, elapsedMs, active: [...active.values()], last });
    } catch { /* Observers are best effort too. */ }
  }

  return async function track<T extends { isError?: boolean }>(name: string, run: () => Promise<T>): Promise<T> {
    if (!options) return run();
    const id = randomUUID();
    const startedAt = Date.now();
    active.set(id, { id, name, startedAt });
    count++;
    report(id, name, startedAt);
    const start = performance.now();
    let failed = true;
    try {
      const result = await run();
      failed = Boolean(result.isError);
      return result;
    } finally {
      const durationMs = Math.round(performance.now() - start);
      elapsedMs += durationMs;
      active.delete(id);
      last = { name, durationMs, failed };
      report(id, name, Date.now(), { durationMs, failed });
    }
  };
}
