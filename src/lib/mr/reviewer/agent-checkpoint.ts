import { createLineBuffer } from "../engines/parser.js";
import { visibleDeltaFilter } from "../engines/request-trace.js";

/**
 * Only release a file when its explicit terminator has arrived. Unlike the
 * final-answer parser, never salvage examples from prose or JSON envelopes.
 */
export function createAgentCheckpoints(paths: readonly string[], emit: (chunk: string) => void) {
  const allowed = new Set(paths);
  const delivered = new Set<string>();
  const pending = new Map<string, Set<string>>();
  let visible = visibleDeltaFilter();
  let blocked = false;
  let closed = false;
  let commentary = "";
  const lines = createLineBuffer(line => {
    if (blocked || !line.trim()) return;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      // Prose, fences and malformed records disqualify the rest of this block.
      blocked = true;
      return;
    }
    if (record?.type === "summary") return;
    if (!allowed.has(record?.path) || record.finding != null) {
      blocked = true;
      return;
    }
    const path = record.path;
    if (delivered.has(path)) return;
    if (record.type === "finding") {
      if (!nonempty(record.reason) && !nonempty(record.title)) {
        blocked = true;
        return;
      }
      const findings = pending.get(path) ?? new Set<string>();
      findings.add(JSON.stringify(record));
      pending.set(path, findings);
    } else if (record.type === "file_reviewed" && (record.summary === undefined || nonempty(record.summary)) &&
        ["none", "low", "medium", "high", "unknown"].includes(record.risk)) {
      const findings = pending.get(path);
      emit([...(findings ?? []), JSON.stringify(record), ""].join("\n"));
      delivered.add(path);
      pending.delete(path);
    } else {
      blocked = true;
    }
  });
  return {
    push(chunk: string, phase?: string | null) {
      if (closed) return;
      if (phase === "commentary") commentary += chunk;
      else if (!phase || phase === "final_answer") lines.push(visible(chunk));
    },
    close() { closed = true; },
    endBlock() {
      if (closed) return;
      lines.flush();
      // Codex may send each finished file as its own commentary message.
      // Validate the whole message before releasing even its first line.
      if (commentary && isReviewBlock(commentary, allowed)) lines.push(commentary + "\n");
      commentary = "";
      visible = visibleDeltaFilter();
      blocked = false;
    },
    finish(rawText: string) {
      // A successful final answer may repeat previous messages or contain
      // only the last files. Leave the existing final parser in charge.
      closed = true;
      if (pending.size) {
        // A preceding assistant block can hold findings while only the
        // terminator arrives in the final answer. Reuse the strict line
        // handler without joining a truncated delta to the final response.
        blocked = true;
        lines.flush();
        blocked = false;
        lines.push(visibleDeltaFilter()(rawText) + "\n");
      }
      if (!delivered.size) return emit(rawText + "\n");
      const rest = rawText.split("\n").filter(line => {
        if (!line.trim()) return false;
        try {
          const event = JSON.parse(line);
          return !delivered.has(event?.path);
        } catch {
          return true;
        }
      });
      if (rest.length) emit(rest.join("\n") + "\n");
    },
  };
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isReviewBlock(text: string, allowed: ReadonlySet<string>): boolean {
  if (visibleDeltaFilter()(text) !== text) return false;
  const open = new Set<string>();
  const complete = new Set<string>();
  for (const line of text.trim().split("\n")) {
    let record;
    try { record = JSON.parse(line); } catch { return false; }
    const path = record?.path;
    if (!allowed.has(path) || complete.has(path)) return false;
    if (record.type === "finding") {
      if (record.finding != null || !["low", "medium", "high", "unknown"].includes(record.risk) ||
          (!nonempty(record.reason) && !nonempty(record.title))) return false;
      open.add(path);
    } else if (record.type === "file_reviewed") {
      if (!nonempty(record.summary) || !["none", "low", "medium", "high", "unknown"].includes(record.risk) ||
          Object.keys(record).some(key => !["type", "path", "risk", "summary"].includes(key))) return false;
      open.delete(path);
      complete.add(path);
    } else {
      return false;
    }
  }
  return complete.size > 0 && open.size === 0;
}
