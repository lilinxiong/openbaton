import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readDispatches } from "./dispatch-log.js";
import type {
  BuildInsightsOptions,
  DispatchRecord,
  EquivalentSaving,
  InsightDistItem,
  InsightRun,
  InsightTask,
  InsightTrendPoint,
  InsightTuningHint,
  InsightsHostFilter,
  InsightsRange,
  InsightsReport,
  ModelTier,
  TokenUsage,
} from "./insights-types.js";
import {
  WORK_MODES,
  resultsPath,
  type NativeResultRecord,
  type NativeResultStatus,
  type WorkMode,
} from "./native.js";
import { hostHome } from "./paths.js";
import {
  calculateTasksEquivalentSaving,
  classifyModelTier,
  defaultFlagshipModel,
  extractModelEffort,
  normalizeModelId,
} from "./pricing.js";

const MAX_FILES_PER_HOST = 200;
const DEFAULT_MAX_RUNS = 50;
const DAY_MS = 86_400_000;
const CORRELATION_LOOKBACK_MS = 60_000;
const CORRELATION_WINDOW_MS = 30 * 60_000;
const RESULT_WINDOW_MS = 4 * 3_600_000;

export interface HostSessionRecord {
  id: string;
  host: "agy" | "codex";
  parentId: string | null;
  cwd: string | null;
  title: string;
  model: string | null;
  effort: string | null;
  timestamp: string;
  endTimestamp: string | null;
  elapsedMs: number | null;
  usage: TokenUsage | null;
  status: "completed" | "retry" | "failed" | "unknown";
  agentName?: string | null;
  batonAttributed?: boolean;
  detectedWorkModes?: string[];
}

const IGNORED_WORK_MODE_TOKENS = new Set([
  "mode",
  "work_mode",
  "workmode",
  "string",
  "null",
  "unknown",
  "unspecified",
  "must",
  "is",
  "be",
  "for",
  "to",
  "in",
  "of",
  "or",
  "and",
  "the",
  "invalid",
]);

