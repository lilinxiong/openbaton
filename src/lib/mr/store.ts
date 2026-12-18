import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { mrDbPath } from "../paths.js";
import type {
  EngineReviewResult,
  FileTriageEntry,
  MrCommentSide,
  MrFileDiff,
  MrPlatform,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrReviewProgress,
  MrReviewProgressStatus,
  MrTriageCategory,
  MrTriageLayer,
  MrTriagePriority,
  ReviewRisk,
  SynthesizedReviewResult,
} from "./types.js";

export interface MrStoreOptions {
  dbPath?: string;
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export type MrStoreTarget = string | MrStoreOptions;

export interface MrHistoryEntry {
  canonicalUrl: string;
  platform: MrPlatform;
  host: string;
  projectPath: string;
  iid: string;
  title: string;
  baseSha: string;
  headSha: string;
  lastOpenedAt: number;
}

export interface MrHistoryUpsertInput {
  canonicalUrl: string;
  platform: MrPlatform;
  host: string;
  projectPath: string;
  iid: number | string;
  title: string;
  baseSha: string;
  headSha: string;
  lastOpenedAt?: number;
}

export interface MrReadFileEntry {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  readAt: number;
}

export interface MrFileIndexEntry extends MrFileDiff {
  fingerprint?: string;
}

export interface MrFileIndexRecord {
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
  files: MrFileIndexEntry[];
  updatedAt: number;
}

export interface SaveMrFileIndexInput {
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
  files: MrFileIndexEntry[];
  updatedAt?: number;
}

export interface StoredEngineReview {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  isLfs: boolean;
  engineId: string;
  model: string;
  promptHash?: string;
  result: EngineReviewResult;
  updatedAt: number;
}

export interface SaveEngineReviewInput {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  isLfs?: boolean;
  promptHash?: string;
  result: EngineReviewResult;
}

export interface StoredSynthesis {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  isLfs: boolean;
  synthesizerId: string;
  inputsHash: string;
  result: SynthesizedReviewResult;
  updatedAt: number;
}

export interface SaveSynthesisInput {
  canonicalUrl: string;
  path: string;
  fingerprint: string;
  isLfs?: boolean;
  result: SynthesizedReviewResult;
}

export interface UpsertMrCommentInput {
  id?: string;
  canonicalUrl: string;
  path: string;
  hunkIndex?: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  codeSnippet?: string;
  body: string;
  sourceEngine?: string;
  sourceEngineId?: string;
  sourceModel?: string;
  risk?: ReviewRisk;
  headSha?: string;
  fileFingerprint?: string;
  createdAt?: number;
  updatedAt?: number;
}

export interface MrStateSnapshot {
  history: MrHistoryEntry | null;
  fileIndex: MrFileIndexRecord | null;
  readFiles: MrReadFileEntry[];
  engineReviews: StoredEngineReview[];
  syntheses: StoredSynthesis[];
  comments: MrReviewComment[];
  fileTriages: FileTriageEntry[];
}

interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

interface SqliteBackend {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}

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

async function openReadWriteSqlite(dbFile: string): Promise<SqliteBackend> {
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

const MR_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS mr_history (
  canonical_url TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  host TEXT NOT NULL,
  project_path TEXT NOT NULL,
  iid TEXT NOT NULL,
  title TEXT NOT NULL,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  last_opened_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mr_history_last_opened
  ON mr_history (last_opened_at DESC);

CREATE TABLE IF NOT EXISTS mr_read_files (
  canonical_url TEXT NOT NULL,
  path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  read_at INTEGER NOT NULL,
  PRIMARY KEY (canonical_url, path)
);

CREATE TABLE IF NOT EXISTS mr_file_index (
  canonical_url TEXT PRIMARY KEY,
  base_sha TEXT NOT NULL,
  head_sha TEXT NOT NULL,
  files_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mr_engine_reviews (
  canonical_url TEXT NOT NULL,
  path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  is_lfs INTEGER NOT NULL DEFAULT 0,
  engine_id TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_hash TEXT,
  result_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (canonical_url, path, fingerprint, is_lfs, engine_id)
);

CREATE INDEX IF NOT EXISTS idx_mr_engine_reviews_url
  ON mr_engine_reviews (canonical_url);

CREATE TABLE IF NOT EXISTS mr_syntheses (
  canonical_url TEXT NOT NULL,
  path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  is_lfs INTEGER NOT NULL DEFAULT 0,
  synthesizer_id TEXT NOT NULL,
  inputs_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (canonical_url, path, fingerprint, is_lfs)
);

CREATE INDEX IF NOT EXISTS idx_mr_syntheses_url
  ON mr_syntheses (canonical_url);

CREATE TABLE IF NOT EXISTS mr_comments (
  id TEXT PRIMARY KEY,
  canonical_url TEXT NOT NULL,
  path TEXT NOT NULL,
  hunk_index INTEGER,
  side TEXT,
  old_line INTEGER,
  new_line INTEGER,
  code_snippet TEXT,
  body TEXT NOT NULL,
  source_engine TEXT,
  source_engine_id TEXT,
  source_model TEXT,
  risk TEXT,
  head_sha TEXT,
  file_fingerprint TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mr_comments_url_path
  ON mr_comments (canonical_url, path);

CREATE TABLE IF NOT EXISTS mr_file_triage (
  canonical_url TEXT NOT NULL,
  path TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  layer TEXT NOT NULL,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  skip_deep_cr INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  summary TEXT,
  provider_id TEXT,
  model TEXT,
  prompt_version TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (canonical_url, path, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_mr_file_triage_url
  ON mr_file_triage (canonical_url);

CREATE TABLE IF NOT EXISTS mr_review_progress (
  mr_key TEXT PRIMARY KEY,
  head_sha TEXT NOT NULL,
  status TEXT NOT NULL,
  total_files INTEGER NOT NULL,
  reviewed_paths_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mr_review_config_snapshots (
  canonical_url TEXT PRIMARY KEY,
  snapshot_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`;

function mapReviewProgressRow(row: Record<string, unknown>): MrReviewProgress {
  const rawStatus = String(row.status);
  const status: MrReviewProgressStatus =
    rawStatus === "in_progress" ||
    rawStatus === "cancelled" ||
    rawStatus === "error" ||
    rawStatus === "completed"
      ? rawStatus
      : "error";
  let reviewedPaths: string[] = [];
  try {
    const parsed = JSON.parse(String(row.reviewed_paths_json ?? "[]")) as unknown;
    if (Array.isArray(parsed)) {
      reviewedPaths = [...new Set(parsed.filter((p): p is string => typeof p === "string"))];
    }
  } catch {
    reviewedPaths = [];
  }
  const totalFiles = Math.max(0, Number(row.total_files) || 0);
  const remainingCount =
    status === "completed" ? 0 : Math.max(0, totalFiles - reviewedPaths.length);
  return {
    status,
    headSha: String(row.head_sha),
    totalFiles,
    reviewedPaths,
    remainingCount,
    updatedAt: String(row.updated_at),
  };
}

function mapFileTriageRow(row: Record<string, unknown>): FileTriageEntry {
  const layer: MrTriageLayer = row.layer === "l0" ? "l0" : "l1";
  const rawCategory = String(row.category);
  const category: MrTriageCategory =
    rawCategory === "doc_only" ||
    rawCategory === "rename_or_move" ||
    rawCategory === "generated_or_noise" ||
    rawCategory === "custom_exclusion"
      ? rawCategory
      : "real_code";
  const rawPriority = String(row.priority);
  const priority: MrTriagePriority =
    rawPriority === "high" ||
    rawPriority === "medium" ||
    rawPriority === "low" ||
    rawPriority === "skip"
      ? rawPriority
      : "medium";
  return {
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    fingerprint: String(row.fingerprint),
    layer,
    category,
    priority,
    skipDeepCr: Number(row.skip_deep_cr) !== 0,
    reason: String(row.reason),
    ...(row.summary !== null && row.summary !== undefined && String(row.summary)
      ? { summary: String(row.summary) }
      : {}),
    ...(row.provider_id !== null && row.provider_id !== undefined && String(row.provider_id)
      ? { providerId: String(row.provider_id) }
      : {}),
    ...(row.model !== null && row.model !== undefined && String(row.model)
      ? { model: String(row.model) }
      : {}),
    ...(row.prompt_version !== null && row.prompt_version !== undefined && String(row.prompt_version)
      ? { promptVersion: String(row.prompt_version) }
      : {}),
    updatedAt: Number(row.updated_at),
  };
}

function mapHistoryRow(row: Record<string, unknown>): MrHistoryEntry {
  return {
    canonicalUrl: String(row.canonical_url),
    platform: row.platform === "github" ? "github" : "gitlab",
    host: String(row.host),
    projectPath: String(row.project_path),
    iid: String(row.iid),
    title: String(row.title),
    baseSha: String(row.base_sha),
    headSha: String(row.head_sha),
    lastOpenedAt: Number(row.last_opened_at),
  };
}

function mapReadFileRow(row: Record<string, unknown>): MrReadFileEntry {
  return {
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    fingerprint: String(row.fingerprint),
    readAt: Number(row.read_at),
  };
}

function mapEngineReviewRow(row: Record<string, unknown>): StoredEngineReview {
  return {
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    fingerprint: String(row.fingerprint),
    isLfs: Number(row.is_lfs) !== 0,
    engineId: String(row.engine_id),
    model: String(row.model),
    ...(row.prompt_hash !== null && row.prompt_hash !== undefined && String(row.prompt_hash)
      ? { promptHash: String(row.prompt_hash) }
      : {}),
    result: JSON.parse(String(row.result_json)) as EngineReviewResult,
    updatedAt: Number(row.updated_at),
  };
}

function mapSynthesisRow(row: Record<string, unknown>): StoredSynthesis {
  return {
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    fingerprint: String(row.fingerprint),
    isLfs: Number(row.is_lfs) !== 0,
    synthesizerId: String(row.synthesizer_id),
    inputsHash: String(row.inputs_hash),
    result: JSON.parse(String(row.result_json)) as SynthesizedReviewResult,
    updatedAt: Number(row.updated_at),
  };
}

function mapCommentRow(row: Record<string, unknown>): MrReviewComment {
  const sideRaw = row.side;
  const side: MrCommentSide | undefined =
    sideRaw === "old" || sideRaw === "new" || sideRaw === "file" ? sideRaw : undefined;
  const riskRaw = row.risk;
  const risk: ReviewRisk | undefined =
    riskRaw === "none" ||
    riskRaw === "unknown" ||
    riskRaw === "low" ||
    riskRaw === "medium" ||
    riskRaw === "high"
      ? riskRaw
      : undefined;
  return {
    id: String(row.id),
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    ...(row.hunk_index !== null && row.hunk_index !== undefined
      ? { hunkIndex: Number(row.hunk_index) }
      : {}),
    ...(side ? { side } : {}),
    ...(row.old_line !== null && row.old_line !== undefined
      ? { oldLine: Number(row.old_line) }
      : {}),
    ...(row.new_line !== null && row.new_line !== undefined
      ? { newLine: Number(row.new_line) }
      : {}),
    ...(row.code_snippet !== null && row.code_snippet !== undefined
      ? { codeSnippet: String(row.code_snippet) }
      : {}),
    body: String(row.body),
    ...(row.source_engine !== null && row.source_engine !== undefined
      ? { sourceEngine: String(row.source_engine) }
      : {}),
    ...(row.source_engine_id !== null && row.source_engine_id !== undefined && String(row.source_engine_id)
      ? { sourceEngineId: String(row.source_engine_id) }
      : {}),
    ...(row.source_model !== null && row.source_model !== undefined
      ? { sourceModel: String(row.source_model) }
      : {}),
    ...(risk ? { risk } : {}),
    ...(row.head_sha !== null && row.head_sha !== undefined
      ? { headSha: String(row.head_sha) }
      : {}),
    ...(row.file_fingerprint !== null && row.file_fingerprint !== undefined
      ? { fileFingerprint: String(row.file_fingerprint) }
      : {}),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class MrStore {
  readonly dbPath: string;
  private readonly db: SqliteBackend;
  private closed = false;

  constructor(dbPath: string, db: SqliteBackend) {
    this.dbPath = dbPath;
    this.db = db;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  upsertHistory(input: MrHistoryUpsertInput): MrHistoryEntry {
    const lastOpenedAt = input.lastOpenedAt ?? Date.now();
    const iid = String(input.iid);
    this.db
      .prepare(
        `INSERT INTO mr_history (
          canonical_url, platform, host, project_path, iid, title, base_sha, head_sha, last_opened_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(canonical_url) DO UPDATE SET
          platform = excluded.platform,
          host = excluded.host,
          project_path = excluded.project_path,
          iid = excluded.iid,
          title = excluded.title,
          base_sha = excluded.base_sha,
          head_sha = excluded.head_sha,
          last_opened_at = excluded.last_opened_at`,
      )
      .run(
        input.canonicalUrl,
        input.platform,
        input.host,
        input.projectPath,
        iid,
        input.title,
        input.baseSha,
        input.headSha,
        lastOpenedAt,
      );
    return {
      canonicalUrl: input.canonicalUrl,
      platform: input.platform,
      host: input.host,
      projectPath: input.projectPath,
      iid,
      title: input.title,
      baseSha: input.baseSha,
      headSha: input.headSha,
      lastOpenedAt,
    };
  }

  getHistory(canonicalUrl: string): MrHistoryEntry | null {
    const row = this.db
      .prepare(
        `SELECT canonical_url, platform, host, project_path, iid, title, base_sha, head_sha, last_opened_at
         FROM mr_history WHERE canonical_url = ?`,
      )
      .get(canonicalUrl) as Record<string, unknown> | undefined;
    return row ? mapHistoryRow(row) : null;
  }

  listHistory(limit = 50): MrHistoryEntry[] {
    const safeLimit = Math.max(1, Math.floor(limit));
    const rows = this.db
      .prepare(
        `SELECT canonical_url, platform, host, project_path, iid, title, base_sha, head_sha, last_opened_at
         FROM mr_history ORDER BY last_opened_at DESC LIMIT ?`,
      )
      .all(safeLimit) as Record<string, unknown>[];
    return rows.map(mapHistoryRow);
  }

  deleteHistory(canonicalUrl: string): void {
    this.db.prepare("DELETE FROM mr_history WHERE canonical_url = ?").run(canonicalUrl);
  }

  markFileRead(
    canonicalUrl: string,
    filePath: string,
    fingerprint: string,
    readAt = Date.now(),
  ): MrReadFileEntry {
    this.db
      .prepare(
        `INSERT INTO mr_read_files (canonical_url, path, fingerprint, read_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(canonical_url, path) DO UPDATE SET
           fingerprint = excluded.fingerprint,
           read_at = excluded.read_at`,
      )
      .run(canonicalUrl, filePath, fingerprint, readAt);
    return {
      canonicalUrl,
      path: filePath,
      fingerprint,
      readAt,
    };
  }

  unmarkFileRead(canonicalUrl: string, filePath: string): void {
    this.db
      .prepare("DELETE FROM mr_read_files WHERE canonical_url = ? AND path = ?")
      .run(canonicalUrl, filePath);
  }

  setFileRead(
    canonicalUrl: string,
    filePath: string,
    fingerprint: string,
    read: boolean,
    readAt = Date.now(),
  ): void {
    if (read) {
      this.markFileRead(canonicalUrl, filePath, fingerprint, readAt);
    } else {
      this.unmarkFileRead(canonicalUrl, filePath);
    }
  }

  getReadFiles(canonicalUrl: string): MrReadFileEntry[] {
    const rows = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, read_at
         FROM mr_read_files WHERE canonical_url = ? ORDER BY path ASC`,
      )
      .all(canonicalUrl) as Record<string, unknown>[];
    return rows.map(mapReadFileRow);
  }

  isFileRead(
    canonicalUrl: string,
    filePath: string,
    expectedFingerprint?: string,
  ): boolean {
    const row = this.db
      .prepare(
        "SELECT fingerprint FROM mr_read_files WHERE canonical_url = ? AND path = ?",
      )
      .get(canonicalUrl, filePath) as { fingerprint?: unknown } | undefined;
    if (!row) return false;
    if (expectedFingerprint !== undefined) {
      return String(row.fingerprint) === expectedFingerprint;
    }
    return true;
  }

  /**
   * Retain read flags across an MR refresh when a file's diff fingerprint is unchanged,
   * dropping entries whose path disappeared or whose fingerprint changed.
   */
  retainReadFilesByFingerprint(
    canonicalUrl: string,
    currentFiles: ReadonlyArray<{ path: string; fingerprint: string }>,
  ): MrReadFileEntry[] {
    const currentByPath = new Map<string, string>();
    for (const file of currentFiles) {
      currentByPath.set(file.path, file.fingerprint);
    }

    const existing = this.getReadFiles(canonicalUrl);
    const retained: MrReadFileEntry[] = [];
    const deleteStmt = this.db.prepare(
      "DELETE FROM mr_read_files WHERE canonical_url = ? AND path = ?",
    );

    this.db.exec("BEGIN");
    try {
      for (const entry of existing) {
        const currentFp = currentByPath.get(entry.path);
        if (currentFp !== undefined && currentFp === entry.fingerprint) {
          retained.push(entry);
        } else {
          deleteStmt.run(canonicalUrl, entry.path);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return retained;
  }

  saveFileIndex(input: SaveMrFileIndexInput): MrFileIndexRecord {
    const updatedAt = input.updatedAt ?? Date.now();
    const filesJson = JSON.stringify(input.files);
    this.db
      .prepare(
        `INSERT INTO mr_file_index (canonical_url, base_sha, head_sha, files_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(canonical_url) DO UPDATE SET
           base_sha = excluded.base_sha,
           head_sha = excluded.head_sha,
           files_json = excluded.files_json,
           updated_at = excluded.updated_at`,
      )
      .run(input.canonicalUrl, input.baseSha, input.headSha, filesJson, updatedAt);
    return {
      canonicalUrl: input.canonicalUrl,
      baseSha: input.baseSha,
      headSha: input.headSha,
      files: input.files,
      updatedAt,
    };
  }

  getFileIndex(canonicalUrl: string): MrFileIndexRecord | null {
    const row = this.db
      .prepare(
        `SELECT canonical_url, base_sha, head_sha, files_json, updated_at
         FROM mr_file_index WHERE canonical_url = ?`,
      )
      .get(canonicalUrl) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      canonicalUrl: String(row.canonical_url),
      baseSha: String(row.base_sha),
      headSha: String(row.head_sha),
      files: JSON.parse(String(row.files_json)) as MrFileIndexEntry[],
      updatedAt: Number(row.updated_at),
    };
  }

  saveEngineReview(input: SaveEngineReviewInput): StoredEngineReview {
    const isLfs = input.isLfs === true;
    const updatedAt = input.result.updatedAt ?? Date.now();
    const promptHash = input.promptHash?.trim() || undefined;
    const payload: EngineReviewResult = {
      ...input.result,
      updatedAt,
    };
    this.db
      .prepare(
        `INSERT INTO mr_engine_reviews (
          canonical_url, path, fingerprint, is_lfs, engine_id, model, prompt_hash, result_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(canonical_url, path, fingerprint, is_lfs, engine_id) DO UPDATE SET
          model = excluded.model,
          prompt_hash = excluded.prompt_hash,
          result_json = excluded.result_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.canonicalUrl,
        input.path,
        input.fingerprint,
        isLfs ? 1 : 0,
        payload.engineId,
        payload.model,
        promptHash ?? null,
        JSON.stringify(payload),
        updatedAt,
      );
    return {
      canonicalUrl: input.canonicalUrl,
      path: input.path,
      fingerprint: input.fingerprint,
      isLfs,
      engineId: payload.engineId,
      model: payload.model,
      ...(promptHash ? { promptHash } : {}),
      result: payload,
      updatedAt,
    };
  }

  getEngineReview(query: {
    canonicalUrl: string;
    path: string;
    fingerprint: string;
    isLfs?: boolean;
    engineId: string;
    expectedModel?: string;
    promptHash?: string;
    allowUnsetPromptHash?: boolean;
  }): EngineReviewResult | null {
    const row = this.db
      .prepare(
        `SELECT model, prompt_hash, result_json FROM mr_engine_reviews
         WHERE canonical_url = ? AND path = ? AND fingerprint = ? AND is_lfs = ? AND engine_id = ?`,
      )
      .get(
        query.canonicalUrl,
        query.path,
        query.fingerprint,
        query.isLfs === true ? 1 : 0,
        query.engineId,
      ) as { model?: unknown; prompt_hash?: unknown; result_json?: unknown } | undefined;
    if (!row) return null;
    if (
      query.expectedModel !== undefined &&
      query.expectedModel !== "" &&
      String(row.model ?? "") !== query.expectedModel
    ) {
      return null;
    }
    if (query.promptHash !== undefined) {
      const rowHash =
        row.prompt_hash !== null && row.prompt_hash !== undefined
          ? String(row.prompt_hash)
          : "";
      if (rowHash) {
        if (rowHash !== query.promptHash) {
          return null;
        }
      } else if (!query.allowUnsetPromptHash) {
        return null;
      }
    }
    return JSON.parse(String(row.result_json)) as EngineReviewResult;
  }

  listEngineReviews(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): StoredEngineReview[] {
    const clauses = ["canonical_url = ?"];
    const params: unknown[] = [query.canonicalUrl];
    if (query.path !== undefined) {
      clauses.push("path = ?");
      params.push(query.path);
    }
    if (query.fingerprint !== undefined) {
      clauses.push("fingerprint = ?");
      params.push(query.fingerprint);
    }
    if (query.isLfs !== undefined) {
      clauses.push("is_lfs = ?");
      params.push(query.isLfs ? 1 : 0);
    }
    const rows = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, is_lfs, engine_id, model, prompt_hash, result_json, updated_at
         FROM mr_engine_reviews
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC, engine_id ASC`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapEngineReviewRow);
  }

  deleteEngineReviews(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
    engineId?: string;
  }): void {
    const clauses = ["canonical_url = ?"];
    const params: unknown[] = [query.canonicalUrl];
    if (query.path !== undefined) {
      clauses.push("path = ?");
      params.push(query.path);
    }
    if (query.fingerprint !== undefined) {
      clauses.push("fingerprint = ?");
      params.push(query.fingerprint);
    }
    if (query.isLfs !== undefined) {
      clauses.push("is_lfs = ?");
      params.push(query.isLfs ? 1 : 0);
    }
    if (query.engineId !== undefined) {
      clauses.push("engine_id = ?");
      params.push(query.engineId);
    }
    this.db
      .prepare(`DELETE FROM mr_engine_reviews WHERE ${clauses.join(" AND ")}`)
      .run(...params);
  }

  saveSynthesis(input: SaveSynthesisInput): StoredSynthesis {
    const isLfs = input.isLfs === true;
    const updatedAt = input.result.updatedAt ?? Date.now();
    const payload: SynthesizedReviewResult = {
      ...input.result,
      updatedAt,
    };
    this.db
      .prepare(
        `INSERT INTO mr_syntheses (
          canonical_url, path, fingerprint, is_lfs, synthesizer_id, inputs_hash, result_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(canonical_url, path, fingerprint, is_lfs) DO UPDATE SET
          synthesizer_id = excluded.synthesizer_id,
          inputs_hash = excluded.inputs_hash,
          result_json = excluded.result_json,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.canonicalUrl,
        input.path,
        input.fingerprint,
        isLfs ? 1 : 0,
        payload.synthesizerEngineId,
        payload.inputsHash,
        JSON.stringify(payload),
        updatedAt,
      );
    return {
      canonicalUrl: input.canonicalUrl,
      path: input.path,
      fingerprint: input.fingerprint,
      isLfs,
      synthesizerId: payload.synthesizerEngineId,
      inputsHash: payload.inputsHash,
      result: payload,
      updatedAt,
    };
  }

  getSynthesis(query: {
    canonicalUrl: string;
    path: string;
    fingerprint: string;
    isLfs?: boolean;
    inputsHash?: string;
  }): SynthesizedReviewResult | null {
    const row = this.db
      .prepare(
        `SELECT inputs_hash, result_json FROM mr_syntheses
         WHERE canonical_url = ? AND path = ? AND fingerprint = ? AND is_lfs = ?`,
      )
      .get(
        query.canonicalUrl,
        query.path,
        query.fingerprint,
        query.isLfs === true ? 1 : 0,
      ) as { inputs_hash?: unknown; result_json?: unknown } | undefined;
    if (!row) return null;
    if (query.inputsHash !== undefined && String(row.inputs_hash) !== query.inputsHash) {
      return null;
    }
    return JSON.parse(String(row.result_json)) as SynthesizedReviewResult;
  }

  listSyntheses(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): StoredSynthesis[] {
    const clauses = ["canonical_url = ?"];
    const params: unknown[] = [query.canonicalUrl];
    if (query.path !== undefined) {
      clauses.push("path = ?");
      params.push(query.path);
    }
    if (query.fingerprint !== undefined) {
      clauses.push("fingerprint = ?");
      params.push(query.fingerprint);
    }
    if (query.isLfs !== undefined) {
      clauses.push("is_lfs = ?");
      params.push(query.isLfs ? 1 : 0);
    }
    const rows = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, is_lfs, synthesizer_id, inputs_hash, result_json, updated_at
         FROM mr_syntheses
         WHERE ${clauses.join(" AND ")}
         ORDER BY updated_at DESC`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapSynthesisRow);
  }

  /**
   * Retain engine reviews and syntheses whose path and diff fingerprint still match the current MR files.
   */
  retainReviewsByFingerprint(
    canonicalUrl: string,
    currentFiles: ReadonlyArray<{ path: string; fingerprint: string }>,
  ): { retainedEngineReviews: number; retainedSyntheses: number } {
    const currentByPath = new Map<string, string>();
    for (const file of currentFiles) {
      currentByPath.set(file.path, file.fingerprint);
    }

    const existingReviews = this.listEngineReviews({ canonicalUrl });
    const existingSyntheses = this.listSyntheses({ canonicalUrl });
    const delReviewStmt = this.db.prepare(
      "DELETE FROM mr_engine_reviews WHERE canonical_url = ? AND path = ? AND fingerprint = ? AND is_lfs = ? AND engine_id = ?",
    );
    const delSynthStmt = this.db.prepare(
      "DELETE FROM mr_syntheses WHERE canonical_url = ? AND path = ? AND fingerprint = ? AND is_lfs = ?",
    );

    let retainedEngineReviews = 0;
    let retainedSyntheses = 0;

    this.db.exec("BEGIN");
    try {
      for (const row of existingReviews) {
        if (currentByPath.get(row.path) === row.fingerprint) {
          retainedEngineReviews += 1;
        } else {
          delReviewStmt.run(
            canonicalUrl,
            row.path,
            row.fingerprint,
            row.isLfs ? 1 : 0,
            row.engineId,
          );
        }
      }
      for (const row of existingSyntheses) {
        if (currentByPath.get(row.path) === row.fingerprint) {
          retainedSyntheses += 1;
        } else {
          delSynthStmt.run(
            canonicalUrl,
            row.path,
            row.fingerprint,
            row.isLfs ? 1 : 0,
          );
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }

    return { retainedEngineReviews, retainedSyntheses };
  }

  saveFileTriages(canonicalUrl: string, entries: readonly FileTriageEntry[]): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO mr_file_triage (
        canonical_url, path, fingerprint, layer, category, priority,
        skip_deep_cr, reason, summary, provider_id, model, prompt_version, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(canonical_url, path, fingerprint) DO UPDATE SET
        layer = excluded.layer,
        category = excluded.category,
        priority = excluded.priority,
        skip_deep_cr = excluded.skip_deep_cr,
        reason = excluded.reason,
        summary = excluded.summary,
        provider_id = excluded.provider_id,
        model = excluded.model,
        prompt_version = excluded.prompt_version,
        updated_at = excluded.updated_at`,
    );

    this.db.exec("BEGIN");
    try {
      for (const entry of entries) {
        stmt.run(
          canonicalUrl,
          entry.path,
          entry.fingerprint,
          entry.layer,
          entry.category,
          entry.priority,
          entry.skipDeepCr ? 1 : 0,
          entry.reason,
          entry.summary ?? null,
          entry.providerId ?? null,
          entry.model ?? null,
          entry.promptVersion ?? null,
          entry.updatedAt ?? Date.now(),
        );
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  getFileTriage(
    canonicalUrl: string,
    filePath: string,
    fingerprint: string,
    promptVersion?: string,
    options?: {
      matchUnversioned?: boolean;
      providerId?: string;
      model?: string;
    },
  ): FileTriageEntry | null {
    const row = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, layer, category, priority,
                skip_deep_cr, reason, summary, provider_id, model, prompt_version, updated_at
         FROM mr_file_triage
         WHERE canonical_url = ? AND path = ? AND fingerprint = ?`,
      )
      .get(canonicalUrl, filePath, fingerprint) as Record<string, unknown> | undefined;
    if (!row) return null;
    const entry = mapFileTriageRow(row);
    if (promptVersion !== undefined) {
      if (entry.promptVersion) {
        if (entry.promptVersion !== promptVersion) {
          return null;
        }
      } else if (!options?.matchUnversioned) {
        return null;
      }
    }
    if (
      options?.providerId !== undefined &&
      options.providerId !== "" &&
      (entry.providerId ?? "") !== options.providerId
    ) {
      return null;
    }
    if (
      options?.model !== undefined &&
      options.model !== "" &&
      (entry.model ?? "") !== options.model
    ) {
      return null;
    }
    return entry;
  }

  deleteFileTriages(query: {
    canonicalUrl: string;
    layer?: MrTriageLayer;
    paths?: readonly string[];
  }): void {
    const clauses = ["canonical_url = ?"];
    const params: unknown[] = [query.canonicalUrl];
    if (query.layer !== undefined) {
      clauses.push("layer = ?");
      params.push(query.layer);
    }
    if (query.paths !== undefined) {
      if (query.paths.length === 0) return;
      const placeholders = query.paths.map(() => "?").join(", ");
      clauses.push(`path IN (${placeholders})`);
      params.push(...query.paths);
    }
    this.db
      .prepare(`DELETE FROM mr_file_triage WHERE ${clauses.join(" AND ")}`)
      .run(...params);
  }

  listFileTriages(canonicalUrl: string): FileTriageEntry[] {
    const rows = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, layer, category, priority,
                skip_deep_cr, reason, summary, provider_id, model, prompt_version, updated_at
         FROM mr_file_triage
         WHERE canonical_url = ?
         ORDER BY path ASC`,
      )
      .all(canonicalUrl) as Record<string, unknown>[];
    return rows.map(mapFileTriageRow);
  }

  retainTriagesByFingerprint(
    canonicalUrl: string,
    currentFiles: ReadonlyArray<{ path: string; fingerprint: string }>,
  ): FileTriageEntry[] {
    const currentByPath = new Map<string, string>();
    for (const file of currentFiles) {
      currentByPath.set(file.path, file.fingerprint);
    }
    const existing = this.listFileTriages(canonicalUrl);
    const retained: FileTriageEntry[] = [];
    const delStmt = this.db.prepare(
      "DELETE FROM mr_file_triage WHERE canonical_url = ? AND path = ? AND fingerprint = ?",
    );
    this.db.exec("BEGIN");
    try {
      for (const entry of existing) {
        if (currentByPath.get(entry.path) === entry.fingerprint) {
          retained.push(entry);
        } else {
          delStmt.run(canonicalUrl, entry.path, entry.fingerprint);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return retained;
  }

  deleteSyntheses(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): void {
    const clauses = ["canonical_url = ?"];
    const params: unknown[] = [query.canonicalUrl];
    if (query.path !== undefined) {
      clauses.push("path = ?");
      params.push(query.path);
    }
    if (query.fingerprint !== undefined) {
      clauses.push("fingerprint = ?");
      params.push(query.fingerprint);
    }
    if (query.isLfs !== undefined) {
      clauses.push("is_lfs = ?");
      params.push(query.isLfs ? 1 : 0);
    }
    this.db
      .prepare(`DELETE FROM mr_syntheses WHERE ${clauses.join(" AND ")}`)
      .run(...params);
  }

  listMrComments(canonicalUrl: string, filePath?: string): MrReviewComment[] {
    const clauses = ["canonical_url = ?"];
    const params: unknown[] = [canonicalUrl];
    if (filePath !== undefined) {
      clauses.push("path = ?");
      params.push(filePath);
    }
    const rows = this.db
      .prepare(
        `SELECT id, canonical_url, path, hunk_index, side, old_line, new_line,
                code_snippet, body, source_engine, source_engine_id, source_model, risk, head_sha, file_fingerprint,
                created_at, updated_at
         FROM mr_comments
         WHERE ${clauses.join(" AND ")}
         ORDER BY path ASC, COALESCE(new_line, old_line, 0) ASC, COALESCE(hunk_index, 0) ASC, created_at ASC`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapCommentRow);
  }

  getMrComment(id: string): MrReviewComment | null {
    const row = this.db
      .prepare(
        `SELECT id, canonical_url, path, hunk_index, side, old_line, new_line,
                code_snippet, body, source_engine, source_engine_id, source_model, risk, head_sha, file_fingerprint,
                created_at, updated_at
         FROM mr_comments WHERE id = ?`,
      )
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapCommentRow(row) : null;
  }

  upsertMrComment(input: UpsertMrCommentInput): MrReviewComment {
    const id = input.id?.trim() || crypto.randomUUID();
    const existing = this.getMrComment(id);
    if (existing && existing.canonicalUrl !== input.canonicalUrl) {
      throw new Error(`Comment "${id}" belongs to a different MR`);
    }
    const now = Date.now();
    const createdAt = existing?.createdAt ?? input.createdAt ?? now;
    const updatedAt = input.updatedAt ?? now;

    this.db
      .prepare(
        `INSERT INTO mr_comments (
          id, canonical_url, path, hunk_index, side, old_line, new_line,
          code_snippet, body, source_engine, source_engine_id, source_model, risk, head_sha, file_fingerprint,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          path = excluded.path,
          hunk_index = excluded.hunk_index,
          side = excluded.side,
          old_line = excluded.old_line,
          new_line = excluded.new_line,
          code_snippet = excluded.code_snippet,
          body = excluded.body,
          source_engine = excluded.source_engine,
          source_engine_id = excluded.source_engine_id,
          source_model = excluded.source_model,
          risk = excluded.risk,
          head_sha = excluded.head_sha,
          file_fingerprint = excluded.file_fingerprint,
          updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.canonicalUrl,
        input.path,
        input.hunkIndex ?? null,
        input.side ?? null,
        input.oldLine ?? null,
        input.newLine ?? null,
        input.codeSnippet ?? null,
        input.body,
        input.sourceEngine ?? null,
        input.sourceEngineId ?? null,
        input.sourceModel ?? null,
        input.risk ?? null,
        input.headSha ?? null,
        input.fileFingerprint ?? null,
        createdAt,
        updatedAt,
      );

    return {
      id,
      canonicalUrl: input.canonicalUrl,
      path: input.path,
      ...(input.hunkIndex !== undefined ? { hunkIndex: input.hunkIndex } : {}),
      ...(input.side ? { side: input.side } : {}),
      ...(input.oldLine !== undefined ? { oldLine: input.oldLine } : {}),
      ...(input.newLine !== undefined ? { newLine: input.newLine } : {}),
      ...(input.codeSnippet !== undefined ? { codeSnippet: input.codeSnippet } : {}),
      body: input.body,
      ...(input.sourceEngine ? { sourceEngine: input.sourceEngine } : {}),
      ...(input.sourceEngineId ? { sourceEngineId: input.sourceEngineId } : {}),
      ...(input.sourceModel ? { sourceModel: input.sourceModel } : {}),
      ...(input.risk ? { risk: input.risk } : {}),
      ...(input.headSha ? { headSha: input.headSha } : {}),
      ...(input.fileFingerprint ? { fileFingerprint: input.fileFingerprint } : {}),
      createdAt,
      updatedAt,
    };
  }

  deleteMrComment(id: string, canonicalUrl: string): boolean {
    const existing = this.db
      .prepare("SELECT id FROM mr_comments WHERE id = ? AND canonical_url = ?")
      .get(id, canonicalUrl) as { id?: unknown } | undefined;
    if (!existing) return false;
    this.db
      .prepare("DELETE FROM mr_comments WHERE id = ? AND canonical_url = ?")
      .run(id, canonicalUrl);
    return true;
  }

  deleteMrComments(canonicalUrl: string, ids: readonly string[]): number {
    const cleanIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (cleanIds.length === 0) return 0;

    const existsStmt = this.db.prepare(
      "SELECT id FROM mr_comments WHERE id = ? AND canonical_url = ?",
    );
    const delStmt = this.db.prepare(
      "DELETE FROM mr_comments WHERE id = ? AND canonical_url = ?",
    );

    let deleted = 0;
    this.db.exec("BEGIN");
    try {
      for (const id of cleanIds) {
        if (existsStmt.get(id, canonicalUrl)) {
          delStmt.run(id, canonicalUrl);
          deleted += 1;
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    return deleted;
  }

  deleteAllMrComments(canonicalUrl: string): string[] {
    const rows = this.db
      .prepare("SELECT id FROM mr_comments WHERE canonical_url = ?")
      .all(canonicalUrl) as Array<{ id?: unknown }>;
    const ids = rows.map((r) => String(r.id ?? "")).filter(Boolean);
    if (ids.length > 0) {
      this.db.prepare("DELETE FROM mr_comments WHERE canonical_url = ?").run(canonicalUrl);
    }
    return ids;
  }

  getMrReviewConfigSnapshot(canonicalUrl: string): MrReviewConfigSnapshot | null {
    const row = this.db
      .prepare(
        `SELECT snapshot_json, updated_at FROM mr_review_config_snapshots WHERE canonical_url = ?`,
      )
      .get(canonicalUrl) as { snapshot_json?: unknown; updated_at?: unknown } | undefined;
    if (!row) return null;
    try {
      const parsed = JSON.parse(String(row.snapshot_json)) as MrReviewConfigSnapshot;
      const updatedAt = parsed.updatedAt ?? String(row.updated_at ?? "");
      return {
        ...parsed,
        ...(updatedAt ? { updatedAt } : {}),
      };
    } catch {
      return null;
    }
  }

  saveMrReviewConfigSnapshot(
    canonicalUrl: string,
    snapshot: MrReviewConfigSnapshot,
  ): MrReviewConfigSnapshot {
    const updatedAt = snapshot.updatedAt ?? new Date().toISOString();
    const payload: MrReviewConfigSnapshot = {
      ...snapshot,
      updatedAt,
    };
    this.db
      .prepare(
        `INSERT INTO mr_review_config_snapshots (canonical_url, snapshot_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(canonical_url) DO UPDATE SET
           snapshot_json = excluded.snapshot_json,
           updated_at = excluded.updated_at`,
      )
      .run(canonicalUrl, JSON.stringify(payload), updatedAt);
    return payload;
  }

  deleteMrReviewConfigSnapshot(canonicalUrl: string): void {
    this.db
      .prepare("DELETE FROM mr_review_config_snapshots WHERE canonical_url = ?")
      .run(canonicalUrl);
  }

  getMrReviewProgress(mrKey: string, headSha?: string): MrReviewProgress | null {
    const row = this.db
      .prepare(
        `SELECT mr_key, head_sha, status, total_files, reviewed_paths_json, updated_at
         FROM mr_review_progress
         WHERE mr_key = ?`,
      )
      .get(mrKey) as Record<string, unknown> | undefined;
    if (!row) return null;
    const progress = mapReviewProgressRow(row);
    if (headSha !== undefined && headSha !== "" && progress.headSha !== headSha) {
      return null;
    }
    return progress;
  }

  upsertMrReviewProgress(mrKey: string, progress: MrReviewProgress): void {
    const updatedAt = progress.updatedAt || new Date().toISOString();
    const uniquePaths = [...new Set(progress.reviewedPaths)];
    this.db
      .prepare(
        `INSERT INTO mr_review_progress (
           mr_key, head_sha, status, total_files, reviewed_paths_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(mr_key) DO UPDATE SET
           head_sha = excluded.head_sha,
           status = excluded.status,
           total_files = excluded.total_files,
           reviewed_paths_json = excluded.reviewed_paths_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        mrKey,
        progress.headSha,
        progress.status,
        progress.totalFiles,
        JSON.stringify(uniquePaths),
        updatedAt,
      );
  }

  clearMrReviewProgress(mrKey: string): void {
    this.db.prepare("DELETE FROM mr_review_progress WHERE mr_key = ?").run(mrKey);
  }

  getMrStateSnapshot(canonicalUrl: string): MrStateSnapshot {
    return {
      history: this.getHistory(canonicalUrl),
      fileIndex: this.getFileIndex(canonicalUrl),
      readFiles: this.getReadFiles(canonicalUrl),
      engineReviews: this.listEngineReviews({ canonicalUrl }),
      syntheses: this.listSyntheses({ canonicalUrl }),
      comments: this.listMrComments(canonicalUrl),
      fileTriages: this.listFileTriages(canonicalUrl),
    };
  }

  deleteMrData(canonicalUrl: string): void {
    this.db.exec("BEGIN");
    try {
      this.db.prepare("DELETE FROM mr_history WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_read_files WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_file_index WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_engine_reviews WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_syntheses WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_comments WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_file_triage WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_review_progress WHERE mr_key = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_review_config_snapshots WHERE canonical_url = ?").run(canonicalUrl);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}

export function getMrReviewProgress(
  store: MrStore,
  mrKey: string,
  headSha?: string,
): MrReviewProgress | null {
  return store.getMrReviewProgress(mrKey, headSha);
}

export function upsertMrReviewProgress(
  store: MrStore,
  mrKey: string,
  progress: MrReviewProgress,
): void {
  store.upsertMrReviewProgress(mrKey, progress);
}

export function clearMrReviewProgress(store: MrStore, mrKey: string): void {
  store.clearMrReviewProgress(mrKey);
}

export async function openMrStore(target?: MrStoreTarget): Promise<MrStore> {
  const dbFile = resolveMrStoreDbPath(target);
  const db = await openReadWriteSqlite(dbFile);
  try {
    db.exec("PRAGMA journal_mode = WAL;");
    db.exec("PRAGMA busy_timeout = 5000;");
    db.exec(MR_SCHEMA_SQL);
    const commentCols = db
      .prepare("PRAGMA table_info(mr_comments)")
      .all() as Array<{ name?: unknown }>;
    const colNames = new Set(commentCols.map((c) => String(c.name ?? "")));
    if (!colNames.has("head_sha")) {
      db.exec("ALTER TABLE mr_comments ADD COLUMN head_sha TEXT;");
    }
    if (!colNames.has("file_fingerprint")) {
      db.exec("ALTER TABLE mr_comments ADD COLUMN file_fingerprint TEXT;");
    }
    if (!colNames.has("source_engine_id")) {
      db.exec("ALTER TABLE mr_comments ADD COLUMN source_engine_id TEXT;");
    }
    const reviewCols = db
      .prepare("PRAGMA table_info(mr_engine_reviews)")
      .all() as Array<{ name?: unknown }>;
    const reviewColNames = new Set(reviewCols.map((c) => String(c.name ?? "")));
    if (!reviewColNames.has("prompt_hash")) {
      db.exec("ALTER TABLE mr_engine_reviews ADD COLUMN prompt_hash TEXT;");
    }
    const triageCols = db
      .prepare("PRAGMA table_info(mr_file_triage)")
      .all() as Array<{ name?: unknown }>;
    const triageColNames = new Set(triageCols.map((c) => String(c.name ?? "")));
    if (!triageColNames.has("prompt_version")) {
      db.exec("ALTER TABLE mr_file_triage ADD COLUMN prompt_version TEXT;");
    }
    return new MrStore(dbFile, db);
  } catch (error) {
    try {
      db.close();
    } catch {
      // ignore close error on failed init
    }
    throw error;
  }
}
