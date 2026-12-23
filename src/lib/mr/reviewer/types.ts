import type { RiskBudget, RiskProgress } from "./risk-contract.js";
import type { TokenSpeedSample, ToolActivity } from "../token-speed.js";
import type { ReviewPlan, ReviewTask } from "../planner/index.js";
import type { RunCodeRabbitMrReviewOptions } from "../../plugins/coderabbit/types.js";
import type { Config } from "../../config.js";
import type { ResolvedHostAuth } from "../auth.js";
import type { FetchRemoteBlobFn } from "../context.js";
import type { CliRunnerOverride, ReviewFetchLike } from "../engines.js";
import type { MrSecretsData, MrSecretsTarget } from "../secrets.js";
import type { MrStore } from "../store.js";
import type {
  EngineReviewContextMeta,
  EngineReviewResult,
  FileTriageEntry,
  MrCommentSide,
  MrFileDiff,
  MrFunnelL1Status,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrReviewProgress,
  ReviewHunkItem,
  ReviewRisk,
  SynthesizedReviewResult,
} from "../types.js";

export const INPUT_BYTES = 64_000;
export const MAX_HUNKS_PER_BATCH = 12;
export const CONTEXT_CHARS = 4_000;
export const HOLISTIC_CLUSTER_DIFF_BUDGET = 140 * 1024;

export const RISK_ORDER: readonly ReviewRisk[] = [
  "none",
  "unknown",
  "low",
  "medium",
  "high",
];

export const RISK_RANK: Record<ReviewRisk, number> = {
  none: 0,
  unknown: 1,
  low: 2,
  medium: 3,
  high: 4,
};

export interface HunkBatchItem {
  hunk: number;
  part: number;
  totalParts: number;
  header: string;
  text: string;
  context?: string;
}

export interface BuildHunkBatchesOptions {
  filePath?: string;
  maxInputBytes?: number;
  maxHunksPerBatch?: number;
}

export type ReviewStreamEvent =
  | RiskProgress
  | ({
      type: "token_speed";
      stage: "prefilter" | "review" | "synthesis" | "reconcile";
      engineId: string;
    } & TokenSpeedSample)
  | { type: "planner_start"; traceId?: string; totalFiles: number; providerId: string; model: string }
  | { type: "planner_activity"; tools?: ToolActivity; phase?: "waiting" | "reasoning" | "generating" | "validating"; outputTokens?: number; reasoningTokens?: number; outputChars?: number; outputTokensPerSecond?: number | null; outputSpeedEstimated?: boolean; lastResponseAt?: number }
  | { type: "planner_done"; traceId?: string; plan: ReviewPlan }
  | { type: "planner_error"; traceId?: string; error: string }
  | { type: "synthesis_task"; taskId: string; paths: string[]; contextPaths: string[]; dependsOn: string[] }
  | { type: "engine_retry"; engineId: string }
  | { type: "l2_plan"; totalFiles: number; reusedFiles: number; reviewFiles: number; engines: Record<string, { reusedFiles: number; reviewFiles: number }> }
  | { type: "engine_cached"; engineId: string; path?: string; result: EngineReviewResult }
  | {
      type: "engine_start";
      engineId: string;
      engineName: string;
      model: string;
      totalFiles: number;
    }
  | { type: "engine_task_done"; engineId: string; taskId: string }
  | {
      type: "engine_progress";
      engineId: string;
      engineName: string;
      clusterIndex: number;
      totalClusters: number;
      totalFiles?: number;
      paths: string[];
      taskId?: string;
      contextPaths?: string[];
      dependsOn?: string[];
      message: string;
    }
  | {
      type: "engine_finding";
      engineId: string;
      engineName: string;
      model: string;
      path: string;
      finding: ReviewHunkItem;
    }
  | {
      type: "engine_file_done";
      engineId: string;
      engineName: string;
      path: string;
      result: EngineReviewResult;
    }
  | {
      type: "engine_batch";
      engineId: string;
      engineName: string;
      model: string;
      items: ReviewHunkItem[];
      done: number;
      total: number;
      context?: EngineReviewContextMeta;
    }
  | {
      type: "engine_done";
      engineId: string;
      result?: EngineReviewResult;
      results?: EngineReviewResult[];
    }
  | { type: "engine_error"; engineId: string; engineName: string; error: string }
  | {
      type: "engine_skipped";
      engineId: string;
      engineName: string;
      reason: string;
      doneFiles?: number;
      totalFiles?: number;
    }
  | {
      type: "synthesis_awaiting_confirmation";
      synthesizerEngineId: string;
      synthesizerName: string;
      candidateFiles: number;
      failedEngines: Array<{
        engineId: string;
        engineName: string;
        error: string;
        doneFiles: number;
        totalFiles: number;
      }>;
      succeededEngines: Array<{
        engineId: string;
        engineName: string;
        doneFiles: number;
        totalFiles: number;
      }>;
    }
  | { type: "synthesis_cached"; path?: string; result: SynthesizedReviewResult }
  | {
      type: "synthesis_start";
      synthesizerEngineId: string;
      synthesizerName: string;
      totalFiles?: number;
      cachedFiles?: number;
      cleanFiles?: number;
    }
  | {
      type: "synthesis_file_done";
      path: string;
      result: SynthesizedReviewResult;
    }
  | {
      type: "synthesis_done";
      result?: SynthesizedReviewResult;
      results?: SynthesizedReviewResult[];
    }
  | { type: "synthesis_error"; error: string }
  | {
      type: "funnel_stage";
      stage: "l0" | "l1_start" | "l1_progress" | "l1_done" | "l2_start";
      totalFiles: number;
      l0Filtered: number;
      l1Filtered: number;
      deepCrFiles: number;
      l1Done?: number;
      l1Total?: number;
      l1BatchIndex?: number;
      l1TotalBatches?: number;
      l1RequestsDone?: number;
      l1RequestsTotal?: number;
      l1InFlight?: number;
      l1Concurrency?: number;
      l1EtaSeconds?: number;
      triages?: FileTriageEntry[];
      entries?: FileTriageEntry[];
      l1Status?: MrFunnelL1Status;
      l1ProviderName?: string;
      l1Model?: string;
      l1InputCount?: number;
      l1CachedCount?: number;
      l1AnalyzedCount?: number;
      l1Reason?: string;
      message?: string;
      providerId?: string;
      model?: string;
    }
  | {
      type: "reviews_pruned";
      removedPaths: string[];
      removedEngineIds: string[];
      clearedSynthesis: boolean;
    }
  | {
      type: "comments_synced";
      comments: MrReviewComment[];
      markdownPath?: string;
      prunedCommentIds: string[];
    }
  | {
      type: "cancelled";
      reason?: "deadline";
      reviewedCount: number;
      totalFiles: number;
      remainingCount: number;
      progress: MrReviewProgress | null;
    }
  | {
      type: "done";
      scope?: "file" | "mr";
      engines: EngineReviewResult[];
      synthesis: SynthesizedReviewResult | null;
      syntheses?: SynthesizedReviewResult[];
      skippedFiles?: string[];
      comments?: MrReviewComment[];
      markdownPath?: string;
      prunedCommentIds?: string[];
      reviewConfigSnapshot?: MrReviewConfigSnapshot;
      progress?: MrReviewProgress;
    };

