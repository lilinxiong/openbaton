import type { SqliteBackend } from "./types.js";

export const MR_SCHEMA_SQL = `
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
  provider_base_sha TEXT,
  source TEXT,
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
  semantic_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (canonical_url, path, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_mr_file_triage_url
  ON mr_file_triage (canonical_url);

CREATE TABLE IF NOT EXISTS mr_review_plans (
  canonical_url TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  cache_scope TEXT,
  updated_at INTEGER,
  PRIMARY KEY (canonical_url, input_hash)
);

CREATE TABLE IF NOT EXISTS mr_successful_review (
  canonical_url TEXT PRIMARY KEY,
  head_sha TEXT NOT NULL,
  state_json TEXT NOT NULL
);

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

function ensureTableColumns(
  db: SqliteBackend,
  table: string,
  columns: ReadonlyArray<{ name: string; type: string }>,
): void {
  const existing = db
    .prepare(`PRAGMA table_info(${table})`)
    .all() as Array<{ name?: unknown }>;
  const existingNames = new Set(existing.map((c) => String(c.name ?? "")));
  for (const col of columns) {
    if (!existingNames.has(col.name)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.type};`);
    }
  }
}

/** Configure SQLite pragmas, create missing tables, and apply additive column migrations. */
export function initMrStoreSchema(db: SqliteBackend): void {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec(MR_SCHEMA_SQL);
  ensureTableColumns(db, "mr_review_progress", [
    { name: "risk_review", type: "INTEGER" },
    { name: "stop_reason", type: "TEXT" },
    { name: "pending_paths_json", type: "TEXT" },
  ]);
  ensureTableColumns(db, "mr_comments", [
    { name: "head_sha", type: "TEXT" },
    { name: "file_fingerprint", type: "TEXT" },
    { name: "source_engine_id", type: "TEXT" },
  ]);
  ensureTableColumns(db, "mr_file_index", [
    { name: "provider_base_sha", type: "TEXT" },
    { name: "source", type: "TEXT" },
  ]);
  ensureTableColumns(db, "mr_review_plans", [{ name: "cache_scope", type: "TEXT" }, { name: "updated_at", type: "INTEGER" }]);
  ensureTableColumns(db, "mr_engine_reviews", [{ name: "prompt_hash", type: "TEXT" }]);
  ensureTableColumns(db, "mr_file_triage", [{ name: "prompt_version", type: "TEXT" }, { name: "semantic_json", type: "TEXT" }]);
}
