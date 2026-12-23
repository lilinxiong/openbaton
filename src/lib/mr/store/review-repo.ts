import type {
  EngineReviewResult,
  FileTriageEntry,
  MrReviewConfigSnapshot,
  MrReviewProgress,
  MrTriageLayer,
  SynthesizedReviewResult,
} from "../types.js";
import {
  mapEngineReviewRow,
  mapFileTriageRow,
  mapReviewProgressRow,
  mapSynthesisRow,
} from "./mappers.js";
import { runInTransaction } from "./sqlite-driver.js";
import type {
  SaveEngineReviewInput,
  SaveSynthesisInput,
  SqliteBackend,
  StoredEngineReview,
  StoredSynthesis,
} from "./types.js";

function buildScopedWhere(query: {
  canonicalUrl: string;
  path?: string;
  fingerprint?: string;
  isLfs?: boolean;
  engineId?: string;
}): { whereSql: string; params: unknown[] } {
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
  return { whereSql: clauses.join(" AND "), params };
}

function isInvalidatedLegacyEngineReview(
  engineId: string,
  result: EngineReviewResult,
): boolean {
  if (
    result.context?.mode === "holistic-mr" &&
    (!Array.isArray(result.items) || result.items.length === 0) &&
    !result.error
  ) {
    return true;
  }
  const effectiveEngineId = engineId || result.engineId;
  if (
    effectiveEngineId === "coderabbit" &&
    (result.context?.parserVersion ?? 0) < 2
  ) {
    return true;
  }
  return false;
}

/** Repository for engine reviews, syntheses, file triage, config snapshots, and review progress. */
export class MrReviewRepo {
  constructor(private readonly db: SqliteBackend) {}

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
    const result = JSON.parse(String(row.result_json)) as EngineReviewResult;
    if (isInvalidatedLegacyEngineReview(query.engineId, result)) {
      return null;
    }
    return result;
  }

  listEngineReviews(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): StoredEngineReview[] {
    const { whereSql, params } = buildScopedWhere(query);
    const rows = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, is_lfs, engine_id, model, prompt_hash, result_json, updated_at
         FROM mr_engine_reviews
         WHERE ${whereSql}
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
    const { whereSql, params } = buildScopedWhere(query);
    this.db.prepare(`DELETE FROM mr_engine_reviews WHERE ${whereSql}`).run(...params);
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
    const { whereSql, params } = buildScopedWhere(query);
    const rows = this.db
      .prepare(
        `SELECT canonical_url, path, fingerprint, is_lfs, synthesizer_id, inputs_hash, result_json, updated_at
         FROM mr_syntheses
         WHERE ${whereSql}
         ORDER BY updated_at DESC`,
      )
      .all(...params) as Record<string, unknown>[];
    return rows.map(mapSynthesisRow);
  }

  deleteSyntheses(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): void {
    const { whereSql, params } = buildScopedWhere(query);
    this.db.prepare(`DELETE FROM mr_syntheses WHERE ${whereSql}`).run(...params);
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

    runInTransaction(this.db, () => {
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
          delSynthStmt.run(canonicalUrl, row.path, row.fingerprint, row.isLfs ? 1 : 0);
        }
      }
    });

    return { retainedEngineReviews, retainedSyntheses };
  }

  saveFileTriages(canonicalUrl: string, entries: readonly FileTriageEntry[]): void {
    if (entries.length === 0) return;
    const stmt = this.db.prepare(
      `INSERT INTO mr_file_triage (
        canonical_url, path, fingerprint, layer, category, priority,
        skip_deep_cr, reason, summary, provider_id, model, prompt_version, semantic_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        semantic_json = excluded.semantic_json,
        updated_at = excluded.updated_at`,
    );

    runInTransaction(this.db, () => {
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
          entry.semantic ? JSON.stringify(entry.semantic) : null,
          entry.updatedAt ?? Date.now(),
        );
      }
    });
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
                skip_deep_cr, reason, summary, provider_id, model, prompt_version, semantic_json, updated_at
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
                skip_deep_cr, reason, summary, provider_id, model, prompt_version, semantic_json, updated_at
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
    runInTransaction(this.db, () => {
      for (const entry of existing) {
        if (currentByPath.get(entry.path) === entry.fingerprint) {
          retained.push(entry);
        } else {
          delStmt.run(canonicalUrl, entry.path, entry.fingerprint);
        }
      }
    });
    return retained;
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
        `SELECT mr_key, head_sha, status, total_files, reviewed_paths_json, updated_at, risk_review, stop_reason, pending_paths_json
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
           mr_key, head_sha, status, total_files, reviewed_paths_json, updated_at, risk_review, stop_reason, pending_paths_json
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(mr_key) DO UPDATE SET
           head_sha = excluded.head_sha,
           status = excluded.status,
           total_files = excluded.total_files,
           reviewed_paths_json = excluded.reviewed_paths_json,
           risk_review = excluded.risk_review,
           stop_reason = excluded.stop_reason,
           pending_paths_json = excluded.pending_paths_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        mrKey,
        progress.headSha,
        progress.status,
        progress.totalFiles,
        JSON.stringify(uniquePaths),
        updatedAt,
        progress.riskReview ? 1 : 0,
        progress.reason ?? null,
        progress.pendingPaths?.length ? JSON.stringify([...new Set(progress.pendingPaths)]) : null,
      );
  }

  clearMrReviewProgress(mrKey: string): void {
    this.db.prepare("DELETE FROM mr_review_progress WHERE mr_key = ?").run(mrKey);
  }
}