function extractBatonWorkModes(raw: string): string[] {
  if (!raw) return [];
  const found: string[] = [];
  const patterns = [
    /"work_mode"\s*:\s*"([a-z][a-z0-9_-]{1,31})"/g,
    /\bbaton\s+(?:spawn|match)\b[^\n]{0,240}?--work-mode(?:=|\s+)(?:["'])?([a-z][a-z0-9_-]{1,31})(?:["'])?/g,
  ];
  const matches: Array<{ index: number; mode: string }> = [];
  for (const re of patterns) {
    for (const m of raw.matchAll(re)) {
      const candidate = (m[1] || "").trim().toLowerCase();
      if (!candidate || IGNORED_WORK_MODE_TOKENS.has(candidate)) continue;
      // Drop truncated prefixes of known work modes (e.g. "implemen" from truncated logs)
      if (WORK_MODES.some((known) => known !== candidate && known.startsWith(candidate))) continue;
      matches.push({ index: m.index ?? 0, mode: candidate });
    }
  }
  matches.sort((a, b) => a.index - b.index);
  for (const item of matches) {
    // Collapse immediate duplicates from command + JSON response right next to each other
    if (found.length === 0 || found[found.length - 1] !== item.mode) {
      found.push(item.mode);
    }
  }
  return found;
}

function hasBatonMarker(raw: string): boolean {
  if (!raw) return false;
  return (
    raw.includes("[Baton worker brief]") ||
    raw.includes("baton spawn") ||
    raw.includes("$baton ") ||
    raw.includes("$baton\n") ||
    raw.includes("/baton ") ||
    raw.includes("/baton\n") ||
    raw.includes("/baton<")
  );
}

interface ReadonlySqlite {
  all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[];
  close(): void;
}

interface BunSqliteDb {
  query(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

interface NodeSqliteDb {
  prepare(sql: string): { all(...params: unknown[]): unknown[] };
  close(): void;
}

/** Open a SQLite database strictly in readonly mode, returning null if unavailable or unreadable. */
async function openReadonlySqlite(dbPath: string): Promise<ReadonlySqlite | null> {
  try {
    if (!fs.existsSync(dbPath)) return null;
  } catch {
    return null;
  }

  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  const candidates = isBun ? ["bun:sqlite", "node:sqlite"] : ["node:sqlite", "bun:sqlite"];

  for (const modName of candidates) {
    try {
      const mod = (await import(modName)) as Record<string, unknown>;
      if (modName === "bun:sqlite" && typeof mod.Database === "function") {
        const DatabaseCtor = mod.Database as new (
          file: string,
          opts?: { readonly?: boolean },
        ) => BunSqliteDb;
        const db = new DatabaseCtor(dbPath, { readonly: true });
        return {
          all<T>(sql: string, ...params: unknown[]): T[] {
            return db.query(sql).all(...params) as T[];
          },
          close(): void {
            try {
              db.close();
            } catch {
              // Ignore close errors on readonly handle.
            }
          },
        };
      }
      if (modName === "node:sqlite" && typeof mod.DatabaseSync === "function") {
        const DatabaseSyncCtor = mod.DatabaseSync as new (
          file: string,
          opts?: { readOnly?: boolean },
        ) => NodeSqliteDb;
        const db = new DatabaseSyncCtor(dbPath, { readOnly: true });
        return {
          all<T>(sql: string, ...params: unknown[]): T[] {
            return db.prepare(sql).all(...params) as T[];
          },
          close(): void {
            try {
              db.close();
            } catch {
              // Ignore close errors on readonly handle.
            }
          },
        };
      }
    } catch {
      // Try next sqlite provider or fall back gracefully.
    }
  }
  return null;
}

function toNonNegInt(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

function parseWorkspaceCwd(workspaceUrisRaw: unknown): string | null {
  if (typeof workspaceUrisRaw !== "string" || !workspaceUrisRaw.trim()) return null;
  try {
    const parsed = JSON.parse(workspaceUrisRaw) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of list) {
      if (typeof entry !== "string" || !entry.trim()) continue;
      if (entry.startsWith("file://")) {
        try {
          return fileURLToPath(entry);
        } catch {
          return decodeURIComponent(entry.replace(/^file:\/\//, ""));
        }
      }
      return entry;
    }
  } catch {
    // Ignore non-JSON workspace_uris.
  }
  return null;
}

function cleanSnippet(raw: unknown, maxLen = 120): string {
  if (typeof raw !== "string") return "";
  const compact = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

interface AgySummaryMeta {
  title: string | null;
  cwd: string | null;
  parentId: string | null;
  agentName: string | null;
  lastModifiedTime: string | null;
  model: string | null;
}

async function readAgySummaryMetadata(agyDir: string): Promise<Map<string, AgySummaryMeta>> {
  const map = new Map<string, AgySummaryMeta>();
  const db = await openReadonlySqlite(path.join(agyDir, "conversation_summaries.db"));
  if (!db) return map;

  try {
    try {
      const rows = db.all<Record<string, unknown>>(
        "SELECT conversation_id, title, last_modified_time, workspace_uris, agent_name, parent_conversation_id FROM conversation_summaries",
      );
      for (const row of rows) {
        const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
        if (!id) continue;
        const parentRaw =
          typeof row.parent_conversation_id === "string"
            ? row.parent_conversation_id.trim()
            : "";
        map.set(id, {
          title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : null,
          cwd: parseWorkspaceCwd(row.workspace_uris),
          parentId: parentRaw || null,
          agentName:
            typeof row.agent_name === "string" && row.agent_name.trim()
              ? row.agent_name.trim()
              : null,
          lastModifiedTime: normalizeIsoTimestamp(row.last_modified_time),
          model: null,
        });
      }
    } catch {
      // Optional table may not exist or have different columns.
    }

    try {
      const parents = db.all<Record<string, unknown>>(
        "SELECT conversation_id, parent_id FROM conversation_parents",
      );
      for (const row of parents) {
        const id = typeof row.conversation_id === "string" ? row.conversation_id.trim() : "";
        const parentId = typeof row.parent_id === "string" ? row.parent_id.trim() : "";
        if (!id || !parentId) continue;
        const existing = map.get(id);
        if (existing) {
          if (!existing.parentId) existing.parentId = parentId;
        } else {
          map.set(id, {
            title: null,
            cwd: null,
            parentId,
            agentName: null,
            lastModifiedTime: null,
            model: null,
          });
        }
      }
    } catch {
      // Optional table.
    }
  } finally {
    db.close();
  }

  return map;
}

async function readAgyConversationDbFallback(
  agyDir: string,
  conversationId: string,
): Promise<Partial<AgySummaryMeta>> {
  const dbPath = path.join(agyDir, "conversations", `${conversationId}.db`);
  const db = await openReadonlySqlite(dbPath);
  if (!db) return {};

  const meta: Partial<AgySummaryMeta> = {};
  try {
    const tables = new Set(
      db
        .all<{ name?: unknown }>("SELECT name FROM sqlite_master WHERE type = 'table'")
        .map((row) => (typeof row.name === "string" ? row.name : ""))
        .filter(Boolean),
    );

    if (tables.has("conversation_meta") || tables.has("metadata")) {
      const table = tables.has("conversation_meta") ? "conversation_meta" : "metadata";
      try {
        const rows = db.all<Record<string, unknown>>(`SELECT * FROM ${table} LIMIT 1`);
        const row = rows[0];
        if (row) {
          if (typeof row.title === "string" && row.title.trim()) meta.title = row.title.trim();
          if (typeof row.cwd === "string" && row.cwd.trim()) meta.cwd = row.cwd.trim();
          if (typeof row.parent_id === "string" && row.parent_id.trim()) {
            meta.parentId = row.parent_id.trim();
          } else if (
            typeof row.parent_conversation_id === "string" &&
            row.parent_conversation_id.trim()
          ) {
            meta.parentId = row.parent_conversation_id.trim();
          }
          if (typeof row.model === "string" && row.model.trim()) meta.model = row.model.trim();
        }
      } catch {
        // Ignore unknown metadata schema.
      }
    }

    if (!meta.parentId && tables.has("parent_references")) {
      try {
        const rows = db.all<Record<string, unknown>>("SELECT * FROM parent_references LIMIT 1");
        const row = rows[0];
        if (row && typeof row.parent_id === "string" && row.parent_id.trim()) {
          meta.parentId = row.parent_id.trim();
        }
      } catch {
        // Real parent_references stores protobuf blobs; ignore.
      }
    }
  } catch {
    // Ignore unreadable sqlite database.
  } finally {
    db.close();
  }

  return meta;
}

/** Resolve the Antigravity data root directory from env or user home. */
export function agyDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env.BATON_AGY_DATA_DIR || "").trim();
  return override || path.join(hostHome(env), ".gemini", "antigravity");
}

/** Resolve the Codex home directory from env or user home. */
export function codexHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = String(env.BATON_CODEX_HOME || env.CODEX_HOME || "").trim();
  return override || path.join(hostHome(env), ".codex");
}

interface FileCacheEntry {
  mtimeMs: number;
  size: number;
  metaRev: string;
  record: HostSessionRecord;
}

const agySessionCache = new Map<string, FileCacheEntry>();
const codexSessionCache = new Map<string, FileCacheEntry>();

function fileStatRev(filePath: string): string {
  try {
    const st = fs.statSync(filePath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "missing";
  }
}

export interface ScanHostOptions {
  cutoffMs?: number | null;
  limit?: number | null;
}

function normalizeScanOptions(arg?: number | ScanHostOptions): { cutoffMs: number | null; limit: number | null } {
  if (typeof arg === "number") {
    return { cutoffMs: null, limit: arg > 0 ? arg : null };
  }
  return {
    cutoffMs: arg?.cutoffMs ?? null,
    limit: arg?.limit && arg.limit > 0 ? arg.limit : null,
  };
}

/** Scan Antigravity transcripts and optional readonly SQLite metadata into session records. */
export async function scanAntigravitySessions(
  env: NodeJS.ProcessEnv = process.env,
  options?: number | ScanHostOptions,
): Promise<HostSessionRecord[]> {
  const { cutoffMs, limit } = normalizeScanOptions(options);
  const agyDir = agyDataDir(env);
  const brainDir = path.join(agyDir, "brain");
  let entries: fs.Dirent[];
  try {
    if (!fs.existsSync(brainDir)) return [];
    entries = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const mtimeCutoff = cutoffMs !== null ? cutoffMs - DAY_MS : null;
  const candidates: Array<{ id: string; transcriptPath: string; mtimeMs: number; size: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const transcriptPath = path.join(
      brainDir,
      entry.name,
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    try {
      const stat = fs.statSync(transcriptPath);
      if (!stat.isFile()) continue;
      if (mtimeCutoff !== null && stat.mtimeMs < mtimeCutoff) continue;
      candidates.push({ id: entry.name, transcriptPath, mtimeMs: stat.mtimeMs, size: stat.size });
    } catch {
      // Skip missing or unreadable transcript_full.jsonl.
    }
  }

  if (candidates.length === 0) return [];
  candidates.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const selected = limit !== null ? candidates.slice(0, limit) : candidates;

  const summaryRev = `${fileStatRev(path.join(agyDir, "conversation_summaries.db"))}|${fileStatRev(path.join(agyDir, "conversation_summaries.db-wal"))}`;
  let summaries: Map<string, AgySummaryMeta> | null = null;
  const sessions: HostSessionRecord[] = [];

  for (const item of selected) {
    const cached = agySessionCache.get(item.transcriptPath);
    if (
      cached &&
      cached.mtimeMs === item.mtimeMs &&
      cached.size === item.size &&
      cached.metaRev === summaryRev
    ) {
      sessions.push(cached.record);
      continue;
    }

    if (summaries === null) {
      summaries = await readAgySummaryMetadata(agyDir);
    }

    let raw: string;
    try {
      raw = fs.readFileSync(item.transcriptPath, "utf8");
    } catch {
      continue;
    }

    let inputTokens = 0;
    let cachedTokens = 0;
    let outputTokens = 0;
    let plannerCount = 0;
    let model: string | null = null;
    let firstAt: string | null = null;
    let lastAt: string | null = null;
    let fallbackTitle = "";
    let lastStatus: HostSessionRecord["status"] = "unknown";

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const createdAt = normalizeIsoTimestamp(obj.created_at);
      if (createdAt) {
        if (!firstAt) firstAt = createdAt;
        lastAt = createdAt;
      }

      if (!fallbackTitle && obj.type === "USER_INPUT") {
        fallbackTitle = cleanSnippet(obj.content);
      }

      if (obj.type === "PLANNER_RESPONSE") {
        plannerCount += 1;
        const uncached = toNonNegInt(obj.input_tokens);
        const cached = toNonNegInt(obj.cache_read_tokens);
        const output = toNonNegInt(obj.output_tokens);
        inputTokens += uncached + cached;
        cachedTokens += cached;
        outputTokens += output;
        if (typeof obj.model === "string" && obj.model.trim()) {
          model = obj.model.trim();
        }
        if (obj.status === "DONE") lastStatus = "completed";
      }
    }

    let summary = summaries.get(item.id);
    if (!summary) {
      const dbFallback = await readAgyConversationDbFallback(agyDir, item.id);
      if (
        dbFallback.title ||
        dbFallback.cwd ||
        dbFallback.parentId ||
        dbFallback.model
      ) {
        summary = {
          title: summary?.title || dbFallback.title || null,
          cwd: summary?.cwd || dbFallback.cwd || null,
          parentId: summary?.parentId || dbFallback.parentId || null,
          agentName: summary?.agentName || null,
          lastModifiedTime: summary?.lastModifiedTime || null,
          model: summary?.model || dbFallback.model || null,
        };
      }
    }

    const effectiveModel = model || summary?.model || null;
    const totalTokens = inputTokens + outputTokens;
    const usage: TokenUsage | null =
      plannerCount > 0 || totalTokens > 0
        ? {
            input_tokens: inputTokens,
            cached_input_tokens: cachedTokens,
            output_tokens: outputTokens,
            total_tokens: totalTokens,
          }
        : null;

    const timestamp =
      firstAt || summary?.lastModifiedTime || new Date(item.mtimeMs).toISOString();
    const elapsedMs =
      firstAt && lastAt ? Math.max(0, Date.parse(lastAt) - Date.parse(firstAt)) : null;

    const isBaton = hasBatonMarker(raw);
    const record: HostSessionRecord = {
      id: item.id,
      host: "agy",
      parentId: summary?.parentId || null,
      cwd: summary?.cwd || null,
      title: summary?.title || fallbackTitle || summary?.agentName || item.id,
      model: effectiveModel,
      effort: effectiveModel ? extractModelEffort(effectiveModel) : null,
      timestamp,
      endTimestamp: lastAt,
      elapsedMs,
      usage,
      status: lastStatus,
      agentName: summary?.agentName || null,
      batonAttributed: isBaton,
      detectedWorkModes: isBaton ? extractBatonWorkModes(raw) : [],
    };
    agySessionCache.set(item.transcriptPath, {
      mtimeMs: item.mtimeMs,
      size: item.size,
      metaRev: summaryRev,
      record,
    });
    sessions.push(record);
  }

  return sessions;
}

function walkJsonlFiles(
  rootDir: string,
  out: Array<{ filePath: string; mtimeMs: number; size: number }>,
  mtimeCutoff: number | null = null,
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      walkJsonlFiles(fullPath, out, mtimeCutoff);
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      try {
        const stat = fs.statSync(fullPath);
        if (mtimeCutoff !== null && stat.mtimeMs < mtimeCutoff) continue;
        out.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
        // Ignore stat failures.
      }
    }
  }
}

function parseTokenSnapshot(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const input = toNonNegInt(record.input_tokens);
  const cached = Math.min(toNonNegInt(record.cached_input_tokens), input);
  const output = toNonNegInt(record.output_tokens);
  const declaredTotal = toNonNegInt(record.total_tokens);
  const total = Math.max(declaredTotal, input + output);
  if (input === 0 && output === 0 && total === 0) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    total_tokens: total,
  };
}

function readCodexSessionIndex(codexHome: string): Map<string, string> {
  const indexMap = new Map<string, string>();
  const indexPath = path.join(codexHome, "session_index.jsonl");
  let raw: string;
  try {
    if (!fs.existsSync(indexPath)) return indexMap;
    raw = fs.readFileSync(indexPath, "utf8");
  } catch {
    return indexMap;
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      const name = typeof obj.thread_name === "string" ? obj.thread_name.trim() : "";
      if (id && name) indexMap.set(id, name);
    } catch {
      // ignore malformed lines
    }
  }
  return indexMap;
}

/** Scan Codex rollout JSONL logs (both sessions and archived_sessions) into session records. */
export async function scanCodexSessions(
  env: NodeJS.ProcessEnv = process.env,
  options?: number | ScanHostOptions,
): Promise<HostSessionRecord[]> {
  const { cutoffMs, limit } = normalizeScanOptions(options);
  const codexHome = codexHomeDir(env);
  const scanDirs = [
    path.join(codexHome, "sessions"),
    path.join(codexHome, "archived_sessions"),
  ];
  const mtimeCutoff = cutoffMs !== null ? cutoffMs - DAY_MS : null;
  const allFiles: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  for (const dir of scanDirs) {
    try {
      if (fs.existsSync(dir)) walkJsonlFiles(dir, allFiles, mtimeCutoff);
    } catch {
      // Ignore unreadable directory
    }
  }
  if (allFiles.length === 0) return [];

  allFiles.sort((left, right) => right.mtimeMs - left.mtimeMs);
  const selected = limit !== null ? allFiles.slice(0, limit) : allFiles;
  const indexRev = fileStatRev(path.join(codexHome, "session_index.jsonl"));
  let sessionIndex: Map<string, string> | null = null;
  const byId = new Map<string, HostSessionRecord>();

  for (const file of selected) {
    const cached = codexSessionCache.get(file.filePath);
    if (
      cached &&
      cached.mtimeMs === file.mtimeMs &&
      cached.size === file.size &&
      cached.metaRev === indexRev
    ) {
      if (!byId.has(cached.record.id)) byId.set(cached.record.id, cached.record);
      continue;
    }

    if (sessionIndex === null) {
      sessionIndex = readCodexSessionIndex(codexHome);
    }

    let raw: string;
    try {
      raw = fs.readFileSync(file.filePath, "utf8");
    } catch {
      continue;
    }

    let id = path.basename(file.filePath, ".jsonl");
    let parentId: string | null = null;
    let cwd: string | null = null;
    let model: string | null = null;
    let effort: string | null = null;
    let startTimestamp: string | null = null;
    let endTimestamp: string | null = null;
    let title = "";
    let agentNickname = "";
    let completed = false;
    let latestTotalUsage: TokenUsage | null = null;
    let accumulatedLastInput = 0;
    let accumulatedLastCached = 0;
    let accumulatedLastOutput = 0;
    let hasLastDelta = false;

    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        continue;
      }

      const lineTimestamp = normalizeIsoTimestamp(obj.timestamp);
      if (lineTimestamp) {
        if (!startTimestamp) startTimestamp = lineTimestamp;
        endTimestamp = lineTimestamp;
      }

      const payload =
        obj.payload && typeof obj.payload === "object"
          ? (obj.payload as Record<string, unknown>)
          : null;

      if (obj.type === "session_meta" && payload) {
        const metaId =
          typeof payload.id === "string" && payload.id.trim()
            ? payload.id.trim()
            : typeof payload.thread_id === "string" && payload.thread_id.trim()
              ? payload.thread_id.trim()
              : null;
        if (metaId) id = metaId;

        const explicitParent =
          typeof payload.parent_thread_id === "string" && payload.parent_thread_id.trim()
            ? payload.parent_thread_id.trim()
            : null;
        const sessionId =
          typeof payload.session_id === "string" && payload.session_id.trim()
            ? payload.session_id.trim()
            : null;
        if (explicitParent && explicitParent !== id) {
          parentId = explicitParent;
        } else if (sessionId && sessionId !== id) {
          parentId = sessionId;
        }

        if (typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        if (typeof payload.agent_nickname === "string" && payload.agent_nickname.trim()) {
          agentNickname = payload.agent_nickname.trim();
        }
        const metaTs = normalizeIsoTimestamp(payload.timestamp);
        if (metaTs) startTimestamp = metaTs;
      } else if (obj.type === "turn_context" && payload) {
        if (typeof payload.model === "string" && payload.model.trim()) {
          model = payload.model.trim();
        }
        if (!cwd && typeof payload.cwd === "string" && payload.cwd.trim()) {
          cwd = payload.cwd.trim();
        }
        const ctxEffort =
          typeof payload.reasoning_effort === "string" && payload.reasoning_effort.trim()
            ? payload.reasoning_effort.trim()
            : typeof payload.effort === "string" && payload.effort.trim()
              ? payload.effort.trim()
              : null;
        if (ctxEffort) effort = ctxEffort;
      } else if (obj.type === "event_msg" && payload) {
        if (payload.type === "thread_settings_applied") {
          const settings =
            payload.thread_settings && typeof payload.thread_settings === "object"
              ? (payload.thread_settings as Record<string, unknown>)
              : null;
          if (!model && settings && typeof settings.model === "string" && settings.model.trim()) {
            model = settings.model.trim();
          }
          if (
            !effort &&
            settings &&
            typeof settings.reasoning_effort === "string" &&
            settings.reasoning_effort.trim()
          ) {
            effort = settings.reasoning_effort.trim();
          }
        } else if (payload.type === "user_message" && !title) {
          title = cleanSnippet(payload.message ?? payload.text ?? payload.content);
        } else if (payload.type === "token_count") {
          const info =
            payload.info && typeof payload.info === "object"
              ? (payload.info as Record<string, unknown>)
              : null;
          if (info) {
            const totalSnap = parseTokenSnapshot(info.total_token_usage);
            if (totalSnap) {
              latestTotalUsage = totalSnap;
            } else {
              const lastSnap = parseTokenSnapshot(info.last_token_usage);
              if (lastSnap) {
                hasLastDelta = true;
                accumulatedLastInput += lastSnap.input_tokens;
                accumulatedLastCached += lastSnap.cached_input_tokens;
                accumulatedLastOutput += lastSnap.output_tokens;
              }
            }
          }
        } else if (payload.type === "task_complete") {
          completed = true;
        }
      } else if (obj.type === "token_count") {
        const info =
          obj.info && typeof obj.info === "object"
            ? (obj.info as Record<string, unknown>)
            : null;
        if (info) {
          const totalSnap = parseTokenSnapshot(info.total_token_usage);
          if (totalSnap) latestTotalUsage = totalSnap;
        }
      }
    }

    const usage: TokenUsage | null =
      latestTotalUsage ||
      (hasLastDelta
        ? {
            input_tokens: accumulatedLastInput,
            cached_input_tokens: accumulatedLastCached,
            output_tokens: accumulatedLastOutput,
            total_tokens: accumulatedLastInput + accumulatedLastOutput,
          }
        : null);

    const effectiveTimestamp = startTimestamp || new Date(file.mtimeMs).toISOString();
    const elapsedMs =
      startTimestamp && endTimestamp
        ? Math.max(0, Date.parse(endTimestamp) - Date.parse(startTimestamp))
        : null;

    const indexedSelf = sessionIndex.get(id) || "";
    const indexedParent = parentId ? sessionIndex.get(parentId) || "" : "";
    const resolvedTitle =
      indexedSelf ||
      (indexedParent ? (agentNickname ? `${indexedParent} · ${agentNickname}` : indexedParent) : "") ||
      title ||
      (cwd ? `${path.basename(cwd)}${agentNickname ? ` · ${agentNickname}` : ""}` : id);

    const isBaton = hasBatonMarker(raw);
    const record: HostSessionRecord = {
      id,
      host: "codex",
      parentId,
      cwd,
      title: resolvedTitle,
      model,
      effort: effort || (model ? extractModelEffort(model) : null),
      timestamp: effectiveTimestamp,
      endTimestamp,
      elapsedMs,
      usage,
      status: completed ? "completed" : usage ? "completed" : "unknown",
      batonAttributed: isBaton,
      detectedWorkModes: isBaton ? extractBatonWorkModes(raw) : [],
    };
    codexSessionCache.set(file.filePath, {
      mtimeMs: file.mtimeMs,
      size: file.size,
      metaRev: indexRev,
      record,
    });
    if (!byId.has(record.id)) byId.set(record.id, record);
  }

  return [...byId.values()];
}

function readAllNativeResults(
  env: NodeJS.ProcessEnv,
  hostFilter: InsightsHostFilter,
  cutoffMs: number | null,
): NativeResultRecord[] {
  const file = resultsPath(env);
  let raw: string;
  try {
    if (!fs.existsSync(file)) return [];
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }

  const out: NativeResultRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const item = JSON.parse(trimmed) as NativeResultRecord;
      if (
        !item ||
        typeof item.cwd !== "string" ||
        typeof item.host !== "string" ||
        typeof item.model !== "string" ||
        typeof item.timestamp !== "string" ||
        !["completed", "blocked", "failed"].includes(item.status)
      ) {
        continue;
      }
      if (hostFilter !== "all" && item.host.toLowerCase() !== hostFilter) continue;
      const ts = Date.parse(item.timestamp);
      if (Number.isNaN(ts)) continue;
      if (cutoffMs !== null && ts < cutoffMs) continue;
      out.push(item);
    } catch {
      // Ignore malformed lines.
    }
  }
  return out;
}

