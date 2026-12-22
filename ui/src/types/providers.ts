import type { CliProxySettings } from "./core";
import type { UpdateCodeRabbitAddHostRequest } from "./plugins";

export type ApiProviderProtocol = "openai-compatible" | "anthropic" | "gemini";

export type ApiProviderPresetId =
  | "deepseek"
  | "kimi"
  | "mimo"
  | "openai"
  | "anthropic"
  | "gemini"
  | "custom";

export type ApiProviderWorkMode =
  | "execution"
  | "implementation"
  | "investigation"
  | "review"
  | "triage";

export interface ApiProviderConfig {
  proxy?: CliProxySettings;
  id: string;
  name: string;
  preset: ApiProviderPresetId;
  protocol: ApiProviderProtocol;
  agent_runtime?: "codex" | "claude" | "google";
  anthropic_auth?: "x-api-key" | "bearer";
  base_url: string;
  max_concurrency?: number;
  models: string[];
  execution_models: string[];
  implementation_models: string[];
  investigation_models: string[];
  review_models: string[];
  triage_models: string[];
  disclaimer_accepted_at?: string;
  enabled?: boolean;
  mr_enabled?: boolean;
  allowed_hosts: string[];
}

export interface ApiProviderPreset {
  id: ApiProviderPresetId;
  preset?: ApiProviderPresetId;
  label: string;
  protocol: ApiProviderProtocol;
  base_url?: string;
  baseUrl?: string;
  defaultModel?: string;
  default_model?: string;
  defaultModels?: string[];
  default_models?: string[];
  defaultTriageModel?: string;
  default_triage_model?: string;
  supportsBalance?: boolean;
  consoleUrl?: string;
}

export interface ApiProviderStatus extends ApiProviderConfig {
  hasApiKey: boolean;
  apiKeyHint: string;
  maskedApiKey?: string;
  supportsBalance?: boolean;
  consoleUrl?: string;
}

export interface ProviderBalanceEntry {
  currency: string;
  totalBalance: string;
  grantedBalance?: string;
  toppedUpBalance?: string;
}

export interface ProviderQuotaWindow {
  name: string;
  usedPercent: number;
  used?: number;
  limit?: number;
  remaining?: number;
  unit?: string;
  resetsAt?: string;
}

export interface ProviderBalanceResult {
  ok: boolean;
  supported: boolean;
  isAvailable?: boolean;
  balances?: ProviderBalanceEntry[];
  planCode?: string;
  quotas?: ProviderQuotaWindow[];
  consoleUrl?: string;
  fetchedAt: string;
  latencyMs?: number;
  error?: string;
}

export interface FetchProviderBalanceRequest {
  proxy?: CliProxySettings;
  expected_proxy?: CliProxySettings | null;
  apiKey?: string;
  base_url?: string;
  protocol?: ApiProviderProtocol;
  preset?: ApiProviderPresetId;
}

export interface ProviderQuotaWindow {
  label: string;
  used?: number;
  remaining?: number;
  limit?: number;
  percentRemaining?: number;
  resetAt?: string;
}

export interface ProviderQuotaInfo {
  supported: boolean;
  ok: boolean;
  kind: "balance" | "usage" | "unsupported";
  summary: string;
  detail?: string;
  currency?: string;
  availableBalance?: number;
  windows?: ProviderQuotaWindow[];
  consoleUrl?: string;
  checkedAt: string;
  error?: string;
}

export interface ProviderQuotaResponse {
  ok: boolean;
  providerId: string;
  quota: ProviderQuotaInfo;
}

export interface ProvidersListResponse {
  ok?: boolean;
  thirdPartyDisclaimerAcceptedAt?: string | null;
  presets: ApiProviderPreset[] | Record<string, ApiProviderPreset>;
  providers: ApiProviderStatus[] | Record<string, ApiProviderStatus>;
}

export interface SaveProviderRequest {
  proxy?: CliProxySettings;
  expected_proxy?: CliProxySettings | null;
  name?: string;
  preset?: ApiProviderPresetId;
  protocol?: ApiProviderProtocol;
  agent_runtime?: ApiProviderConfig["agent_runtime"] | "";
  anthropic_auth?: ApiProviderConfig["anthropic_auth"];
  base_url?: string;
  max_concurrency?: number;
  models?: string[];
  execution_models?: string[];
  implementation_models?: string[];
  investigation_models?: string[];
  review_models?: string[];
  triage_models?: string[];
  acceptDisclaimer?: boolean;
  enabled?: boolean;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface SaveProviderResponse {
  ok: boolean;
  provider: ApiProviderStatus;
}

export interface FetchProviderModelsRequest {
  proxy?: CliProxySettings;
  expected_proxy?: CliProxySettings | null;
  save?: boolean;
  apiKey?: string;
  base_url?: string;
  protocol?: ApiProviderProtocol;
  agent_runtime?: ApiProviderConfig["agent_runtime"] | "";
  anthropic_auth?: ApiProviderConfig["anthropic_auth"];
}

export interface FetchProviderModelsResponse {
  ok: boolean;
  models: string[];
  latencyMs?: number;
  provider?: ApiProviderStatus;
  error?: string;
}

export interface TestProviderConnectionRequest {
  test_agent?: boolean;
  agent_model?: string;
  proxy?: CliProxySettings;
  expected_proxy?: CliProxySettings | null;
  apiKey?: string;
  base_url?: string;
  protocol?: ApiProviderProtocol;
  agent_runtime?: ApiProviderConfig["agent_runtime"] | "";
  anthropic_auth?: ApiProviderConfig["anthropic_auth"];
  model?: string;
}

export interface TestProviderConnectionResponse {
  message?: string;
  ok: boolean;
  latencyMs?: number;
  modelsCount?: number;
  models?: string[];
  balance?: ProviderBalanceResult;
  error?: string;
}

export interface UpdateProviderMrAccessRequest {
  mrEnabled?: boolean;
  acceptDisclaimer?: boolean;
  addHost?: UpdateCodeRabbitAddHostRequest;
  removeHost?: string;
  importFromCodeRabbit?: {
    confirmRiskAccepted: boolean;
    hosts?: string[];
  };
}

export interface UpdateProviderMrAccessResponse {
  ok: boolean;
  provider: ApiProviderStatus;
}
