import type { TokenSpeedSample, ToolActivity } from "../token-speed.js";
import type { Config } from "../../config.js";
import type { MrSecretsData, MrSecretsTarget } from "../secrets.js";
import type {
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCommentSide,
  MrLocalCliPreset,
  MrReviewEngineConfig,
  ReviewRisk,
  SynthesisVerdict,
} from "../types.js";

export const DEFAULT_ENGINE_TIMEOUT_MS = 90_000;
export const VERSION_PROBE_TIMEOUT_MS = 2_000;

export const MR_AUTH_ENV_KEYS = [
  "GITLAB_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "GLAB_TOKEN",
  "GITLAB_PRIVATE_TOKEN",
  "CI_JOB_TOKEN",
  "MR_GITLAB_TOKEN",
  "MR_GITHUB_TOKEN",
] as const;

export interface ApiEnginePresetMeta {
  preset: MrApiEnginePreset;
  label: string;
  protocol: MrApiEngineProtocol;
  baseUrl: string;
  defaultModel: string;
}

export const API_ENGINE_PRESETS: Record<MrApiEnginePreset, ApiEnginePresetMeta> = {
  deepseek: {
    preset: "deepseek",
    label: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
  },
  kimi: {
    preset: "kimi",
    label: "Kimi (Moonshot)",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-auto",
  },
  mimo: {
    preset: "mimo",
    label: "Xiaomi MiMo",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    defaultModel: "mimo-v2-flash",
  },
  gemini: {
    preset: "gemini",
    label: "Gemini API",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
  },
  openai: {
    preset: "openai",
    label: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
  },
  anthropic: {
    preset: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
  },
  custom: {
    preset: "custom",
    label: "Custom",
    protocol: "openai-compatible",
    baseUrl: "",
    defaultModel: "",
  },
};

export interface LocalCliPresetMeta {
  preset: MrLocalCliPreset;
  label: string;
  command: string;
  defaultModel: string;
  suggestedModels: string[];
  detectedAvailable: boolean;
}

export const LOCAL_CLI_PRESETS: Record<MrLocalCliPreset, LocalCliPresetMeta> = {
  "gemini-api": {
    preset: "gemini-api",
    label: "Gemini API CLI",
    command: "gemini-api",
    defaultModel: "gemini-4-hydrogen",
    suggestedModels: [
      "gemini-4-hydrogen",
      "gemini-4-neon",
      "gemini-4-carbon",
      "gemini-3.5-flash-lite",
    ],
    detectedAvailable: false,
  },
  custom: {
    preset: "custom",
    label: "Custom CLI / Skill",
    command: "",
    defaultModel: "",
    suggestedModels: [],
    detectedAvailable: false,
  },
};

export interface ResolvedReviewEngine extends MrReviewEngineConfig {
  candidateModels: string[];
  hasApiKey?: boolean;
  available: boolean;
  unavailableReason?: string;
  providerId?: string;
}

export interface CliRunRequest {
  cli: string;
  command: string;
  args: string[];
  stdin: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  disableTimeouts?: boolean;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  cwd?: string;
  onStdoutChunk?: (chunk: string) => void;
  onActivity?: () => void;
  signal?: AbortSignal;
  outputFile?: string;
  schemaFile?: string;
  model: string;
}

export interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  outputFileText?: string;
}

export type CliRunnerOverride = (req: CliRunRequest) => Promise<CliRunResult>;

export type ReviewFetchLike = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export interface InvokeReviewEngineOptions {
  riskToolBudget?: import("../reviewer/risk-contract.js").RiskToolBudget;
  baseSha?: string;
  headSha?: string;
  plainModelOnly?: boolean;
  /** Opt in only for the tool-free risk prefilter. */
  fastInitialPass?: boolean;
  /** Tool-free check of existing evidence before opening an agent session. */
  fastEvidencePass?: boolean;
  strictModel?: boolean;
  agentRunnerOverride?: import("../../agent/index.js").AgentRunner;
  engine: MrReviewEngineConfig | ResolvedReviewEngine;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
  systemPrompt: string;
  userPrompt: string;
  jsonSchema: Record<string, unknown>;
  timeoutMs?: number;
  disableTimeouts?: boolean;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  cwd?: string;
  repoDir?: string;
  canonicalUrl?: string;
  outputMode?: "json" | "ndjson";
  onTextChunk?: (chunk: string) => void;
  onAttemptStart?: () => void;
  onMeterText?: (chunk: string) => void;
  /** Exact primary paths eligible for agent review checkpoints. */
  reviewPaths?: readonly string[];
  reviewScope?: import("../../trace/review-title.js").ReviewTraceScope;
  reviewCallId?: string;
  parentTraceId?: string;
  onModelTrace?: (trace: import("../../trace/index.js").TraceRecorder) => void;
  onSdkTrace?: (traceId: string, runtime: string) => void;
  reviewStage?: "prefilter" | "planner" | "review" | "synthesis" | "reconcile";
  onToolActivity?: (activity: ToolActivity) => void;
  onProviderReady?: () => void;
  onTokenSpeed?: (sample: TokenSpeedSample) => void;
  onOutputUsage?: (outputTokens: number, reasoningTokens?: number) => void;
  onActivity?: () => void;
  onAgentActivity?: (phase: import("../../agent/types.js").AgentActivityPhase) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cliRunnerOverride?: CliRunnerOverride;
  fetchOverride?: ReviewFetchLike;
}

export interface InvokeReviewEngineResult {
  model: string;
  rawText: string;
  parsed: unknown;
}

export interface ParsedNdjsonFindingEvent {
  type: "finding";
  path?: string;
  hunk?: number;
  side?: MrCommentSide;
  oldLine?: number;
  newLine?: number;
  endOldLine?: number;
  endNewLine?: number;
  codeSnippet?: string;
  title?: string;
  risk?: ReviewRisk | string;
  reason?: string;
  suggestion?: string;
  verdict?: SynthesisVerdict;
  sourceEngines?: string[];
  originalRisk?: ReviewRisk;
  sourceFindingIds?: string[];
}

export interface ParsedNdjsonFileReviewedEvent {
  type: "file_reviewed";
  path: string;
  risk?: ReviewRisk | string;
  summary?: string;
}

export interface ParsedNdjsonSummaryEvent {
  type: "summary";
  summary: string;
  overallRisk?: ReviewRisk | string;
}

export type ParsedNdjsonStreamEvent =
  | ParsedNdjsonFindingEvent
  | ParsedNdjsonFileReviewedEvent
  | ParsedNdjsonSummaryEvent;
