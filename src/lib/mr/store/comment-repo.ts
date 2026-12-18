import crypto from "node:crypto";
import type { MrReviewComment } from "../types.js";
import { mapCommentRow } from "./mappers.js";
import { runInTransaction } from "./sqlite-driver.js";
import type { SqliteBackend, UpsertMrCommentInput } from "./types.js";

/** Repository for persisted MR review comments. */
export class MrCommentRepo {
  constructor(private readonly db: SqliteBackend) {}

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
    runInTransaction(this.db, () => {
      for (const id of cleanIds) {
        if (existsStmt.get(id, canonicalUrl)) {
          delStmt.run(id, canonicalUrl);
          deleted += 1;
        }
      }
    });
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
}
