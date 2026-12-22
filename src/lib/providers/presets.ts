import type {
  ApiProviderConfig,
  ApiProviderPresetId,
  ApiProviderProtocol,
  Config,
} from "../config.js";
import type { ReviewFetchLike } from "../mr/engines.js";
import { maskSecret } from "../mr/secrets.js";
import { redactProxyCredentials } from "../proxy.js";

export type ProviderWorkMode =
  | "execution"
  | "implementation"
  | "investigation"
  | "review"
  | "triage";

export interface ApiProviderPresetMeta {
  preset: ApiProviderPresetId;
  label: string;
  protocol: ApiProviderProtocol;
  baseUrl: string;
  defaultModel: string;
  suggestedModels: string[];
  supportsBalance?: boolean;
  consoleUrl?: string;
}

export const API_PROVIDER_PRESETS: Record<ApiProviderPresetId, ApiProviderPresetMeta> = {
  deepseek: {
    preset: "deepseek",
    label: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
    supportsBalance: true,
    consoleUrl: "https://platform.deepseek.com/usage",
  },
  kimi: {
    preset: "kimi",
    label: "Kimi (Moonshot)",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-auto",
    suggestedModels: ["moonshot-v1-auto", "kimi-k2-0711-preview"],
    supportsBalance: true,
    consoleUrl: "https://platform.moonshot.cn/console/account",
  },
  mimo: {
    preset: "mimo",
    label: "Xiaomi MiMo",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    defaultModel: "mimo-v2-flash",
    suggestedModels: ["mimo-v2-flash"],
    supportsBalance: true,
    consoleUrl: "https://platform.xiaomimimo.com/console/plan-manage",
  },
  openai: {
    preset: "openai",
    label: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    suggestedModels: ["gpt-4.1-mini", "gpt-4.1", "o4-mini"],
    supportsBalance: false,
    consoleUrl: "https://platform.openai.com/settings/organization/billing/overview",
  },
  anthropic: {
    preset: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    suggestedModels: ["claude-sonnet-4-5", "claude-haiku-4-5"],
    supportsBalance: false,
    consoleUrl: "https://console.anthropic.com/settings/billing",
  },
  gemini: {
    preset: "gemini",
    label: "Gemini API",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    supportsBalance: false,
    consoleUrl: "https://aistudio.google.com/usage",
  },
  custom: {
    preset: "custom",
    label: "Custom",
    protocol: "openai-compatible",
    baseUrl: "",
    defaultModel: "",
    suggestedModels: [],
    supportsBalance: false,
  },
};

