import type {
  EngineReviewContextMeta,
  EngineReviewResult,
  FileTriageEntry,
  MrAuthRequiredErrorPayload,
  MrFileDiff,
  MrLoadMeta,
  MrLoadResponse,
  MrLoadStage,
  MrReadFileEntry,
  MrReviewComment,
  MrReviewConfigSnapshot,
  MrReviewProgress,
  ReviewHunkItem,
  SynthesizedReviewResult,
} from "./mr";

export interface ToolActivity {
  count: number;
  elapsedMs: number;
  active: Array<{ id: string; name: string; startedAt: number }>;
  last?: { name: string; durationMs: number; failed: boolean };
}

export interface TokenSpeedEvent {
  type: "token_speed";
  stage: "prefilter" | "review" | "synthesis" | "reconcile";
  engineId: string;
  callId: string;
  traceId?: string;
  taskTitle?: string;
  reviewScope?: { path?: string; count?: number; batch?: number; batches?: number };
  agentPhase?: "reasoning" | "generating";
  outputTokens?: number;
  reasoningTokens?: number;
  outputTokensPerSecond: number | null;
  outputSpeedEstimated: boolean;
  done: boolean;
  tools?: ToolActivity;
}

export type MrLoadStreamEvent =
  | TokenSpeedEvent
  | { type: "ping" }
  | { type: "engine_retry"; engineId: string }
  | { type: "l2_plan"; totalFiles: number; reusedFiles: number; reviewFiles: number; engines: Record<string, { reusedFiles: number; reviewFiles: number }> }
  | {
      type: "progress";
      stage: MrLoadStage;
      message: string;
      loadedCount?: number;
      totalCount?: number;
    }
  | {
      type: "meta";
      meta: MrLoadMeta;
      markdownPath?: string;
      state: {
        readFiles: MrReadFileEntry[];
        comments?: MrReviewComment[];
      };
    }
  | {
      type: "files_chunk";
      files: MrFileDiff[];
      fingerprints: Record<string, string>;
      loadedCount: number;
      totalCount?: number;
    }
  | {
      type: "done";
      data: MrLoadResponse;
    }
  | ({ type: "auth_required" } & MrAuthRequiredErrorPayload)
  | { type: "error"; error: string };

export type MrFunnelL1Status = "running" | "completed" | "skipped" | "disabled" | "error";

export interface SynthesisConfirmationSucceededEngine {
  engineId: string;
  engineName: string;
  doneFiles: number;
  totalFiles: number;
}

export interface SynthesisConfirmationFailedEngine {
  engineId: string;
  engineName: string;
  error: string;
  doneFiles: number;
  totalFiles: number;
}

export interface ReviewPlan {
  inputHash: string;
  tasks: Array<{
    id: string;
    title: string;
    priority: number;
    primaryPaths: string[];
    contextPaths: string[];
    dependsOn: string[];
    reason: string;
    estimatedTokens: number;
  }>;
}

export interface RiskProgress {
  type: "risk_progress";
  phase: "initial" | "verify" | "synthesis";
  startedAt: number;
  deadlineAt: number;
  reviewUntil: number;
  completed: number;
  total: number;
  engineId?: string;
  pending?: number;
}

