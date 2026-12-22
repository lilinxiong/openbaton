import { MrPlanRepo } from "./store/plan-repo.js";
import type { ReviewPlan } from "./planner/index.js";
import { MrCommentRepo } from "./store/comment-repo.js";
import { MrHistoryRepo } from "./store/history-repo.js";
import { MrReviewRepo } from "./store/review-repo.js";
import { initMrStoreSchema } from "./store/schema.js";
import {
  openReadWriteSqlite,
  resolveMrStoreDbPath,
  runInTransaction,
} from "./store/sqlite-driver.js";
import type {
  MrFileIndexRecord,
  MrHistoryEntry,
  MrHistoryUpsertInput,
  MrReadFileEntry,
  MrStateSnapshot,
  MrStoreTarget,
  SaveEngineReviewInput,
  SaveMrFileIndexInput,
  SaveSynthesisInput,
  SqliteBackend,
  StoredEngineReview,
  StoredSynthesis,
  UpsertMrCommentInput,
} from "./store/types.js";
import type {
  EngineReviewResult,
  FileTriageEntry,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrReviewProgress,
  MrTriageLayer,
  SynthesizedReviewResult,
} from "./types.js";

export type {
  MrFileIndexEntry,
  MrFileIndexRecord,
  MrHistoryEntry,
  MrHistoryUpsertInput,
  MrReadFileEntry,
  MrStateSnapshot,
  MrStoreOptions,
  MrStoreTarget,
  SaveEngineReviewInput,
  SaveMrFileIndexInput,
  SaveSynthesisInput,
  StoredEngineReview,
  StoredSynthesis,
  UpsertMrCommentInput,
} from "./store/types.js";
export { resolveMrStoreDbPath };

/** SQLite-backed persistence facade composing MR history, review, and comment repositories. */
export class MrStore {
  readonly dbPath: string;
  private readonly db: SqliteBackend;
  private readonly historyRepo: MrHistoryRepo;
  private readonly reviewRepo: MrReviewRepo;
  private readonly planRepo: MrPlanRepo;
  private readonly commentRepo: MrCommentRepo;
  private closed = false;

  constructor(dbPath: string, db: SqliteBackend) {
    this.dbPath = dbPath;
    this.db = db;
    this.historyRepo = new MrHistoryRepo(db);
    this.reviewRepo = new MrReviewRepo(db);
    this.planRepo = new MrPlanRepo(db);
    this.commentRepo = new MrCommentRepo(db);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  upsertHistory(input: MrHistoryUpsertInput): MrHistoryEntry {
    return this.historyRepo.upsertHistory(input);
  }

  getHistory(canonicalUrl: string): MrHistoryEntry | null {
    return this.historyRepo.getHistory(canonicalUrl);
  }

  listHistory(limit = 50): MrHistoryEntry[] {
    return this.historyRepo.listHistory(limit);
  }

  deleteHistory(canonicalUrl: string): void {
    this.historyRepo.deleteHistory(canonicalUrl);
  }

  markFileRead(
    canonicalUrl: string,
    filePath: string,
    fingerprint: string,
    readAt = Date.now(),
  ): MrReadFileEntry {
    return this.historyRepo.markFileRead(canonicalUrl, filePath, fingerprint, readAt);
  }

  unmarkFileRead(canonicalUrl: string, filePath: string): void {
    this.historyRepo.unmarkFileRead(canonicalUrl, filePath);
  }

  setFileRead(
    canonicalUrl: string,
    filePath: string,
    fingerprint: string,
    read: boolean,
    readAt = Date.now(),
  ): void {
    this.historyRepo.setFileRead(canonicalUrl, filePath, fingerprint, read, readAt);
  }

  getReadFiles(canonicalUrl: string): MrReadFileEntry[] {
    return this.historyRepo.getReadFiles(canonicalUrl);
  }

  isFileRead(
    canonicalUrl: string,
    filePath: string,
    expectedFingerprint?: string,
  ): boolean {
    return this.historyRepo.isFileRead(canonicalUrl, filePath, expectedFingerprint);
  }

  retainReadFilesByFingerprint(
    canonicalUrl: string,
    currentFiles: ReadonlyArray<{ path: string; fingerprint: string }>,
  ): MrReadFileEntry[] {
    return this.historyRepo.retainReadFilesByFingerprint(canonicalUrl, currentFiles);
  }

  saveFileIndex(input: SaveMrFileIndexInput): MrFileIndexRecord {
    return this.historyRepo.saveFileIndex(input);
  }

  getFileIndex(canonicalUrl: string): MrFileIndexRecord | null {
    return this.historyRepo.getFileIndex(canonicalUrl);
  }

  getReviewPlan(canonicalUrl: string, inputHash: string): ReviewPlan | undefined {
    return this.planRepo.getReviewPlan(canonicalUrl, inputHash);
  }

  getLatestReviewPlan(canonicalUrl: string, cacheScope?: string): ReviewPlan | undefined {
    return this.planRepo.getLatestReviewPlan(canonicalUrl, cacheScope);
  }

  saveReviewPlan(canonicalUrl: string, plan: ReviewPlan): void {
    this.planRepo.saveReviewPlan(canonicalUrl, plan);
  }

  saveEngineReview(input: SaveEngineReviewInput): StoredEngineReview {
    return this.reviewRepo.saveEngineReview(input);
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
    return this.reviewRepo.getEngineReview(query);
  }

  listEngineReviews(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): StoredEngineReview[] {
    return this.reviewRepo.listEngineReviews(query);
  }

  deleteEngineReviews(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
    engineId?: string;
  }): void {
    this.reviewRepo.deleteEngineReviews(query);
  }

