import { createHash } from "node:crypto";
import { LRUCache } from "lru-cache";
import { validSnapshotPath } from "./snapshot.js";

interface ReviewInput {
  reviewStage?: string;
  reviewCallId?: string;
  canonicalUrl?: string;
  repoDir?: string;
  headSha?: string;
  baseSha?: string;
  userPrompt: string;
}

interface Location { path: string; line: number; text: string; tool: string; symbol?: string }
interface Entry {
  scope: string;
  callId: string;
  targets: string[];
  location: Location;
  tokens: string[];
  weight: number;
}

// Keep only source lines returned to a deep review, never reviews or tool
// arguments. Exact Git coordinates deduplicate overlapping reads and searches.
const lines = new LRUCache<string, Entry>({
  max: 12_000,
  maxSize: 10 * 1024 * 1024,
  sizeCalculation: (value, key) => Buffer.byteLength(JSON.stringify(value)) + Buffer.byteLength(key),
  ttl: 60 * 60_000,
});
const tools = new Set(["search_code", "find_definition", "find_references", "read_file"]);
const declaration = /\b(?:class|interface|enum|struct|object|type|def|function|func|fun|fn|trait|const|val|var|let)\s+(?:[\w.]+\.)?([A-Za-z_]\w*)/;
const pathOk = (value: unknown): value is string => typeof value === "string" && validSnapshotPath(value);

function identifiers(source: string) {
  const found = new Set<string>();
  for (const match of source.matchAll(/\b([A-Za-z_]\w{3,99})\b(\()?/g)) {
    if (match[2] || /[A-Z_]/.test(match[1])) found.add(match[1]);
    if (found.size === 128) break;
  }
  return [...found];
}

function capture(tool: string, input: unknown, text: string) {
  if (!tools.has(tool) || !input || typeof input !== "object" || !text) return [];
  const args = input as Record<string, unknown>;
  const read = tool === "read_file";
  const start = Number(args.startLine ?? 1);
  const candidates: Pick<Entry, "location" | "weight" | "tokens">[] = [];
  const rows = text.slice(0, 24000).split("\n");
  if (text.length > 24000) rows.pop();
  for (const [index, row] of rows.entries()) {
    const hit = read ? undefined : /^([^:]+):(\d+):(.*)$/s.exec(row);
    const path = read ? args.path : hit?.[1];
    const line = read ? start + index : Number(hit?.[2]);
    const source = read ? row : hit?.[3];
    if (!pathOk(path) || !Number.isSafeInteger(line) || line < 1 || !source ||
      source.length > 300 || source.includes("\uFFFD") || /^\s*(?:import |package |\/\/|\*|#)/.test(source)) continue;
    const tokens = identifiers(source).slice(0, 12);
    const symbol = declaration.exec(source)?.[1];
    if (!symbol && !tokens.length) continue;
    const weight = (symbol ? 4 : 0) + (tool === "find_definition" ? 3 : read ? 0 : 1);
    candidates.push({ location: { tool, path, line, text: source, symbol }, tokens, weight });
  }
  return candidates.sort((a, b) => b.weight - a.weight).slice(0, 32);
}

export function createReviewEvidence(options: ReviewInput) {
  const { reviewStage, reviewCallId, canonicalUrl, repoDir, headSha, baseSha, userPrompt } = options;
  if (reviewStage !== "review" || !reviewCallId || !canonicalUrl || !repoDir ||
    ![headSha, baseSha].every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(id ?? ""))) return;
  let data;
  try { data = JSON.parse(userPrompt); } catch { return; }
  if (!Array.isArray(data?.files) || data.sharedEvidence !== undefined ||
    (data.canonicalUrl && data.canonicalUrl !== canonicalUrl) || (data.headSha && data.headSha !== headSha) ||
    (data.baseSha && data.baseSha !== baseSha)) return;
  const targets = new Set<string>();
  const context = new Set<string>();
  const supplied = new Set<string>();
  const symbols = new Set<string>();
  function include(file: { path: string; annotatedDiff?: string }, primary: boolean) {
    if (!pathOk(file?.path)) return;
    (primary ? targets : context).add(file.path);
    if (typeof file.annotatedDiff !== "string") return;
    for (const row of file.annotatedDiff.split("\n")) {
      const match = /^\[H\d+\] (?:\+|\d+ )(\d+) \| /.exec(row);
      if (match) supplied.add(file.path + ":" + match[1]);
      if (primary && symbols.size < 2000) for (const token of identifiers(row)) symbols.add(token);
    }
  }
  for (const file of data.files) include(file, true);
  if (!targets.size) return;
  const task = data.reviewTask;
  if (Array.isArray(task?.contextPaths)) for (const path of task.contextPaths) if (pathOk(path)) context.add(path);
  if (Array.isArray(task?.evidence)) for (const file of task.evidence) include(file, false);

  if (Array.isArray(task?.unchanged)) for (const file of task.unchanged) {
    if (!pathOk(file?.path) || typeof file.source !== "string") continue;
    const completeLines = file.source.split("\n").length - 1;
    for (let line = 1; line <= completeLines; line++) supplied.add(file.path + ":" + line);
  }
  const scope = createHash("sha256").update(JSON.stringify([canonicalUrl, repoDir, baseSha, headSha])).digest("hex");
  const ranked: { score: number; location: Location }[] = [];
  for (const entry of lines.values()) {
    if (entry.scope !== scope || entry.callId === reviewCallId) continue;
    const { location, tokens, weight } = entry;
    if (supplied.has(location.path + ":" + location.line)) continue;
    const direct = targets.has(location.path) || context.has(location.path);
    const linked = entry.targets.some(path => targets.has(path) || context.has(path));
    const matches = tokens.filter(token => symbols.has(token));
    const exact = location.symbol && symbols.has(location.symbol);
    if (!direct && !exact && !matches.some(token => token.length >= 8) && !(linked && matches.length)) continue;
    const score = weight + (exact ? 20 : 0) + (direct ? 5 : 0) + (linked ? 3 : 0) + matches.length * 4;
    ranked.push({ score, location });
  }
  const sharedEvidence: Location[] = [];
  const counts = new Map<string, number>();
  let budget = 4096 - Buffer.byteLength(',"sharedEvidence":[]');
  for (const { location } of ranked.sort((a, b) => b.score - a.score)) {
    const count = counts.get(location.path) ?? 0;
    const size = 1 + Buffer.byteLength(JSON.stringify(location));
    if (count >= 4 || size > budget) continue;
    budget -= size;
    sharedEvidence.push(location);
    counts.set(location.path, count + 1);
    if (sharedEvidence.length >= 14) break;
  }
  const origins = [...targets].slice(0, 8);
  return {
    prompt: sharedEvidence.length ? JSON.stringify({ ...data, sharedEvidence }) : userPrompt,
    record(tool: string, input: unknown, text: string) {
      for (const candidate of capture(tool, input, text)) {
        const key = scope + ":" + candidate.location.path + ":" + candidate.location.line;
        if ((lines.peek(key)?.weight ?? -1) > candidate.weight) continue;
        lines.set(key, { ...candidate, scope, callId: reviewCallId, targets: origins });
      }
    },
  };
}
