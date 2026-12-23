import fs from "node:fs";
import path from "node:path";
import { mrDbPath } from "../../paths.js";
import type { MrStoreTarget, SqliteBackend, SqliteStatement } from "./types.js";

interface BunSqliteDb {
  exec(sql: string): void;
  query(sql: string): SqliteStatement;
  close(): void;
}

interface NodeSqliteDb {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

/** Resolve the SQLite database file path for the given MR store target. */
export function resolveMrStoreDbPath(target?: MrStoreTarget): string {
  if (typeof target === "string") {
    return mrDbPath(target);
  }
  if (target?.dbPath) {
    return target.dbPath;
  }
  if (target?.homeDir) {
    return mrDbPath(target.homeDir);
  }
  return mrDbPath({ env: target?.env });
}

/** Open or create a read-write SQLite backend using Bun or Node built-in SQLite. */
export async function openReadWriteSqlite(dbFile: string): Promise<SqliteBackend> {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true, mode: 0o700 });

  const isBun = typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
  const candidates = isBun ? ["bun:sqlite", "node:sqlite"] : ["node:sqlite", "bun:sqlite"];
  let lastError: unknown;

  for (const modName of candidates) {
    try {
      const mod = (await import(modName)) as Record<string, unknown>;
      if (modName === "bun:sqlite" && typeof mod.Database === "function") {
        const DatabaseCtor = mod.Database as new (
          file: string,
          opts?: { create?: boolean },
        ) => BunSqliteDb;
        const bunDb = new DatabaseCtor(dbFile, { create: true });
        return {
          exec(sql: string): void {
            bunDb.exec(sql);
          },
          prepare(sql: string): SqliteStatement {
            return bunDb.query(sql);
          },
          close(): void {
            bunDb.close();
          },
        };
      }
      if (modName === "node:sqlite" && typeof mod.DatabaseSync === "function") {
        const DatabaseSyncCtor = mod.DatabaseSync as new (file: string) => NodeSqliteDb;
        const nodeDb = new DatabaseSyncCtor(dbFile);
        return {
          exec(sql: string): void {
            nodeDb.exec(sql);
          },
          prepare(sql: string): SqliteStatement {
            return nodeDb.prepare(sql);
          },
          close(): void {
            nodeDb.close();
          },
        };
      }
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    `No supported SQLite runtime (bun:sqlite or node:sqlite) available: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`,
  );
}

/** Execute a synchronous callback inside an explicit SQLite transaction. */
export function runInTransaction<T>(db: SqliteBackend, fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function isBusy(error: unknown): boolean {
  const sqliteError = error as { code?: string; errcode?: number };
  return sqliteError.code === "SQLITE_BUSY" ||
    sqliteError.code === "SQLITE_LOCKED" ||
    sqliteError.errcode === 5 ||
    sqliteError.errcode === 6 ||
    /database (?:is locked|table is locked)/i.test(String(error));
}

/**
 * Use a dedicated SQLite file per lock. Its write transaction acts as an
 * exclusive OS-backed lock and is automatically reclaimed on process death.
 * No transaction touches the MR database or blocks operations in other slots.
 */
export async function trySqliteLock(file: string, exclusive = false): Promise<SqliteBackend | undefined> {
  const db = await openReadWriteSqlite(file);
  try {
    // Allow a brief read-only activity probe to finish before taking the exclusive lock.
    db.exec(exclusive ? "PRAGMA busy_timeout = 50" : "PRAGMA busy_timeout = 0");
    db.exec(exclusive ? "BEGIN EXCLUSIVE" : "BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    db.close();
    if (isBusy(error)) return undefined;
    throw error;
  }
}

export function releaseSqliteLock(db: SqliteBackend): void {
  try {
    db.exec("ROLLBACK");
  } finally {
    db.close();
  }
}

/** Only an exclusive transaction blocks reads on our dedicated non-WAL lock files. */
export async function isSqliteExclusivelyLocked(file: string): Promise<boolean> {
  const db = await openReadWriteSqlite(file);
  try {
    db.exec("PRAGMA busy_timeout = 0");
    db.exec("SELECT count(*) FROM sqlite_master");
    return false;
  } catch (error) {
    if (isBusy(error)) return true;
    throw error;
  } finally {
    db.close();
  }
}
