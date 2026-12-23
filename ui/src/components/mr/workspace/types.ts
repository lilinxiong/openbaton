import type {
  MrAuthRequiredErrorPayload,
  MrFunnelL1Status,
  MrLoadStage,
  MrReviewConfigSnapshot,
  SynthesisConfirmationFailedEngine,
  SynthesisConfirmationSucceededEngine,
  TranslateFn,
} from "../../../types";
import type { FunnelStageFilter } from "../FileTreeSidebar";

export type MrSubView = "review" | "settings";
export type FunnelInspectorTab = FunnelStageFilter | "planner" | "synthesis";

export interface MrWorkspaceProps {
  token: string;
  initialMrUrl?: string;
  mainSidebarCollapsed: boolean;
  isTabActive?: boolean;
  t: TranslateFn;
  onToggleMainSidebar: () => void;
  onHydrateMainSidebarCollapsed?: (collapsed: boolean) => void;
  onConfigInitialized?: () => void;
  onOpenPlugins?: () => void;
  onOpenProviders?: () => void;
  openSettingsSignal?: number;
}

export interface MrFunnelProgress {
  stage: "l0" | "l1_start" | "l1_progress" | "l1_done" | "l2_start";
  totalFiles: number;
  l0Filtered: number;
  l1Filtered: number;
  deepCrFiles: number;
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

export interface PendingAuthRetry {
  auth: MrAuthRequiredErrorPayload;
  retry: () => Promise<void>;
}

export interface MrEngineRiskCounts {
  high: number;
  medium: number;
  low: number;
  unknown?: number;
}

export interface MrSessionEngineProgress {
  engineId: string;
  engineName: string;
  model?: string;
  status: "pending" | "running" | "done" | "error" | "cancelled" | "skipped";
  findingsCount: number;
  riskCounts?: MrEngineRiskCounts;
  currentPath?: string;
  doneFiles?: number;
  totalFiles?: number;
  reusedFiles?: number;
  roundReviewedFiles?: number;
  roundTotalFiles?: number;
  clusterIndex?: number;
  totalClusters?: number;
  message?: string;
  error?: string;
  retryPending?: boolean;
  retryError?: string;
}

export interface SynthesisPendingConfirmation {
  synthesizerEngineId: string;
  synthesizerName: string;
  candidateFiles: number;
  failedEngines: SynthesisConfirmationFailedEngine[];
  succeededEngines: SynthesisConfirmationSucceededEngine[];
  modalDismissed?: boolean;
}

export interface MrReviewSessionState {
  riskReview?: true;
  riskProgress?: import("../../../types/mr-stream.js").RiskProgress;
  reviewId?: string;
  headSha?: string;
  scope: "mr" | "file";
  currentFilePath?: string;
  running: boolean;
  paused: boolean;
  cancelled?: boolean;
  isIncremental?: boolean;
  startedWithConfigSnapshot?: MrReviewConfigSnapshot | null;
  engines: Record<string, MrSessionEngineProgress>;
  synthesizing: {
    engineId: string;
    engineName: string;
    currentPath?: string;
    doneFiles?: number;
    totalFiles?: number;
    cachedFiles?: number;
    cleanFiles?: number;
  } | null;
  l2Plan?: { totalFiles: number; reusedFiles: number; reviewFiles: number };
  synthesisReuseCount?: number;
  synthesisNewCount?: number;
  synthesisError: string | null;
  synthesisPendingConfirmation?: SynthesisPendingConfirmation | null;
  summary?: string;
  reviewedFiles: number;
  totalFiles: number;
  streamError: string | null;
}

export interface MrLoadProgressState {
  stage: MrLoadStage;
  message: string;
  loadedCount?: number;
  totalCount?: number;
}

export interface MrResolvedL1Diagnostics {
  status: MrFunnelL1Status | "idle";
  providerName: string;
  model: string;
  inputCount?: number;
  cachedCount?: number;
  analyzedCount?: number;
  done?: number;
  total?: number;
  batchIndex?: number;
  totalBatches?: number;
  requestsDone?: number;
  requestsTotal?: number;
  inFlight?: number;
  concurrency?: number;
  etaSeconds?: number;
  reason: string;
}