function sumUsage(usages: ReadonlyArray<TokenUsage | null>): TokenUsage | null {
  let input = 0;
  let cached = 0;
  let output = 0;
  let total = 0;
  let hasAny = false;
  for (const usage of usages) {
    if (!usage) continue;
    hasAny = true;
    input += usage.input_tokens;
    cached += usage.cached_input_tokens;
    output += usage.output_tokens;
    total += usage.total_tokens;
  }
  if (!hasAny) return null;
  return {
    input_tokens: input,
    cached_input_tokens: cached,
    output_tokens: output,
    total_tokens: total,
  };
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function normalizeRange(range: unknown): InsightsRange {
  if (range === "7d" || range === "30d" || range === "all") return range;
  return "7d";
}

function normalizeHostFilter(host: unknown): InsightsHostFilter {
  if (host === "all" || host === "codex" || host === "agy") return host;
  return "all";
}

function modelsMatch(left: string | null | undefined, right: string | null | undefined): boolean {
  if (!left || !right) return false;
  if (left.trim().toLowerCase() === right.trim().toLowerCase()) return true;
  return normalizeModelId(left) === normalizeModelId(right);
}

function resolveStatusFromResults(records: readonly NativeResultRecord[]): {
  accepted: boolean;
  retries: number;
  status: InsightTask["status"];
} {
  if (records.length === 0) {
    return { accepted: true, retries: 0, status: "completed" };
  }
  const sorted = [...records].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );
  const retries = sorted.filter((item) => item.status !== "completed").length;
  const lastStatus: NativeResultStatus = sorted[sorted.length - 1].status;
  return {
    accepted: lastStatus === "completed",
    retries,
    status: lastStatus === "completed" ? "completed" : lastStatus === "blocked" ? "retry" : "failed",
  };
}