export interface ReviewMrFileOptions {
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
  file: MrFileDiff;
  fingerprint: string;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  store?: MrStore;
  repoDir?: string;
  auth?: ResolvedHostAuth;
  sourceBranch?: string;
  targetBranch?: string;
  fetchRemoteBlob?: FetchRemoteBlobFn;
  engineIds?: string[];
  forceRefresh?: boolean;
  forceSynthesis?: boolean;
  roundRobinOffset?: number;
  signal?: AbortSignal;
  onEvent?: (event: ReviewStreamEvent) => void | Promise<void>;
  cliRunnerOverride?: CliRunnerOverride;
  fetchOverride?: ReviewFetchLike;
  env?: NodeJS.ProcessEnv;
}

export interface ReviewMrFileOutput {
  engines: EngineReviewResult[];
  synthesis: SynthesizedReviewResult | null;
  context?: EngineReviewContextMeta;
}

export interface ReviewMrOptions {
  riskReview?: boolean;
  riskBudget?: RiskBudget;
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
  title?: string;
  files: readonly MrFileDiff[];
  targetPaths?: string[];
  priorityPath?: string;
  reviewPlan?: ReviewPlan;
  skipTrivialMoves?: boolean;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  store?: MrStore;
  repoDir?: string;
  auth?: ResolvedHostAuth;
  sourceBranch?: string;
  targetBranch?: string;
  fetchRemoteBlob?: FetchRemoteBlobFn;
  engineIds?: string[];
  forceRefresh?: boolean;
  forceSynthesis?: boolean;
  synthesisOnly?: boolean;
  resume?: boolean;
  incremental?: boolean;
  retryPlanner?: boolean;
  retryEngineId?: string;
  registerEngineRetry?: (retry: ((engineId: string) => boolean) | null) => void;
  roundRobinOffset?: number;
  signal?: AbortSignal;
  onEvent?: (event: ReviewStreamEvent) => void | Promise<void>;
  cliRunnerOverride?: CliRunnerOverride;
  codeRabbitRunnerOverride?: (
    options: RunCodeRabbitMrReviewOptions,
  ) => Promise<EngineReviewResult[]>;
  fetchOverride?: ReviewFetchLike;
  env?: NodeJS.ProcessEnv;
}

export interface ReviewMrOutput {
  engines: Record<string, EngineReviewResult[]>;
  syntheses: SynthesizedReviewResult[];
  skippedFiles: string[];
}

export interface ReviewableMrFile {
  file: MrFileDiff;
  fingerprint: string;
  isLfs: boolean;
  annotatedPatch: string;
  patchBytes: number;
}

export interface HolisticCluster {
  files: ReviewableMrFile[];
  totalBytes: number;
  task?: ReviewTask;
}

export interface SynthesisHunkInput {
  hunk: number;
  header: string;
  diffSummary: string;
  findings: Array<{
    findingId?: string;
    engineId: string;
    engineName: string;
    model: string;
    side?: MrCommentSide;
    oldLine?: number;
    newLine?: number;
    endOldLine?: number;
    endNewLine?: number;
    codeSnippet?: string;
    title?: string;
    risk: ReviewRisk;
    reason: string;
    suggestion: string;
  }>;
}
