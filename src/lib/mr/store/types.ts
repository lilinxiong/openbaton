import type {
  EngineReviewResult,
  FileTriageEntry,
  MrCommentSide,
  MrFileDiff,
  MrPlatform,
  MrReviewComment,
  MrSnapshot,
  ReviewRisk,
  SynthesizedReviewResult,
} from "../types.js";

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
  providerBaseSha?: string;
  source?: MrSnapshot["source"];
  headSha: string;
  files: MrFileIndexEntry[];
  updatedAt: number;
}

export interface SaveMrFileIndexInput {
  canonicalUrl: string;
  baseSha: string;
  providerBaseSha?: string;
  source?: MrSnapshot["source"];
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

export interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}

export interface SqliteBackend {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