  saveSynthesis(input: SaveSynthesisInput): StoredSynthesis {
    return this.reviewRepo.saveSynthesis(input);
  }

  getSynthesis(query: {
    canonicalUrl: string;
    path: string;
    fingerprint: string;
    isLfs?: boolean;
    inputsHash?: string;
  }): SynthesizedReviewResult | null {
    return this.reviewRepo.getSynthesis(query);
  }

  listSyntheses(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): StoredSynthesis[] {
    return this.reviewRepo.listSyntheses(query);
  }

  retainReviewsByFingerprint(
    canonicalUrl: string,
    currentFiles: ReadonlyArray<{ path: string; fingerprint: string }>,
  ): { retainedEngineReviews: number; retainedSyntheses: number } {
    return this.reviewRepo.retainReviewsByFingerprint(canonicalUrl, currentFiles);
  }

  saveFileTriages(canonicalUrl: string, entries: readonly FileTriageEntry[]): void {
    this.reviewRepo.saveFileTriages(canonicalUrl, entries);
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
    return this.reviewRepo.getFileTriage(
      canonicalUrl,
      filePath,
      fingerprint,
      promptVersion,
      options,
    );
  }

  deleteFileTriages(query: {
    canonicalUrl: string;
    layer?: MrTriageLayer;
    paths?: readonly string[];
  }): void {
    this.reviewRepo.deleteFileTriages(query);
  }

  listFileTriages(canonicalUrl: string): FileTriageEntry[] {
    return this.reviewRepo.listFileTriages(canonicalUrl);
  }

  retainTriagesByFingerprint(
    canonicalUrl: string,
    currentFiles: ReadonlyArray<{ path: string; fingerprint: string }>,
  ): FileTriageEntry[] {
    return this.reviewRepo.retainTriagesByFingerprint(canonicalUrl, currentFiles);
  }

  deleteSyntheses(query: {
    canonicalUrl: string;
    path?: string;
    fingerprint?: string;
    isLfs?: boolean;
  }): void {
    this.reviewRepo.deleteSyntheses(query);
  }

  listMrComments(canonicalUrl: string, filePath?: string): MrReviewComment[] {
    return this.commentRepo.listMrComments(canonicalUrl, filePath);
  }

  getMrComment(id: string): MrReviewComment | null {
    return this.commentRepo.getMrComment(id);
  }

