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
