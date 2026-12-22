import { mapHistoryRow, mapReadFileRow } from "./mappers.js";
import { runInTransaction } from "./sqlite-driver.js";
import type {
  MrFileIndexEntry,
  MrFileIndexRecord,
  MrHistoryEntry,
  MrHistoryUpsertInput,
  MrReadFileEntry,
  SaveMrFileIndexInput,
  SqliteBackend,
} from "./types.js";

/** Repository for MR history, per-file read state, and cached file index metadata. */
export class MrHistoryRepo {
  constructor(private readonly db: SqliteBackend) {}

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

    runInTransaction(this.db, () => {
      for (const entry of existing) {
        const currentFp = currentByPath.get(entry.path);
        if (currentFp !== undefined && currentFp === entry.fingerprint) {
          retained.push(entry);
        } else {
          deleteStmt.run(canonicalUrl, entry.path);
        }
      }
    });
    return retained;
  }

  saveFileIndex(input: SaveMrFileIndexInput): MrFileIndexRecord {
    const updatedAt = input.updatedAt ?? Date.now();
    const filesJson = JSON.stringify(input.files);
    this.db
      .prepare(
        `INSERT INTO mr_file_index (canonical_url, base_sha, provider_base_sha, source, head_sha, files_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(canonical_url) DO UPDATE SET
           base_sha = excluded.base_sha,
           provider_base_sha = excluded.provider_base_sha,
           source = excluded.source,
           head_sha = excluded.head_sha,
           files_json = excluded.files_json,
           updated_at = excluded.updated_at`,
      )
      .run(input.canonicalUrl, input.baseSha, input.providerBaseSha ?? null, input.source ?? null, input.headSha, filesJson, updatedAt);
    return {
      canonicalUrl: input.canonicalUrl,
      baseSha: input.baseSha,
      ...(input.providerBaseSha ? { providerBaseSha: input.providerBaseSha } : {}),
      ...(input.source ? { source: input.source } : {}),
      headSha: input.headSha,
      files: input.files,
      updatedAt,
    };
  }

  getFileIndex(canonicalUrl: string): MrFileIndexRecord | null {
    const row = this.db
      .prepare(
        `SELECT canonical_url, base_sha, provider_base_sha, source, head_sha, files_json, updated_at
         FROM mr_file_index WHERE canonical_url = ?`,
      )
      .get(canonicalUrl) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      canonicalUrl: String(row.canonical_url),
      baseSha: String(row.base_sha),
      ...(typeof row.provider_base_sha === "string" ? { providerBaseSha: row.provider_base_sha } : {}),
      ...(row.source === "hybrid" || row.source === "local-git" || row.source === "remote-api" ? { source: row.source } : {}),
      headSha: String(row.head_sha),
      files: JSON.parse(String(row.files_json)) as MrFileIndexEntry[],
      updatedAt: Number(row.updated_at),
    };
  }
}