  upsertMrComment(input: UpsertMrCommentInput): MrReviewComment {
    return this.commentRepo.upsertMrComment(input);
  }

  deleteMrComment(id: string, canonicalUrl: string): boolean {
    return this.commentRepo.deleteMrComment(id, canonicalUrl);
  }

  deleteMrComments(canonicalUrl: string, ids: readonly string[]): number {
    return this.commentRepo.deleteMrComments(canonicalUrl, ids);
  }

  deleteAllMrComments(canonicalUrl: string): string[] {
    return this.commentRepo.deleteAllMrComments(canonicalUrl);
  }

  getMrReviewConfigSnapshot(canonicalUrl: string): MrReviewConfigSnapshot | null {
    return this.reviewRepo.getMrReviewConfigSnapshot(canonicalUrl);
  }

  saveMrReviewConfigSnapshot(
    canonicalUrl: string,
    snapshot: MrReviewConfigSnapshot,
  ): MrReviewConfigSnapshot {
    return this.reviewRepo.saveMrReviewConfigSnapshot(canonicalUrl, snapshot);
  }

  deleteMrReviewConfigSnapshot(canonicalUrl: string): void {
    this.reviewRepo.deleteMrReviewConfigSnapshot(canonicalUrl);
  }

  getMrReviewProgress(mrKey: string, headSha?: string): MrReviewProgress | null {
    return this.reviewRepo.getMrReviewProgress(mrKey, headSha);
  }

  upsertMrReviewProgress(mrKey: string, progress: MrReviewProgress): void {
    this.reviewRepo.upsertMrReviewProgress(mrKey, progress);
  }

  clearMrReviewProgress(mrKey: string): void {
    this.reviewRepo.clearMrReviewProgress(mrKey);
  }

  getSuccessfulReview(canonicalUrl: string): {
    headSha: string;
    state: Pick<MrStateSnapshot, "engineReviews" | "syntheses" | "fileTriages"> & {
      baseSha?: string;
      files: Array<{ path: string; fingerprint?: string }>;
    };
  } | null {
    const row = this.db.prepare("SELECT head_sha, state_json FROM mr_successful_review WHERE canonical_url = ?")
      .get(canonicalUrl) as { head_sha: string; state_json: string } | undefined;
    return row ? { headSha: row.head_sha, state: JSON.parse(row.state_json) } : null;
  }

  clearSuccessfulReview(canonicalUrl: string): void {
    this.db.prepare("DELETE FROM mr_successful_review WHERE canonical_url = ?").run(canonicalUrl);
  }

  saveSuccessfulReview(canonicalUrl: string, headSha: string): void {
    const index = this.getFileIndex(canonicalUrl);
    if (index?.headSha !== headSha) return;
    const state = {
      baseSha: index.baseSha,
      files: index.files.map(({ path, fingerprint }) => ({ path, fingerprint })),
      engineReviews: this.listEngineReviews({ canonicalUrl }),
      syntheses: this.listSyntheses({ canonicalUrl }),
      fileTriages: this.listFileTriages(canonicalUrl),
    };
    this.db.prepare("INSERT OR REPLACE INTO mr_successful_review (canonical_url, head_sha, state_json) VALUES (?, ?, ?)")
      .run(canonicalUrl, headSha, JSON.stringify(state));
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
    runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM mr_history WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_read_files WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_file_index WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_engine_reviews WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_syntheses WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_comments WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_file_triage WHERE canonical_url = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_review_progress WHERE mr_key = ?").run(canonicalUrl);
      this.db.prepare("DELETE FROM mr_successful_review WHERE canonical_url = ?").run(canonicalUrl);
      this.db
        .prepare("DELETE FROM mr_review_config_snapshots WHERE canonical_url = ?")
        .run(canonicalUrl);
    });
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

/** Open the MR SQLite store, initialize schema and migrations, and return an `MrStore`. */
export async function openMrStore(target?: MrStoreTarget): Promise<MrStore> {
  const dbFile = resolveMrStoreDbPath(target);
  const db = await openReadWriteSqlite(dbFile);
  try {
    initMrStoreSchema(db);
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