function toDistItems(
  buckets: Map<string, { runs: number; tokens: number }>,
  totalRuns: number,
  totalTokens: number,
): InsightDistItem[] {
  const useTokens = totalTokens > 0;
  const denom = useTokens ? totalTokens : totalRuns;
  return [...buckets.entries()]
    .map(([key, bucket]) => ({
      key,
      runs: bucket.runs,
      tokens: bucket.tokens,
      pct: denom > 0 ? round1(((useTokens ? bucket.tokens : bucket.runs) / denom) * 100) : 0,
    }))
    .sort((left, right) =>
      useTokens
        ? right.tokens - left.tokens || right.runs - left.runs
        : right.runs - left.runs || right.tokens - left.tokens,
    );
}

function formatLocalDay(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function toLocalDay(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso.slice(0, 10);
  return formatLocalDay(new Date(ms));
}

function buildTrend(
  entries: ReadonlyArray<{
    day: string;
    tier: ModelTier;
    mode: string;
    model: string;
    tokens: number;
  }>,
  range: InsightsRange,
  now: Date,
  trendModes: readonly string[],
): InsightTrendPoint[] {
  const byDay = new Map<string, InsightTrendPoint>();
  const dayModeModels = new Map<string, Map<string, Map<string, { runs: number; tokens: number }>>>();

  const makeEmptyPoint = (day: string): InsightTrendPoint => {
    const by_mode_runs: Record<string, number> = {};
    const by_mode_tokens: Record<string, number> = {};
    for (const m of trendModes) {
      by_mode_runs[m] = 0;
      by_mode_tokens[m] = 0;
    }
    return {
      day,
      light_runs: 0,
      heavy_runs: 0,
      light_tokens: 0,
      heavy_tokens: 0,
      by_mode_runs,
      by_mode_tokens,
      by_mode_models: {},
      by_model_runs: {},
      by_model_tokens: {},
    };
  };

  // Pre-fill continuous local calendar days for 7d / 30d ranges
  const spanDays = range === "7d" ? 7 : range === "30d" ? 30 : 0;
  if (spanDays > 0) {
    const endLocal = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    for (let offset = spanDays - 1; offset >= 0; offset -= 1) {
      const dt = new Date(endLocal.getTime() - offset * DAY_MS);
      const day = formatLocalDay(dt);
      byDay.set(day, makeEmptyPoint(day));
    }
  }

  for (const entry of entries) {
    let point = byDay.get(entry.day);
    if (!point) {
      if (spanDays > 0) continue; // Outside continuous window
      point = makeEmptyPoint(entry.day);
      byDay.set(entry.day, point);
    }
    if (entry.tier === "light") {
      point.light_runs += 1;
      point.light_tokens += entry.tokens;
    } else {
      point.heavy_runs += 1;
      point.heavy_tokens += entry.tokens;
    }
    if (point.by_mode_runs && point.by_mode_tokens) {
      point.by_mode_runs[entry.mode] = (point.by_mode_runs[entry.mode] || 0) + 1;
      point.by_mode_tokens[entry.mode] = (point.by_mode_tokens[entry.mode] || 0) + entry.tokens;
    }
    let modeMap = dayModeModels.get(entry.day);
    if (!modeMap) {
      modeMap = new Map();
      dayModeModels.set(entry.day, modeMap);
    }
    let modelMap = modeMap.get(entry.mode);
    if (!modelMap) {
      modelMap = new Map();
      modeMap.set(entry.mode, modelMap);
    }
    const modelName = (entry.model || "unknown").trim() || "unknown";
    if (point.by_model_runs && point.by_model_tokens) {
      point.by_model_runs[modelName] = (point.by_model_runs[modelName] || 0) + 1;
      point.by_model_tokens[modelName] = (point.by_model_tokens[modelName] || 0) + entry.tokens;
    }
    const cur = modelMap.get(modelName) || { runs: 0, tokens: 0 };
    cur.runs += 1;
    cur.tokens += entry.tokens;
    modelMap.set(modelName, cur);
  }

  for (const [day, point] of byDay.entries()) {
    const modeMap = dayModeModels.get(day);
    if (!modeMap) continue;
    const byModeModels: Record<string, Array<{ model: string; runs: number; tokens: number }>> = {};
    for (const [mode, modelMap] of modeMap.entries()) {
      byModeModels[mode] = [...modelMap.entries()]
        .map(([model, stats]) => ({ model, runs: stats.runs, tokens: stats.tokens }))
        .sort((a, b) => b.tokens - a.tokens || b.runs - a.runs);
    }
    point.by_mode_models = byModeModels;
  }

  return [...byDay.values()].sort((left, right) => left.day.localeCompare(right.day));
}

function computeTuningHint(
  runs: readonly InsightRun[],
  observedRunIds: ReadonlySet<string>,
): InsightTuningHint | null {
  const groups = new Map<
    string,
    { host: string; work_mode: string; samples: number; retriedOrFailed: number }
  >();

  for (const run of runs) {
    if (!run.work_mode || !observedRunIds.has(run.id)) continue;
    const key = `${run.host}:${run.work_mode}`;
    let group = groups.get(key);
    if (!group) {
      group = { host: run.host, work_mode: run.work_mode, samples: 0, retriedOrFailed: 0 };
      groups.set(key, group);
    }
    group.samples += 1;
    if (run.retries > 0 || !run.accepted) {
      group.retriedOrFailed += 1;
    }
  }

  let best: InsightTuningHint | null = null;
  for (const group of groups.values()) {
    if (group.samples < 3) continue;
    const retryRatePct = round1((group.retriedOrFailed / group.samples) * 100);
    if (retryRatePct < 25) continue;
    if (
      !best ||
      retryRatePct > best.retry_rate_pct ||
      (retryRatePct === best.retry_rate_pct && group.samples > best.sample_count)
    ) {
      best = {
        host: group.host,
        work_mode: group.work_mode,
        retry_rate_pct: retryRatePct,
        sample_count: group.samples,
      };
    }
  }

  return best;
}

const EMPTY_SAVING: EquivalentSaving = {
  actual_usd: null,
  baseline_usd: null,
  saved_usd: null,
  saved_pct: null,
  baseline_model: null,
};

/**
 * Build the aggregated Efficiency & Usage Insights report by correlating
 * `~/.baton/dispatches.jsonl`, `~/.baton/results.jsonl`, and local host sessions
 * (Antigravity + Codex) in read-only mode.
 */
export async function buildInsightsReport(
  options: BuildInsightsOptions = {},
): Promise<InsightsReport> {
  const env = options.env || process.env;
  const range = normalizeRange(options.range);
  const host = normalizeHostFilter(options.host);
  const now = options.now || new Date();
  const maxRuns =
    options.maxRuns && options.maxRuns > 0 ? options.maxRuns : DEFAULT_MAX_RUNS;

  const cutoffMs =
    range === "7d"
      ? now.getTime() - 7 * DAY_MS
      : range === "30d"
        ? now.getTime() - 30 * DAY_MS
        : null;
  const sinceDate = cutoffMs !== null ? new Date(cutoffMs) : undefined;

  const dispatches = readDispatches({ env, host, since: sinceDate });
  const results = readAllNativeResults(env, host, cutoffMs);

  const [agySessions, codexSessions] = await Promise.all([
    host === "all" || host === "agy"
      ? scanAntigravitySessions(env, { cutoffMs })
      : Promise.resolve([]),
    host === "all" || host === "codex"
      ? scanCodexSessions(env, { cutoffMs })
      : Promise.resolve([]),
  ]);

  const rawHostSessions = [...agySessions, ...codexSessions];
  const allHostSessions = rawHostSessions.filter((session) => {
    if (cutoffMs === null) return true;
    const endTs = session.endTimestamp ? Date.parse(session.endTimestamp) : NaN;
    const startTs = Date.parse(session.timestamp);
    const activeTs = !Number.isNaN(endTs) ? endTs : startTs;
    return !Number.isNaN(activeTs) && activeTs >= cutoffMs;
  });

  const hostsWithUsageSet = new Set<string>();
  for (const session of allHostSessions) {
    if (session.usage && session.usage.total_tokens > 0) {
      hostsWithUsageSet.add(session.host);
    }
  }
  const hosts_with_usage = [...hostsWithUsageSet].sort();
  const usage_available = hosts_with_usage.length > 0;

  const rootById = new Map<string, HostSessionRecord>();
  const childrenByParent = new Map<string, HostSessionRecord[]>();
  for (const session of allHostSessions) {
    if (session.parentId) {
      const list = childrenByParent.get(session.parentId) || [];
      list.push(session);
      childrenByParent.set(session.parentId, list);
    } else {
      rootById.set(session.id, session);
    }
  }

  const standaloneSessions = [...rootById.values()].filter(
    (session) => !childrenByParent.has(session.id),
  );

  // Correlate each dispatch with native results in ~/.baton/results.jsonl (chronological matching)
  const dispatchResults = new Map<string, NativeResultRecord[]>();
  const closedDispatches = new Set<string>();
  const chronoDispatches = [...dispatches].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );
  const chronoResults = [...results].sort(
    (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
  );

  for (const res of chronoResults) {
    const resMs = Date.parse(res.timestamp);
    const resCwd = path.resolve(res.cwd);
    const eligible = chronoDispatches.filter((dispatch) => {
      if (closedDispatches.has(dispatch.id)) return false;
      if (dispatch.host !== res.host) return false;
      if (path.resolve(dispatch.cwd) !== resCwd) return false;
      if (!modelsMatch(res.model, dispatch.model_id)) return false;
      const dispatchMs = Date.parse(dispatch.timestamp);
      return resMs >= dispatchMs - 5_000 && resMs <= dispatchMs + RESULT_WINDOW_MS;
    });
    if (eligible.length === 0) continue;

    // Prefer an open dispatch with no results yet (oldest first), else latest open retry dispatch
    const target =
      eligible.find((dispatch) => (dispatchResults.get(dispatch.id)?.length ?? 0) === 0) ||
      eligible[eligible.length - 1];
    const list = dispatchResults.get(target.id) || [];
    list.push(res);
    dispatchResults.set(target.id, list);
    if (res.status === "completed") {
      closedDispatches.add(target.id);
    }
  }

  // Correlate dispatches with host worker sessions (or standalone sessions)
  const usedSessionIds = new Set<string>();
  const matchedDispatchesByParent = new Map<string, DispatchRecord[]>();
  const standaloneMatchedRuns: Array<{
    dispatch: DispatchRecord;
    session: HostSessionRecord;
  }> = [];
  const unmatchedDispatches: DispatchRecord[] = [];

  const allWorkers = [...childrenByParent.values()].flat();

  for (const dispatch of dispatches) {
    const dispatchMs = Date.parse(dispatch.timestamp);
    const dispatchCwd = path.resolve(dispatch.cwd);

    const findBestCandidate = (pool: readonly HostSessionRecord[]): HostSessionRecord | null => {
      let best: HostSessionRecord | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const candidate of pool) {
        if (usedSessionIds.has(candidate.id)) continue;
        if (candidate.host !== dispatch.host) continue;
        if (candidate.cwd && path.resolve(candidate.cwd) !== dispatchCwd) continue;
        const candMs = Date.parse(candidate.timestamp);
        if (
          candMs < dispatchMs - CORRELATION_LOOKBACK_MS ||
          candMs > dispatchMs + CORRELATION_WINDOW_MS
        ) {
          continue;
        }
        const modelPenalty = modelsMatch(candidate.model, dispatch.model_id) ? 0 : 10_000_000;
        const cwdPenalty = candidate.cwd ? 0 : 1_000_000;
        const score = modelPenalty + cwdPenalty + Math.abs(candMs - dispatchMs);
        if (score < bestScore) {
          bestScore = score;
          best = candidate;
        }
      }
      return best;
    };

    const workerMatch = findBestCandidate(allWorkers);
    if (workerMatch && workerMatch.parentId) {
      usedSessionIds.add(workerMatch.id);
      const list = matchedDispatchesByParent.get(workerMatch.parentId) || [];
      list.push(dispatch);
      matchedDispatchesByParent.set(workerMatch.parentId, list);
      continue;
    }

    const standaloneMatch = findBestCandidate(standaloneSessions);
    if (standaloneMatch) {
      usedSessionIds.add(standaloneMatch.id);
      standaloneMatchedRuns.push({ dispatch, session: standaloneMatch });
      continue;
    }

    unmatchedDispatches.push(dispatch);
  }

  const runs: InsightRun[] = [];
  const observedRunIds = new Set<string>();

  // 1. Multi-agent host groups: include the full tree when correlated with dispatches or when root/any worker has Baton attribution
  for (const [parentId, workers] of childrenByParent.entries()) {
    const rootSession = rootById.get(parentId) || null;
    const correlatedDispatches = matchedDispatchesByParent.get(parentId) || [];
    const primaryDispatch = correlatedDispatches[0] || null;

    const isBatonGroup =
      correlatedDispatches.length > 0 ||
      Boolean(rootSession?.batonAttributed) ||
      workers.some((worker) => Boolean(worker.batonAttributed));
    if (!isBatonGroup) continue;

    const sortedWorkers = [...workers].sort(
      (left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp),
    );

    const rootModes = rootSession?.detectedWorkModes || [];
    const workerTasks: InsightTask[] = sortedWorkers.map((worker, index) => {
      const matchedDispatch = correlatedDispatches[index] || primaryDispatch;
      const matchedRes = matchedDispatch
        ? dispatchResults.get(matchedDispatch.id) || []
        : [];
      const resSummary =
        matchedRes.length > 0
          ? resolveStatusFromResults(matchedRes)
          : {
              accepted: worker.status !== "failed",
              retries: 0,
              status: worker.status,
            };
      const workerModel = worker.model || matchedDispatch?.model_id || "unknown";
      const taskWorkMode =
        matchedDispatch?.work_mode ||
        worker.detectedWorkModes?.[0] ||
        rootModes[index] ||
        (rootModes.length > 0 ? rootModes[rootModes.length - 1] : null);
      return {
        id: worker.id,
        role: "worker",
        model: workerModel,
        tier: classifyModelTier(workerModel),
        effort: worker.effort || matchedDispatch?.reasoning_effort || null,
        status: resSummary.status,
        note: worker.title || matchedDispatch?.goal || worker.agentName || worker.id,
        usage: worker.usage,
        work_mode: taskWorkMode,
        timestamp: worker.endTimestamp || worker.timestamp,
      };
    });

    const tasks: InsightTask[] = [];
    if (rootSession) {
      const rootModel = rootSession.model || defaultFlagshipModel(rootSession.host);
      tasks.push({
        id: rootSession.id,
        role: "root",
        model: rootModel,
        tier: classifyModelTier(rootModel),
        effort: rootSession.effort,
        status: rootSession.status,
        note: rootSession.title,
        usage: rootSession.usage,
      });
    }
    tasks.push(...workerTasks);

    const workerUsage = sumUsage(sortedWorkers.map((item) => item.usage));
    const totalUsage = sumUsage([rootSession?.usage ?? null, workerUsage]);
    const primaryWorker = [...sortedWorkers].sort(
      (left, right) =>
        (right.usage?.total_tokens ?? 0) - (left.usage?.total_tokens ?? 0),
    )[0];
    const workerModel =
      primaryWorker?.model || primaryDispatch?.model_id || "unknown";
    const hostName = rootSession?.host || sortedWorkers[0].host;

    const allMatchedRes = correlatedDispatches.flatMap(
      (item) => dispatchResults.get(item.id) || [],
    );
    const hasObservedResults = allMatchedRes.length > 0;
    const resState = resolveStatusFromResults(allMatchedRes);
    const runId = parentId;
    if (hasObservedResults) observedRunIds.add(runId);

    const avgBriefChars = correlatedDispatches.length
      ? Math.round(
          correlatedDispatches.reduce((sum, item) => sum + item.brief_chars, 0) /
            correlatedDispatches.length,
        )
      : null;

    runs.push({
      id: runId,
      timestamp:
        rootSession?.timestamp ||
        primaryDispatch?.timestamp ||
        sortedWorkers[0].timestamp,
      host: hostName,
      cwd: rootSession?.cwd || sortedWorkers[0].cwd || primaryDispatch?.cwd || null,
      title: rootSession?.title || primaryDispatch?.goal || sortedWorkers[0].title,
      source: correlatedDispatches.length > 0 ? "baton+host" : "host-session",
      work_mode:
        primaryDispatch?.work_mode ||
        workerTasks.find((t) => Boolean(t.work_mode))?.work_mode ||
        rootModes[0] ||
        null,
      root_model: rootSession?.model || null,
      worker_model: workerModel,
      worker_tier: classifyModelTier(workerModel),
      effort: primaryWorker?.effort || primaryDispatch?.reasoning_effort || null,
      brief_chars: avgBriefChars,
      accepted: hasObservedResults
        ? resState.accepted
        : sortedWorkers.every((worker) => worker.status !== "failed"),
      retries: resState.retries,
      elapsed_ms:
        rootSession?.elapsedMs ??
        sortedWorkers.reduce<number | null>(
          (max, worker) =>
            worker.elapsedMs !== null
              ? Math.max(max ?? 0, worker.elapsedMs)
              : max,
          null,
        ),
      usage: totalUsage,
      worker_usage: workerUsage,
      saving: calculateTasksEquivalentSaving({
        tasks: workerTasks.map((task) => ({ model: task.model, usage: task.usage })),
        baselineModel: rootSession?.model,
        host: hostName,
      }),
      tasks,
    });
  }

  // 2. Standalone sessions matched directly to a dispatch
  for (const { dispatch, session } of standaloneMatchedRuns) {
    const matchedRes = dispatchResults.get(dispatch.id) || [];
    const hasObservedResults = matchedRes.length > 0;
    const resState = resolveStatusFromResults(matchedRes);
    if (hasObservedResults) observedRunIds.add(dispatch.id);

    const workerModel = session.model || dispatch.model_id;
    const workerTier = classifyModelTier(workerModel);
    const workerTask: InsightTask = {
      id: session.id,
      role: "worker",
      model: workerModel,
      tier: workerTier,
      effort: session.effort || dispatch.reasoning_effort,
      status: hasObservedResults ? resState.status : session.status,
      note: dispatch.goal || session.title,
      usage: session.usage,
    };

    runs.push({
      id: dispatch.id,
      timestamp: dispatch.timestamp,
      host: dispatch.host,
      cwd: dispatch.cwd,
      title: dispatch.goal || session.title,
      source: "baton+host",
      work_mode: dispatch.work_mode,
      root_model: null,
      worker_model: workerModel,
      worker_tier: workerTier,
      effort: workerTask.effort,
      brief_chars: dispatch.brief_chars,
      accepted: hasObservedResults ? resState.accepted : session.status !== "failed",
      retries: resState.retries,
      elapsed_ms: session.elapsedMs,
      usage: session.usage,
      worker_usage: session.usage,
      saving: calculateTasksEquivalentSaving({
        tasks: [{ model: workerModel, usage: session.usage }],
        host: dispatch.host,
      }),
      tasks: [workerTask],
    });
  }

  // 3. Dispatch-only runs (graceful degradation when host usage is unavailable or unmatched)
  for (const dispatch of unmatchedDispatches) {
    const matchedRes = dispatchResults.get(dispatch.id) || [];
    const hasObservedResults = matchedRes.length > 0;
    const resState = resolveStatusFromResults(matchedRes);
    if (hasObservedResults) observedRunIds.add(dispatch.id);

    const workerTier = classifyModelTier(dispatch.model_id);
    const workerTask: InsightTask = {
      id: dispatch.id,
      role: "worker",
      model: dispatch.model_id,
      tier: workerTier,
      effort: dispatch.reasoning_effort,
      status: hasObservedResults ? resState.status : "unknown",
      note: dispatch.goal,
      usage: null,
    };

    runs.push({
      id: dispatch.id,
      timestamp: dispatch.timestamp,
      host: dispatch.host,
      cwd: dispatch.cwd,
      title: dispatch.goal,
      source: "baton-dispatch",
      work_mode: dispatch.work_mode,
      root_model: null,
      worker_model: dispatch.model_id,
      worker_tier: workerTier,
      effort: dispatch.reasoning_effort,
      brief_chars: dispatch.brief_chars,
      accepted: resState.accepted,
      retries: resState.retries,
      elapsed_ms: null,
      usage: null,
      worker_usage: null,
      saving: { ...EMPTY_SAVING },
      tasks: [workerTask],
    });
  }

  runs.sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp));

  // Distributions and trend across all correlated worker tasks / runs
  const tierBuckets = new Map<string, { runs: number; tokens: number }>();
  const modeBuckets = new Map<string, { runs: number; tokens: number }>();
  const modelBuckets = new Map<string, { runs: number; tokens: number }>();
  const trendEntries: Array<{ day: string; tier: ModelTier; mode: string; model: string; tokens: number }> = [];
  const observedModes = new Set<string>();
  let hasOtherMode = false;

  let totalTaskCount = 0;
  let totalTaskTokens = 0;
  let offloadedCount = 0;

  for (const run of runs) {
    const workerTasks = run.tasks.filter((task) => task.role === "worker");
    const items = workerTasks.length > 0 ? workerTasks : run.tasks;
    const day = run.timestamp.slice(0, 10);

    for (const task of items) {
      const tokens = task.usage?.total_tokens ?? 0;
      const taskDay = toLocalDay(task.timestamp || run.timestamp);
      totalTaskCount += 1;
      totalTaskTokens += tokens;
      if (task.tier !== "flagship") offloadedCount += 1;

      const tierBucket = tierBuckets.get(task.tier) || { runs: 0, tokens: 0 };
      tierBucket.runs += 1;
      tierBucket.tokens += tokens;
      tierBuckets.set(task.tier, tierBucket);

      const modelKey = (task.model || "unknown").trim() || "unknown";
      const modelBucket = modelBuckets.get(modelKey) || { runs: 0, tokens: 0 };
      modelBucket.runs += 1;
      modelBucket.tokens += tokens;
      modelBuckets.set(modelKey, modelBucket);

      const taskMode = task.work_mode || run.work_mode || null;
      const entryMode = taskMode ? String(taskMode) : "other";
      if (taskMode) {
        observedModes.add(String(taskMode));
      } else {
        hasOtherMode = true;
      }
      trendEntries.push({ day: taskDay, tier: task.tier, mode: entryMode, model: modelKey, tokens });
    }

    const modeKey = run.work_mode || "unspecified";
    const modeBucket = modeBuckets.get(modeKey) || { runs: 0, tokens: 0 };
    modeBucket.runs += 1;
    modeBucket.tokens += run.worker_usage?.total_tokens ?? 0;
    modeBuckets.set(modeKey, modeBucket);
  }

  const dispatchOffloaded = dispatches.filter(
    (item) => classifyModelTier(item.model_id) !== "flagship",
  ).length;
  const offload_pct =
    dispatches.length > 0
      ? round1((dispatchOffloaded / dispatches.length) * 100)
      : totalTaskCount > 0
        ? round1((offloadedCount / totalTaskCount) * 100)
        : 0;

  const avg_brief_chars =
    dispatches.length > 0
      ? Math.round(
          dispatches.reduce((sum, item) => sum + item.brief_chars, 0) / dispatches.length,
        )
      : null;

  const batonHostsWithUsage = new Set<string>();
  for (const run of runs) {
    if (run.usage || run.worker_usage) {
      batonHostsWithUsage.add(run.host);
    }
  }
  const effectiveUsageAvailable = batonHostsWithUsage.size > 0;
  const effectiveHostsWithUsage = [...batonHostsWithUsage].sort();

  let total_tokens: number | null = null;
  let worker_tokens: number | null = null;
  let cached_tokens: number | null = null;
  let cache_hit_pct: number | null = null;

  if (effectiveUsageAvailable) {
    const runUsageSum = sumUsage(runs.map((run) => run.usage));
    const workerUsageSum = sumUsage(runs.map((run) => run.worker_usage));

    total_tokens = runUsageSum?.total_tokens ?? workerUsageSum?.total_tokens ?? 0;
    worker_tokens = workerUsageSum?.total_tokens ?? 0;

    const cacheSource =
      workerUsageSum && workerUsageSum.input_tokens > 0 ? workerUsageSum : runUsageSum;
    if (cacheSource && cacheSource.input_tokens > 0) {
      cached_tokens = cacheSource.cached_input_tokens;
      cache_hit_pct = round1(
        (cacheSource.cached_input_tokens / cacheSource.input_tokens) * 100,
      );
    } else {
      cached_tokens = 0;
      cache_hit_pct = null;
    }
  }

  const accepted_rate_pct =
    results.length > 0
      ? round1(
          (results.filter((item) => item.status === "completed").length / results.length) *
            100,
        )
      : null;

  let actualUsdSum = 0;
  let baselineUsdSum = 0;
  let hasSavings = false;
  for (const run of runs) {
    if (run.saving.actual_usd !== null && run.saving.baseline_usd !== null) {
      hasSavings = true;
      actualUsdSum += run.saving.actual_usd;
      baselineUsdSum += run.saving.baseline_usd;
    }
  }
  const est_saved_usd = hasSavings ? roundUsd(baselineUsdSum - actualUsdSum) : null;
  const est_saved_pct =
    hasSavings && baselineUsdSum > 0
      ? round1(((baselineUsdSum - actualUsdSum) / baselineUsdSum) * 100)
      : hasSavings
        ? 0
        : null;

  const totalRunTokensForMode = runs.reduce(
    (sum, run) => sum + (run.worker_usage?.total_tokens ?? 0),
    0,
  );

  const trendModes: string[] = [...WORK_MODES];
  for (const observed of observedModes) {
    if (!trendModes.includes(observed)) trendModes.push(observed);
  }
  if (hasOtherMode && !trendModes.includes("other")) {
    trendModes.push("other");
  }

  return {
    generated_at: now.toISOString(),
    range,
    host,
    usage_available: effectiveUsageAvailable,
    hosts_with_usage: effectiveHostsWithUsage,
    kpis: {
      total_dispatches: dispatches.length,
      offload_pct,
      avg_brief_chars,
      total_tokens,
      worker_tokens,
      cached_tokens,
      cache_hit_pct,
      accepted_rate_pct,
      est_saved_pct,
      est_saved_usd,
    },
    tuning_hint: computeTuningHint(runs, observedRunIds),
    distribution: {
      by_tier: toDistItems(tierBuckets, totalTaskCount, totalTaskTokens),
      by_mode: toDistItems(modeBuckets, runs.length, totalRunTokensForMode),
      by_model: toDistItems(modelBuckets, totalTaskCount, totalTaskTokens),
    },
    trend_modes: trendModes,
    trend: buildTrend(trendEntries, range, now, trendModes),
    runs: runs.slice(0, maxRuns),
  };
}

export type * from "./insights-types.js";
