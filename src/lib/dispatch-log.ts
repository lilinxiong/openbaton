import fs from "node:fs";
import path from "node:path";
import type { DispatchRecord } from "./insights-types.js";
import type { WorkMode } from "./native.js";
import { batonHomeDir } from "./paths.js";

const VALID_WORK_MODES: ReadonlySet<string> = new Set<WorkMode>([
  "execution",
  "implementation",
  "investigation",
  "review",
]);

/** Return the path to Baton's append-only dispatch log file (`~/.baton/dispatches.jsonl`). */
export function dispatchesPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), "dispatches.jsonl");
}

/** Append dispatch records to `~/.baton/dispatches.jsonl`. Throws on IO failure. */
export function appendDispatches(
  records: readonly DispatchRecord[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (records.length === 0) return;
  const file = dispatchesPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
  fs.appendFileSync(file, payload, { encoding: "utf8", mode: 0o600 });
}

/** Best-effort append that never throws on unwritable directories or IO errors. */
export function tryAppendDispatches(
  records: readonly DispatchRecord[],
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (records.length === 0) return true;
  try {
    appendDispatches(records, env);
    return true;
  } catch {
    return false;
  }
}

function isValidDispatchRecord(value: unknown): value is DispatchRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  return (
    typeof item.id === "string" &&
    item.id.length > 0 &&
    typeof item.timestamp === "string" &&
    !Number.isNaN(Date.parse(item.timestamp)) &&
    typeof item.cwd === "string" &&
    typeof item.host === "string" &&
    item.host.length > 0 &&
    typeof item.work_mode === "string" &&
    VALID_WORK_MODES.has(item.work_mode) &&
    typeof item.model_id === "string" &&
    item.model_id.length > 0 &&
    (item.reasoning_effort === null || typeof item.reasoning_effort === "string") &&
    typeof item.brief_chars === "number" &&
    Number.isFinite(item.brief_chars) &&
    typeof item.goal === "string" &&
    typeof item.batch_size === "number" &&
    Number.isFinite(item.batch_size)
  );
}

export interface ReadDispatchesOptions {
  env?: NodeJS.ProcessEnv;
  since?: Date;
  host?: string;
  limit?: number;
}

/** Read dispatch records newest-first, skipping missing files and malformed lines. */
export function readDispatches(options: ReadDispatchesOptions = {}): DispatchRecord[] {
  const file = dispatchesPath(options.env);
  let raw: string;
  try {
    if (!fs.existsSync(file)) return [];
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }

  const sinceMs = options.since ? options.since.getTime() : null;
  const hostFilter =
    options.host && options.host !== "all" ? options.host.trim().toLowerCase() : null;

  const records: DispatchRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isValidDispatchRecord(parsed)) continue;
      if (hostFilter && parsed.host.toLowerCase() !== hostFilter) continue;
      if (sinceMs !== null && Date.parse(parsed.timestamp) < sinceMs) continue;
      records.push(parsed);
    } catch {
      // Ignore malformed lines so append-only history stays readable.
    }
  }

  records.sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));
  if (options.limit !== undefined && options.limit >= 0) {
    return records.slice(0, options.limit);
  }
  return records;
}