export interface ProviderSummary extends ApiProviderConfig {
  enabled: boolean;
  hasApiKey: boolean;
  apiKeyHint: string;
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
  label?: string;
  name?: string;
  usedPercent?: number;
  used?: number;
  limit?: number;
  remaining?: number;
  percentRemaining?: number;
  unit?: string;
  resetAt?: string;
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

export interface ProviderRequestOptions {
  config?: Config;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetchOverride?: ReviewFetchLike;
}

export interface ProviderConnectionTestResult {
  ok: boolean;
  latencyMs: number;
  modelsCount: number;
  models?: string[];
  error?: string;
}

export const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 15_000;

export function redactProviderSecret(text: string, apiKey?: string): string {
  const safe = redactProxyCredentials(text);
  const trimmedKey = apiKey?.trim();
  return trimmedKey ? safe.split(trimmedKey).join("***") : safe;
}

export function resolveProviderEndpointFields(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url">,
): { protocol: ApiProviderProtocol; baseUrl: string } {
  const presetMeta = API_PROVIDER_PRESETS[provider.preset];
  const protocol = provider.protocol || presetMeta?.protocol || "openai-compatible";
  const baseUrl = (provider.base_url || presetMeta?.baseUrl || "").trim().replace(/\/+$/, "");
  return { protocol, baseUrl };
}

export function extractUrlParts(rawUrl?: string): { host: string; pathname: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return { host: "", pathname: "" };
  try {
    const parsed = new URL(trimmed);
    return {
      host: parsed.hostname.toLowerCase(),
      pathname: parsed.pathname.toLowerCase(),
    };
  } catch {
    return { host: "", pathname: "" };
  }
}

export function extractUrlHost(rawUrl?: string): string {
  return extractUrlParts(rawUrl).host;
}

export function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const MIMO_TOKEN_PLAN_HOST_RE = /^token-plan-[a-z0-9-]+\.xiaomimimo\.com$/i;

export type BalanceProviderKind =
  | "deepseek"
  | "kimi"
  | "kimi-coding"
  | "mimo"
  | "mimo-token-plan";

export function detectBalanceProviderKind(
  provider: Partial<Pick<ApiProviderConfig, "preset" | "base_url">>,
): BalanceProviderKind | null {
  const { host, pathname } = extractUrlParts(provider.base_url);
  if (
    host &&
    (host === "api.kimi.com" || host === "api.kimi.ai") &&
    pathname.includes("/coding")
  ) {
    return "kimi-coding";
  }
  if (host && MIMO_TOKEN_PLAN_HOST_RE.test(host)) {
    return "mimo-token-plan";
  }
  if (provider.preset === "deepseek" || (host && hostMatchesDomain(host, "deepseek.com"))) {
    return "deepseek";
  }
  if (
    provider.preset === "kimi" ||
    (host && (hostMatchesDomain(host, "moonshot.cn") || hostMatchesDomain(host, "moonshot.ai")))
  ) {
    return "kimi";
  }
  if (provider.preset === "mimo" || (host && hostMatchesDomain(host, "xiaomimimo.com"))) {
    return "mimo";
  }
  return null;
}

/** Return whether a provider supports live API-key balance querying. */
export function providerSupportsBalance(
  provider: Partial<Pick<ApiProviderConfig, "preset" | "base_url">>,
): boolean {
  return detectBalanceProviderKind(provider) !== null;
}

/** Resolve the billing/usage console URL for a provider (including Moonshot .cn vs .ai and Kimi Coding). */
export function resolveProviderConsoleUrl(
  provider: Partial<Pick<ApiProviderConfig, "preset" | "base_url">>,
): string | undefined {
  const host = extractUrlHost(provider.base_url);
  const rawBase = typeof provider.base_url === "string" ? provider.base_url.toLowerCase() : "";
  if (rawBase.includes("/coding") || host.includes("kimi.com")) {
    return "https://www.kimi.com/code/console";
  }
  const kind = detectBalanceProviderKind(provider);
  if (kind === "deepseek") {
    return API_PROVIDER_PRESETS.deepseek.consoleUrl;
  }
  if (kind === "kimi" || kind === "kimi-coding") {
    return host && (hostMatchesDomain(host, "moonshot.ai") || host === "api.kimi.ai")
      ? "https://platform.moonshot.ai/console/account"
      : "https://platform.moonshot.cn/console/account";
  }
  if (kind === "mimo" || kind === "mimo-token-plan") {
    return API_PROVIDER_PRESETS.mimo.consoleUrl;
  }
  if (provider.preset && provider.preset in API_PROVIDER_PRESETS) {
    return API_PROVIDER_PRESETS[provider.preset].consoleUrl;
  }
  return undefined;
}

/** Return whether a global API provider is enabled (defaults to true when unset). */
export function isProviderEnabled(
  provider?: Pick<ApiProviderConfig, "enabled"> | null,
): boolean {
  return Boolean(provider && provider.enabled !== false);
}

export function summarizeProvider(
  provider: ApiProviderConfig,
  apiKey?: string | null,
): ProviderSummary {
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  const hasApiKey = Boolean(trimmedKey);
  const consoleUrl = resolveProviderConsoleUrl(provider);
  return {
    ...provider,
    enabled: isProviderEnabled(provider),
    ...(provider.proxy ? { proxy: { ...provider.proxy } } : {}),
    models: [...provider.models],
    execution_models: [...provider.execution_models],
    implementation_models: [...provider.implementation_models],
    investigation_models: [...provider.investigation_models],
    review_models: [...provider.review_models],
    triage_models: [...provider.triage_models],
    allowed_hosts: [...provider.allowed_hosts],
    hasApiKey,
    apiKeyHint: hasApiKey ? maskSecret(trimmedKey) : "",
    supportsBalance: providerSupportsBalance(provider),
    ...(consoleUrl ? { consoleUrl } : {}),
  };
}

/** Return the configured model pool for a single work mode (no cross-mode fallback). */
export function getProviderModelsForMode(
  provider: ApiProviderConfig,
  mode: ProviderWorkMode,
): string[] {
  switch (mode) {
    case "execution":
      return [...provider.execution_models];
    case "implementation":
      return [...provider.implementation_models];
    case "investigation":
      return [...provider.investigation_models];
    case "review":
      return [...provider.review_models];
    case "triage":
      return [...provider.triage_models];
  }
}

/**
 * Resolve the effective model for a provider in a specific work mode.
 * Never falls back across independent mode pools.
 */
export function resolveProviderModelForMode(
  provider: ApiProviderConfig,
  mode: ProviderWorkMode,
  override?: string,
): string | undefined {
  const cleanOverride = typeof override === "string" ? override.trim() : "";
  if (cleanOverride) {
    return cleanOverride;
  }
  const modeModels = getProviderModelsForMode(provider, mode);
  return modeModels[0];
}
