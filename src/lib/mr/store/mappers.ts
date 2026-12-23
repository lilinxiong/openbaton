import type {
  EngineReviewResult,
  FileTriageEntry,
  MrCommentSide,
  MrReviewComment,
  MrReviewProgress,
  MrReviewProgressStatus,
  MrTriageCategory,
  MrTriageLayer,
  MrTriagePriority,
  ReviewRisk,
  SynthesizedReviewResult,
} from "../types.js";
import type {
  MrHistoryEntry,
  MrReadFileEntry,
  StoredEngineReview,
  StoredSynthesis,
} from "./types.js";

/** Map a `mr_review_progress` database row to a typed `MrReviewProgress`. */
export function mapReviewProgressRow(row: Record<string, unknown>): MrReviewProgress {
  const rawStatus = String(row.status);
  const status: MrReviewProgressStatus =
    rawStatus === "in_progress" ||
    rawStatus === "cancelled" ||
    rawStatus === "error" ||
    rawStatus === "completed"
      ? rawStatus
      : "error";
  const reviewedPaths = progressPaths(row.reviewed_paths_json);
  const pendingPaths = progressPaths(row.pending_paths_json);
  function progressPaths(value: unknown): string[] {
    try {
      const parsed: unknown = JSON.parse(String(value ?? "[]"));
      if (Array.isArray(parsed)) return [...new Set(parsed.filter((p): p is string => typeof p === "string"))];
    } catch {
      // A malformed checkpoint cannot establish coverage.
    }
    return [];
  }
  const totalFiles = Math.max(0, Number(row.total_files) || 0);
  const remainingCount =
    status === "completed" ? 0 : Math.max(0, totalFiles - reviewedPaths.length);
  return {
    status,
    ...(Number(row.risk_review) === 1 ? { riskReview: true as const } : {}),
    ...(row.stop_reason === "deadline" || row.stop_reason === "needs_verification" ? { reason: row.stop_reason } : {}),
    ...(pendingPaths.length ? { pendingPaths } : {}),
    headSha: String(row.head_sha),
    totalFiles,
    reviewedPaths,
    remainingCount,
    updatedAt: String(row.updated_at),
  };
}

/** Map a `mr_file_triage` database row to a typed `FileTriageEntry`. */
export function mapFileTriageRow(row: Record<string, unknown>): FileTriageEntry {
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
  let semantic: FileTriageEntry["semantic"];
  try {
    const parsed = JSON.parse(String(row.semantic_json ?? "null"));
    if (parsed && typeof parsed.summary === "string" && typeof parsed.complete === "boolean" &&
        Array.isArray(parsed.symbols) && parsed.symbols.every(s => typeof s === "string") &&
        Array.isArray(parsed.relations) && parsed.relations.every(s => typeof s === "string")) {
      semantic = parsed;
    }
  } catch {
    // A corrupt or legacy row is insufficient to reuse planner extraction.
  }
  return {
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    fingerprint: String(row.fingerprint),
    layer,
    ...(semantic ? { semantic } : {}),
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

/** Map a `mr_history` database row to a typed `MrHistoryEntry`. */
export function mapHistoryRow(row: Record<string, unknown>): MrHistoryEntry {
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

/** Map a `mr_read_files` database row to a typed `MrReadFileEntry`. */
export function mapReadFileRow(row: Record<string, unknown>): MrReadFileEntry {
  return {
    canonicalUrl: String(row.canonical_url),
    path: String(row.path),
    fingerprint: String(row.fingerprint),
    readAt: Number(row.read_at),
  };
}

/** Map a `mr_engine_reviews` database row to a typed `StoredEngineReview`. */
export function mapEngineReviewRow(row: Record<string, unknown>): StoredEngineReview {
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

/** Map a `mr_syntheses` database row to a typed `StoredSynthesis`. */
export function mapSynthesisRow(row: Record<string, unknown>): StoredSynthesis {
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

/** Map a `mr_comments` database row to a typed `MrReviewComment`. */
export function mapCommentRow(row: Record<string, unknown>): MrReviewComment {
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
    ...(row.source_engine_id !== null &&
    row.source_engine_id !== undefined &&
    String(row.source_engine_id)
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