export type ReviewStreamEvent =
  | RiskProgress
  | TokenSpeedEvent
  | { type: "planner_start"; traceId?: string; totalFiles: number; providerId: string; model: string }
  | { type: "planner_activity"; phase?: "waiting" | "reasoning" | "generating" | "validating"; outputTokens?: number; reasoningTokens?: number; outputChars?: number; outputTokensPerSecond?: number | null; outputSpeedEstimated?: boolean; lastResponseAt?: number; tools?: ToolActivity }
  | { type: "planner_done"; traceId?: string; plan: ReviewPlan }
  | { type: "planner_error"; traceId?: string; error: string }
  | { type: "synthesis_task"; taskId: string; paths: string[]; contextPaths: string[]; dependsOn: string[] }
  | { type: "ping" }
  | { type: "engine_retry"; engineId: string }
  | { type: "l2_plan"; totalFiles: number; reusedFiles: number; reviewFiles: number; engines: Record<string, { reusedFiles: number; reviewFiles: number }> }
  | {
      type: "funnel_stage";
      stage: "l0" | "l1_start" | "l1_progress" | "l1_done" | "l2_start";
      totalFiles: number;
      l0Filtered: number;
      l1Filtered: number;
      deepCrFiles: number;
      triages?: FileTriageEntry[];
      entries?: FileTriageEntry[];
      message?: string;
      providerId?: string;
      model?: string;
      l1Status?: MrFunnelL1Status;
      l1ProviderName?: string;
      l1Model?: string;
      l1InputCount?: number;
      l1CachedCount?: number;
      l1AnalyzedCount?: number;
      l1Done?: number;
      l1Total?: number;
      l1BatchIndex?: number;
      l1TotalBatches?: number;
      l1RequestsDone?: number;
      l1RequestsTotal?: number;
      l1InFlight?: number;
      l1Concurrency?: number;
      l1EtaSeconds?: number;
      l1Reason?: string;
    }
  | {
      type: "engine_start";
      engineId: string;
      engineName: string;
      model: string;
      totalFiles?: number;
      fileCount?: number;
    }
  | { type: "engine_task_done"; engineId: string; taskId: string }
  | {
      type: "engine_progress";
      taskId?: string;
      contextPaths?: string[];
      dependsOn?: string[];
      engineId: string;
      engineName?: string;
      model?: string;
      path?: string;
      currentPath?: string;
      paths?: string[];
      clusterIndex?: number;
      totalClusters?: number;
      done?: number;
      total?: number;
      findingsCount?: number;
      message?: string;
    }
  | {
      type: "engine_finding";
      engineId: string;
      engineName?: string;
      model?: string;
      path: string;
      finding?: ReviewHunkItem;
      item?: ReviewHunkItem;
    }
  | {
      type: "engine_file_done";
      engineId: string;
      engineName?: string;
      model?: string;
      path: string;
      result: EngineReviewResult;
    }
  | { type: "engine_cached"; engineId: string; path?: string; result: EngineReviewResult }
  | {
      type: "engine_batch";
      engineId: string;
      engineName: string;
      model: string;
      path?: string;
      items: ReviewHunkItem[];
      done: number;
      total: number;
      context?: EngineReviewContextMeta;
    }
  | {
      type: "engine_done";
      engineId: string;
      engineName?: string;
      model?: string;
      path?: string;
      result?: EngineReviewResult;
      findingsCount?: number;
    }
  | { type: "engine_error"; engineId: string; engineName: string; path?: string; error: string }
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
      failedEngines: SynthesisConfirmationFailedEngine[];
      succeededEngines: SynthesisConfirmationSucceededEngine[];
    }
  | { type: "synthesis_cached"; path?: string; result: SynthesizedReviewResult }
  | {
      type: "synthesis_start";
      synthesizerEngineId: string;
      synthesizerName: string;
      path?: string;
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
      path?: string;
      result?: SynthesizedReviewResult;
      summary?: string;
    }
  | { type: "synthesis_error"; path?: string; error: string }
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
      type: "done";
      scope?: "file" | "mr";
      engines?: EngineReviewResult[];
      synthesis?: SynthesizedReviewResult | null;
      syntheses?: SynthesizedReviewResult[];
      skippedFiles?: string[];
      summary?: string;
      reviewedFiles?: number;
      totalFiles?: number;
      progress?: MrReviewProgress | null;
      comments?: MrReviewComment[];
      markdownPath?: string;
      prunedCommentIds?: string[];
      reviewConfigSnapshot?: MrReviewConfigSnapshot;
      byPath?: Record<
        string,
        {
          engines?: EngineReviewResult[];
          synthesis?: SynthesizedReviewResult | null;
        }
      >;
    }
  | {
      type: "cancelled";
      reason?: "deadline";
      reviewedCount: number;
      totalFiles: number;
      remainingCount: number;
      progress?: MrReviewProgress | null;
    }
  | { type: "error"; error: string };
