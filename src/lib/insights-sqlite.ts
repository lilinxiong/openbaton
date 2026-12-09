import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isRecord, type UnknownRecord } from "../types.js";

/** Milliseconds in one calendar day. */
export const DAY_MS = 86_400_000;

/** Return trimmed string if non-empty, otherwise null. */
export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed || null;
}

/** Parse non-empty JSON object lines from JSONL text, skipping malformed or non-object lines. */
export function parseJsonlLines(raw: string): UnknownRecord[] {
  const out: UnknownRecord[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed)) out.push(parsed);
    } catch {
      // Ignore malformed lines.
    }
  }
  return out;
}

/** Minimal readonly SQLite query handle abstracted over bun:sqlite and node:sqlite. */
export interface ReadonlySqlite {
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
export async function openReadonlySqlite(dbPath: string): Promise<ReadonlySqlite | null> {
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
      let db: { close(): void } | null = null;
      let runAll: ((sql: string, ...params: unknown[]) => unknown[]) | null = null;

      if (modName === "bun:sqlite" && typeof mod.Database === "function") {
        const DatabaseCtor = mod.Database as new (
          file: string,
          opts?: { readonly?: boolean },
        ) => BunSqliteDb;
        const bunDb = new DatabaseCtor(dbPath, { readonly: true });
        db = bunDb;
        runAll = (sql, ...params) => bunDb.query(sql).all(...params);
      } else if (modName === "node:sqlite" && typeof mod.DatabaseSync === "function") {
        const DatabaseSyncCtor = mod.DatabaseSync as new (
          file: string,
          opts?: { readOnly?: boolean },
        ) => NodeSqliteDb;
        const nodeDb = new DatabaseSyncCtor(dbPath, { readOnly: true });
        db = nodeDb;
        runAll = (sql, ...params) => nodeDb.prepare(sql).all(...params);
      }

      if (db && runAll) {
        const handle = db;
        const query = runAll;
        return {
          all<T>(sql: string, ...params: unknown[]): T[] {
            return query(sql, ...params) as T[];
          },
          close(): void {
            try {
              handle.close();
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

/** Coerce an unknown numeric value to a non-negative integer. */
export function toNonNegInt(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.floor(num);
}

/** Parse an ISO timestamp string into canonical ISO-8601 form, or null if invalid. */
export function normalizeIsoTimestamp(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) return null;
  return new Date(parsed).toISOString();
}

/** Extract the first workspace filesystem path from a JSON-encoded workspace_uris field. */
export function parseWorkspaceCwd(workspaceUrisRaw: unknown): string | null {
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

/** Strip markup tags, collapse whitespace, and truncate text for display snippets. */
export function cleanSnippet(raw: unknown, maxLen = 120): string {
  if (typeof raw !== "string") return "";
  const compact = raw
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!compact) return "";
  return compact.length > maxLen ? `${compact.slice(0, maxLen - 1)}…` : compact;
}

/** Metadata row extracted from Antigravity's conversation SQLite databases. */
export interface AgySummaryMeta {
  title: string | null;
  cwd: string | null;
  parentId: string | null;
  agentName: string | null;
  lastModifiedTime: string | null;
  model: string | null;
}

/** Read conversation summary and parent links from Antigravity's conversation_summaries.db. */
export async function readAgySummaryMetadata(
  agyDir: string,
): Promise<Map<string, AgySummaryMeta>> {
  const map = new Map<string, AgySummaryMeta>();
  const db = await openReadonlySqlite(path.join(agyDir, "conversation_summaries.db"));
  if (!db) return map;

  try {
    try {
      const rows = db.all<Record<string, unknown>>(
        "SELECT conversation_id, title, last_modified_time, workspace_uris, agent_name, parent_conversation_id FROM conversation_summaries",
      );
      for (const row of rows) {
        const id = nonEmptyString(row.conversation_id);
        if (!id) continue;
        map.set(id, {
          title: nonEmptyString(row.title),
          cwd: parseWorkspaceCwd(row.workspace_uris),
          parentId: nonEmptyString(row.parent_conversation_id),
          agentName: nonEmptyString(row.agent_name),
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
        const id = nonEmptyString(row.conversation_id);
        const parentId = nonEmptyString(row.parent_id);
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

/** Fall back to per-conversation SQLite DB metadata when absent from conversation_summaries.db. */
export async function readAgyConversationDbFallback(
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
          const title = nonEmptyString(row.title);
          const cwd = nonEmptyString(row.cwd);
          const parentId = nonEmptyString(row.parent_id) ?? nonEmptyString(row.parent_conversation_id);
          const model = nonEmptyString(row.model);
          if (title) meta.title = title;
          if (cwd) meta.cwd = cwd;
          if (parentId) meta.parentId = parentId;
          if (model) meta.model = model;
        }
      } catch {
        // Ignore unknown metadata schema.
      }
    }

    if (!meta.parentId && tables.has("parent_references")) {
      try {
        const rows = db.all<Record<string, unknown>>("SELECT * FROM parent_references LIMIT 1");
        const parentId = rows[0] ? nonEmptyString(rows[0].parent_id) : null;
        if (parentId) meta.parentId = parentId;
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
