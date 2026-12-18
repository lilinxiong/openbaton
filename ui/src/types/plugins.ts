export interface CodeRabbitPluginConfig {
  enabled: boolean;
  disclaimer_accepted_at?: string;
  allowed_hosts: string[];
  batch_review?: boolean;
  batch_size?: number;
}

export interface PluginsConfig {
  coderabbit?: CodeRabbitPluginConfig;
}

export type PluginJobAction =
  | "install"
  | "update"
  | "uninstall"
  | "doctor"
  | "auth_login"
  | "auth_api_key"
  | "auth_logout";

export interface PluginJobState {
  id: string;
  pluginId: string;
  action: PluginJobAction;
  status: "running" | "succeeded" | "completed" | "failed";
  startedAt: string;
  finishedAt: string | null;
  exitCode?: number | null;
  logs: string[];
  message?: string;
  error?: string | null;
}

export type CodeRabbitInstallSource = "official-script" | "homebrew" | "path" | "none";

export interface CodeRabbitAuthStatus {
  authenticated: boolean;
  user?: string | null;
  currentOrg?: string | null;
  region?: string | null;
  provider?: string | null;
  error?: string | null;
}

export interface CodeRabbitPluginStatus {
  installed: boolean;
  binaryPath?: string | null;
  installSource: CodeRabbitInstallSource;
  version?: string | null;
  auth: CodeRabbitAuthStatus | null;
  config: CodeRabbitPluginConfig;
  doctor?: {
    ok: boolean;
    summary?: string;
    checkedAt?: string;
  } | null;
  job: PluginJobState | null;
}

export interface PluginsStatusResponse {
  ok?: boolean;
  thirdPartyDisclaimerAcceptedAt?: string | null;
  plugins: {
    coderabbit: CodeRabbitPluginStatus;
  };
}

export interface UpdateCodeRabbitAddHostRequest {
  host: string;
  confirmRiskAccepted: boolean;
  confirmHostMatch: string;
}

export interface UpdateCodeRabbitConfigRequest {
  enabled?: boolean;
  acceptDisclaimer?: boolean;
  addHost?: UpdateCodeRabbitAddHostRequest;
  removeHost?: string;
  batchReview?: boolean;
  batchSize?: number;
}

export interface CodeRabbitUsageIncludedReviews {
  state: string;
  repository?: string | null;
  remaining?: number | null;
  limit?: number | null;
  rollingWindowMs?: number | null;
  fullCapacityInMs?: number | null;
  reason?: string | null;
}

export interface CodeRabbitUsageBillingPeriod {
  state: string;
  reviewsCount?: number | null;
  reviewSpendingCap?: number | null;
  resetsAt?: string | null;
}

export interface CodeRabbitUsageResponse {
  ok: boolean;
  available: boolean;
  organization?: string | null;
  includedReviews?: CodeRabbitUsageIncludedReviews | null;
  billingPeriod?: CodeRabbitUsageBillingPeriod | null;
  error?: string | null;
}

export interface UpdateCodeRabbitConfigResponse {
  ok: boolean;
  plugin: CodeRabbitPluginStatus;
}

export interface RunCodeRabbitActionRequest {
  action: PluginJobAction;
  apiKey?: string;
  region?: "us" | "eu";
  purgeData?: boolean;
}

export interface StartPluginActionResponse {
  ok?: boolean;
  started: boolean;
  job: PluginJobState;
}

export interface PluginJobSseEvent {
  type: "started" | "log" | "done";
  pluginId?: string;
  job: PluginJobState;
  line?: string;
  stream?: "stdout" | "stderr" | "info";
  plugin?: CodeRabbitPluginStatus;
  timestamp?: string;
}
