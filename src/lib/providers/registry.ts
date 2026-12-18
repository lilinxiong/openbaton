import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { isRecord } from "../../types.js";
import {
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type ApiProviderConfig,
  type ApiProviderPresetId,
  type ApiProviderProtocol,
  type Config,
} from "../config.js";
import { normalizeGitRemoteUrl } from "../mr/git-diff.js";
import { httpJsonRequest, type ReviewFetchLike } from "../mr/engines.js";
import { maskSecret } from "../mr/secrets.js";
import { redactProxyCredentials, resolveEffectiveProxyFromParts } from "../proxy.js";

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

const DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS = 15_000;

function redactProviderSecret(text: string, apiKey?: string): string {
  const safe = redactProxyCredentials(text);
  const trimmedKey = apiKey?.trim();
  return trimmedKey ? safe.split(trimmedKey).join("***") : safe;
}

function resolveProviderEndpointFields(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url">,
): { protocol: ApiProviderProtocol; baseUrl: string } {
  const presetMeta = API_PROVIDER_PRESETS[provider.preset];
  const protocol = provider.protocol || presetMeta?.protocol || "openai-compatible";
  const baseUrl = (provider.base_url || presetMeta?.baseUrl || "").trim().replace(/\/+$/, "");
  return { protocol, baseUrl };
}

function extractModelsFromPayload(
  protocol: ApiProviderProtocol,
  payload: unknown,
): string[] {
  if (!isRecord(payload)) {
    throw new Error("Provider /models returned invalid JSON object");
  }

  const rawList: unknown[] =
    Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : [];

  const seen = new Set<string>();
  const out: string[] = [];

  const pushModel = (rawId: unknown) => {
    if (typeof rawId !== "string") return;
    let id = rawId.trim();
    if (protocol === "gemini" && id.startsWith("models/")) {
      id = id.slice("models/".length).trim();
    }
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };

  for (const entry of rawList) {
    if (typeof entry === "string") {
      pushModel(entry);
    } else if (isRecord(entry)) {
      if (protocol === "gemini") {
        pushModel(entry.id ?? entry.name);
      } else {
        pushModel(entry.id ?? entry.name);
      }
    }
  }

  out.sort((a, b) => a.localeCompare(b));
  return out;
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

/**
 * Fetch available model IDs from a provider's live `/models` endpoint.
 */
export async function fetchProviderModels(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url">,
  apiKey: string,
  opts: ProviderRequestOptions = {},
): Promise<string[]> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    throw new Error(`Missing API key for provider "${provider.id}"`);
  }
  const { protocol, baseUrl } = resolveProviderEndpointFields(provider);
  if (!baseUrl) {
    throw new Error(`Missing base_url for provider "${provider.id}"`);
  }

  let headers: Record<string, string>;
  if (protocol === "gemini") {
    headers = {
      Accept: "application/json",
      "x-goog-api-key": cleanKey,
    };
  } else if (protocol === "anthropic") {
    headers = {
      Accept: "application/json",
      "x-api-key": cleanKey,
      "anthropic-version": "2023-06-01",
    };
  } else {
    headers = {
      Accept: "application/json",
      Authorization: `Bearer ${cleanKey}`,
    };
  }

  const url = `${baseUrl}/models`;
  const effectiveProxy = resolveEffectiveProxyFromParts(opts.config?.proxy, undefined);
  const { status, text } = await httpJsonRequest({
    method: "GET",
    url,
    headers,
    effectiveProxy,
    baseEnv: opts.env ?? process.env,
    timeoutMs: opts.timeoutMs ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
    signal: opts.signal,
    fetchOverride: opts.fetchOverride,
  });

  if (status < 200 || status >= 300) {
    const snippet = redactProviderSecret(text.trim().slice(0, 400), cleanKey);
    throw new Error(
      `Provider "${provider.id}" (${protocol}) HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `Provider "${provider.id}" returned non-JSON /models response: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  return extractModelsFromPayload(protocol, parsed);
}

/**
 * Probe connectivity and credentials for a provider via its `/models` endpoint.
 */
export async function testProviderConnection(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url">,
  apiKey: string,
  opts: ProviderRequestOptions = {},
): Promise<ProviderConnectionTestResult> {
  const startMs = Date.now();
  try {
    const models = await fetchProviderModels(provider, apiKey, opts);
    return {
      ok: true,
      latencyMs: Date.now() - startMs,
      modelsCount: models.length,
      models,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      latencyMs: Date.now() - startMs,
      modelsCount: 0,
      error: redactProviderSecret(rawMsg, apiKey),
    };
  }
}

function extractUrlParts(rawUrl?: string): { host: string; pathname: string } {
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

function extractUrlHost(rawUrl?: string): string {
  return extractUrlParts(rawUrl).host;
}

function hostMatchesDomain(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

const MIMO_TOKEN_PLAN_HOST_RE = /^token-plan-[a-z0-9-]+\.xiaomimimo\.com$/i;

type BalanceProviderKind =
  | "deepseek"
  | "kimi"
  | "kimi-coding"
  | "mimo"
  | "mimo-token-plan";

function detectBalanceProviderKind(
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

function formatBalanceNumber(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw.toFixed(2);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n.toFixed(2) : trimmed;
  }
  return undefined;
}

function normalizeUtcTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)) {
    return `${trimmed.replace(" ", "T")}Z`;
  }
  return trimmed;
}

function computeUsedPercent(used: number, limit: number): number {
  if (!Number.isFinite(limit) || limit <= 0) return 0;
  if (!Number.isFinite(used) || used <= 0) return 0;
  return Math.min(100, Math.round((used / limit) * 1000) / 10);
}

function formatKimiWindowName(windowObj: unknown): string {
  if (!isRecord(windowObj)) return "Limit";
  const duration = Number(windowObj.duration);
  const unit = typeof windowObj.timeUnit === "string" ? windowObj.timeUnit : "";
  if (!Number.isFinite(duration) || duration <= 0) return "Limit";
  if (unit.includes("MINUTE")) {
    if (duration % 60 === 0) {
      const hrs = duration / 60;
      return `${hrs} ${hrs === 1 ? "hour" : "hours"}`;
    }
    return `${duration} ${duration === 1 ? "minute" : "minutes"}`;
  }
  if (unit.includes("HOUR")) {
    return `${duration} ${duration === 1 ? "hour" : "hours"}`;
  }
  if (unit.includes("DAY")) {
    return `${duration} ${duration === 1 ? "day" : "days"}`;
  }
  return `${duration}`;
}

function buildKimiQuotaFromDetail(name: string, detail: Record<string, unknown>): ProviderQuotaWindow {
  const limitNum = Number(detail.limit);
  const hasLimit = Number.isFinite(limitNum) && limitNum > 0;
  const rawUsed = detail.used != null ? Number(detail.used) : NaN;
  const rawRemaining = detail.remaining != null ? Number(detail.remaining) : NaN;
  const used = Number.isFinite(rawUsed)
    ? Math.max(0, rawUsed)
    : hasLimit && Number.isFinite(rawRemaining)
      ? Math.max(0, limitNum - rawRemaining)
      : 0;
  const remaining = Number.isFinite(rawRemaining)
    ? Math.max(0, rawRemaining)
    : hasLimit
      ? Math.max(0, limitNum - used)
      : undefined;
  const resetsAt = normalizeUtcTimestamp(detail.resetTime ?? detail.reset_time ?? detail.resetAt);
  return {
    name,
    usedPercent: hasLimit ? computeUsedPercent(used, limitNum) : 0,
    used,
    ...(hasLimit ? { limit: limitNum } : {}),
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

export interface FetchProviderBalanceOptions extends ProviderRequestOptions {
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url">;
  apiKey: string;
}

/**
 * Query live account balance for supported providers (DeepSeek, Kimi/Moonshot).
 * Unsupported providers return `{ ok: true, supported: false, consoleUrl, fetchedAt }`
 * without making any outbound HTTP requests.
 */
export async function fetchProviderBalance(
  options: FetchProviderBalanceOptions,
): Promise<ProviderBalanceResult> {
  const { provider, apiKey } = options;
  const startMs = Date.now();
  const fetchedAt = new Date().toISOString();
  const consoleUrl = resolveProviderConsoleUrl(provider);
  const kind = detectBalanceProviderKind(provider);

  if (!kind) {
    return {
      ok: true,
      supported: false,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
    };
  }

  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";
  if (!cleanKey) {
    return {
      ok: false,
      supported: true,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      error: "API key is not configured",
    };
  }

  const { baseUrl } = resolveProviderEndpointFields(provider);
  if (!baseUrl) {
    return {
      ok: false,
      supported: true,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      error: `Missing base_url for provider "${provider.id}"`,
    };
  }

  const cleanBase = baseUrl.replace(/\/+$/, "");
  let url: string;
  if (kind === "deepseek") {
    url = `${cleanBase.replace(/\/v1$/i, "")}/user/balance`;
  } else if (kind === "kimi") {
    url = /\/v1$/i.test(cleanBase)
      ? `${cleanBase}/users/me/balance`
      : `${cleanBase}/v1/users/me/balance`;
  } else if (kind === "kimi-coding") {
    url = /\/coding$/i.test(cleanBase) ? `${cleanBase}/v1/usages` : `${cleanBase}/usages`;
  } else if (kind === "mimo-token-plan") {
    const host = extractUrlHost(cleanBase);
    url = `https://${host}/v1/platform/token_plan`;
  } else {
    const host = extractUrlHost(cleanBase) || "api.xiaomimimo.com";
    url = `https://${host}/v1/platform/balance`;
  }

  const effectiveProxy = resolveEffectiveProxyFromParts(options.config?.proxy, undefined);

  try {
    const { status, text } = await httpJsonRequest({
      method: "GET",
      url,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${cleanKey}`,
      },
      effectiveProxy,
      baseEnv: options.env ?? process.env,
      timeoutMs: options.timeoutMs ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
      signal: options.signal,
      fetchOverride: options.fetchOverride,
    });

    if (status < 200 || status >= 300) {
      const snippet = redactProviderSecret(text.trim().slice(0, 400), cleanKey);
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" balance HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" returned non-JSON balance response: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }

    if (!isRecord(parsed)) {
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" balance response is not a JSON object`,
      };
    }

    if (kind === "deepseek") {
      const rawInfos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
      const balances: ProviderBalanceEntry[] = [];
      for (const info of rawInfos) {
        if (!isRecord(info)) continue;
        const currency = typeof info.currency === "string" ? info.currency.trim() : "";
        const totalBalance = formatBalanceNumber(info.total_balance);
        if (!currency || totalBalance === undefined) continue;
        const grantedBalance = formatBalanceNumber(info.granted_balance);
        const toppedUpBalance = formatBalanceNumber(info.topped_up_balance);
        balances.push({
          currency,
          totalBalance,
          ...(grantedBalance !== undefined ? { grantedBalance } : {}),
          ...(toppedUpBalance !== undefined ? { toppedUpBalance } : {}),
        });
      }
      return {
        ok: true,
        supported: true,
        isAvailable: Boolean(parsed.is_available),
        balances,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    if (kind === "mimo-token-plan") {
      const quota = isRecord(parsed.quota) ? parsed.quota : null;
      if (!quota) {
        return {
          ok: false,
          supported: true,
          ...(consoleUrl ? { consoleUrl } : {}),
          fetchedAt,
          latencyMs: Date.now() - startMs,
          error: `Provider "${provider.id}" token_plan response missing quota object`,
        };
      }
      const period = isRecord(parsed.period) ? parsed.period : null;
      const resetsAt = normalizeUtcTimestamp(period?.end_at);
      const rawUsed = Number(quota.used_credits);
      const used = Number.isFinite(rawUsed) ? Math.max(0, rawUsed) : 0;
      const rawLimit = Number(quota.total_credits);
      const limit = Number.isFinite(rawLimit) ? Math.max(0, rawLimit) : 0;
      const rawRemaining =
        quota.remaining_credits != null ? Number(quota.remaining_credits) : Math.max(0, limit - used);
      const remaining = Number.isFinite(rawRemaining) ? Math.max(0, rawRemaining) : Math.max(0, limit - used);
      const usedPercent = computeUsedPercent(used, limit);
      const planCode =
        typeof parsed.plan_code === "string" && parsed.plan_code.trim()
          ? parsed.plan_code.trim()
          : undefined;

      return {
        ok: true,
        supported: true,
        isAvailable: remaining > 0,
        ...(planCode ? { planCode } : {}),
        quotas: [
          {
            name: "Credits",
            usedPercent,
            used,
            limit,
            remaining,
            unit: "credits",
            ...(resetsAt ? { resetsAt } : {}),
          },
        ],
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    if (kind === "mimo") {
      const rawInfos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
      const balances: ProviderBalanceEntry[] = [];
      for (const info of rawInfos) {
        if (!isRecord(info)) continue;
        const currency = typeof info.currency === "string" ? info.currency.trim() : "";
        const totalBalance = formatBalanceNumber(info.total_available);
        if (!currency || totalBalance === undefined) continue;
        balances.push({
          currency,
          totalBalance,
        });
      }
      return {
        ok: true,
        supported: true,
        isAvailable: balances.some((b) => Number(b.totalBalance) > 0),
        balances,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    if (kind === "kimi-coding") {
      const quotas: ProviderQuotaWindow[] = [];
      const seenNames = new Set<string>();
      const pushQuota = (q: ProviderQuotaWindow) => {
        const key = q.name.trim().toLowerCase();
        if (seenNames.has(key)) return;
        seenNames.add(key);
        quotas.push(q);
      };
      if (isRecord(parsed.usage)) {
        pushQuota(buildKimiQuotaFromDetail("7 days", parsed.usage));
      }
      if (Array.isArray(parsed.limits)) {
        for (const item of parsed.limits) {
          if (!isRecord(item) || !isRecord(item.detail)) continue;
          const label = formatKimiWindowName(item.window);
          pushQuota(buildKimiQuotaFromDetail(label, item.detail));
        }
      }
      if (isRecord(parsed.usages)) {
        const usageKeyMap: ReadonlyArray<[string, string]> = [
          ["limit_5h", "5 hours"],
          ["limit_7d", "7 days"],
          ["limit_month_total", "Month"],
          ["limit_month_code", "Month (Code)"],
        ];
        for (const [key, label] of usageKeyMap) {
          const entry = parsed.usages[key];
          if (!isRecord(entry)) continue;
          const rawRatio = Number(entry.used_ratio ?? entry.usedRatio);
          if (!Number.isFinite(rawRatio)) continue;
          const pct =
            rawRatio <= 1
              ? Math.min(100, Math.round(rawRatio * 1000) / 10)
              : Math.min(100, Math.round(rawRatio * 10) / 10);
          const resetsAt = normalizeUtcTimestamp(entry.reset_time ?? entry.resetTime ?? entry.resetAt);
          pushQuota({
            name: label,
            usedPercent: Math.max(0, pct),
            ...(resetsAt ? { resetsAt } : {}),
          });
        }
      }
      return {
        ok: true,
        supported: true,
        isAvailable: quotas.every((q) => q.usedPercent < 100),
        quotas,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
      };
    }

    // Kimi / Moonshot pay-as-you-go
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (!data) {
      return {
        ok: false,
        supported: true,
        ...(consoleUrl ? { consoleUrl } : {}),
        fetchedAt,
        latencyMs: Date.now() - startMs,
        error: `Provider "${provider.id}" balance response missing data object`,
      };
    }

    const host = extractUrlHost(cleanBase);
    const currency = host && hostMatchesDomain(host, "moonshot.ai") ? "USD" : "CNY";
    const availableNum = Number(data.available_balance);
    const totalBalance = formatBalanceNumber(data.available_balance) ?? "0.00";
    const grantedBalance = formatBalanceNumber(data.voucher_balance);
    const toppedUpBalance = formatBalanceNumber(data.cash_balance);

    return {
      ok: true,
      supported: true,
      isAvailable: Number.isFinite(availableNum) && availableNum > 0,
      balances: [
        {
          currency,
          totalBalance,
          ...(grantedBalance !== undefined ? { grantedBalance } : {}),
          ...(toppedUpBalance !== undefined ? { toppedUpBalance } : {}),
        },
      ],
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      latencyMs: Date.now() - startMs,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      supported: true,
      ...(consoleUrl ? { consoleUrl } : {}),
      fetchedAt,
      latencyMs: Date.now() - startMs,
      error: redactProviderSecret(rawMsg, cleanKey),
    };
  }
}

const DEFAULT_QUOTA_REQUEST_TIMEOUT_MS = 12_000;
const MIMO_CONSOLE_URL = "https://platform.xiaomimimo.com/console/plan-manage";

function toFiniteQuotaNumber(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function formatQuotaCurrency(currency: string, amount: number): string {
  const upper = currency.trim().toUpperCase();
  const formatted = amount.toFixed(2);
  if (upper === "CNY" || upper === "RMB") return `¥${formatted}`;
  if (upper === "USD") return `$${formatted}`;
  return `${formatted} ${upper}`;
}

function computePercentRemaining(remaining?: number, used?: number, limit?: number): number | undefined {
  if (limit === undefined || limit <= 0) return undefined;
  const effRemaining =
    remaining !== undefined ? remaining : used !== undefined ? Math.max(0, limit - used) : undefined;
  if (effRemaining === undefined) return undefined;
  return Math.max(0, Math.min(100, Math.round((effRemaining / limit) * 100)));
}

function formatRollingWindowLabel(durationMinutes?: number, fallback?: string): string {
  if (durationMinutes !== undefined && durationMinutes > 0) {
    if (durationMinutes >= 60 && durationMinutes % 60 === 0) {
      return `${durationMinutes / 60}h`;
    }
    return `${durationMinutes}m`;
  }
  return fallback?.trim() || "Window";
}

type QuotaProviderKind = "deepseek" | "kimi-coding" | "kimi-standard" | "mimo" | "unsupported";

function detectQuotaProviderKind(
  provider: Partial<Pick<ApiProviderConfig, "preset" | "base_url">>,
): QuotaProviderKind {
  const rawBase = typeof provider.base_url === "string" ? provider.base_url.trim().toLowerCase() : "";
  const host = extractUrlHost(provider.base_url);
  if (provider.preset === "deepseek" || host.includes("deepseek")) {
    return "deepseek";
  }
  if (rawBase.includes("/coding") || host.includes("kimi.com")) {
    return "kimi-coding";
  }
  if (provider.preset === "kimi" || host.includes("moonshot")) {
    return "kimi-standard";
  }
  if (provider.preset === "mimo" || host.includes("xiaomimimo")) {
    return "mimo";
  }
  return "unsupported";
}

/**
 * Query live quota, usage windows, or account balance for supported providers
 * (DeepSeek, Kimi Coding, Moonshot Standard, and best-effort Xiaomi MiMo).
 * Unsupported providers and MiMo console-only responses return cleanly without errors.
 */
export async function fetchProviderQuota(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url">,
  apiKey: string,
  opts: ProviderRequestOptions = {},
): Promise<ProviderQuotaInfo> {
  const checkedAt = new Date().toISOString();
  const consoleUrl = resolveProviderConsoleUrl(provider);
  const kind = detectQuotaProviderKind(provider);
  const cleanKey = typeof apiKey === "string" ? apiKey.trim() : "";

  if (!cleanKey) {
    return {
      supported: false,
      ok: false,
      kind: "unsupported",
      summary: "No API key",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
    };
  }

  if (kind === "unsupported") {
    return {
      supported: false,
      ok: true,
      kind: "unsupported",
      summary: "N/A",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
    };
  }

  const { baseUrl } = resolveProviderEndpointFields(provider);
  if (!baseUrl) {
    if (kind === "mimo") {
      return {
        supported: false,
        ok: true,
        kind: "unsupported",
        summary: "Console only",
        consoleUrl: consoleUrl || MIMO_CONSOLE_URL,
        checkedAt,
      };
    }
    return {
      supported: true,
      ok: false,
      kind: kind === "kimi-coding" ? "usage" : "balance",
      summary: "Error",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
      error: `Missing base_url for provider "${provider.id}"`,
    };
  }

  const cleanBase = baseUrl.replace(/\/+$/, "");
  const normalizedBaseUrl = /\/v1$/i.test(cleanBase) ? cleanBase : `${cleanBase}/v1`;
  const effectiveProxy = resolveEffectiveProxyFromParts(opts.config?.proxy, undefined);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_QUOTA_REQUEST_TIMEOUT_MS;

  if (kind === "mimo") {
    const mimoConsole = consoleUrl || MIMO_CONSOLE_URL;
    try {
      const { status, text } = await httpJsonRequest({
        method: "GET",
        url: `${normalizedBaseUrl}/platform/token_plan`,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${cleanKey}`,
        },
        effectiveProxy,
        baseEnv: opts.env ?? process.env,
        timeoutMs,
        signal: opts.signal,
        fetchOverride: opts.fetchOverride,
      });

      if (status === 200) {
        const parsed = JSON.parse(text) as unknown;
        if (isRecord(parsed)) {
          const payload = isRecord(parsed.data) ? parsed.data : parsed;
          const balance =
            toFiniteQuotaNumber(payload.available_balance) ??
            toFiniteQuotaNumber(payload.balance) ??
            toFiniteQuotaNumber(payload.credit) ??
            toFiniteQuotaNumber(payload.remaining) ??
            toFiniteQuotaNumber(payload.total_balance);
          if (balance !== undefined) {
            const currency =
              typeof payload.currency === "string" && payload.currency.trim()
                ? payload.currency.trim().toUpperCase()
                : "CNY";
            return {
              supported: true,
              ok: true,
              kind: "balance",
              summary: formatQuotaCurrency(currency, balance),
              currency,
              availableBalance: balance,
              consoleUrl: mimoConsole,
              checkedAt,
            };
          }
        }
      }
    } catch {
      // MiMo does not guarantee a public quota endpoint; fall through cleanly.
    }
    return {
      supported: false,
      ok: true,
      kind: "unsupported",
      summary: "Console only",
      consoleUrl: mimoConsole,
      checkedAt,
    };
  }

  let url: string;
  if (kind === "deepseek") {
    let origin: string;
    try {
      origin = new URL(cleanBase).origin;
    } catch {
      origin = cleanBase.replace(/\/v1$/i, "");
    }
    url = `${origin}/user/balance`;
  } else if (kind === "kimi-coding") {
    url = `${normalizedBaseUrl}/usages`;
  } else {
    url = `${normalizedBaseUrl}/users/me/balance`;
  }

  const quotaKind: "balance" | "usage" = kind === "kimi-coding" ? "usage" : "balance";

  try {
    const { status, text } = await httpJsonRequest({
      method: "GET",
      url,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${cleanKey}`,
      },
      effectiveProxy,
      baseEnv: opts.env ?? process.env,
      timeoutMs,
      signal: opts.signal,
      fetchOverride: opts.fetchOverride,
    });

    if (status < 200 || status >= 300) {
      const snippet = redactProviderSecret(text.trim().slice(0, 400), cleanKey);
      return {
        supported: true,
        ok: false,
        kind: quotaKind,
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" quota HTTP ${status}${snippet ? `: ${snippet}` : ""}`,
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return {
        supported: true,
        ok: false,
        kind: quotaKind,
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" returned non-JSON quota response: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }

    if (!isRecord(parsed)) {
      return {
        supported: true,
        ok: false,
        kind: quotaKind,
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" quota response is not a JSON object`,
      };
    }

    if (kind === "deepseek") {
      const rawInfos = Array.isArray(parsed.balance_infos) ? parsed.balance_infos : [];
      const firstInfo = rawInfos.find((entry) => isRecord(entry));
      if (!firstInfo || !isRecord(firstInfo)) {
        return {
          supported: true,
          ok: true,
          kind: "balance",
          summary: parsed.is_available === false ? "Unavailable" : "N/A",
          ...(consoleUrl ? { consoleUrl } : {}),
          checkedAt,
        };
      }
      const currency =
        typeof firstInfo.currency === "string" && firstInfo.currency.trim()
          ? firstInfo.currency.trim().toUpperCase()
          : "CNY";
      const total = toFiniteQuotaNumber(firstInfo.total_balance) ?? 0;
      const toppedUp = toFiniteQuotaNumber(firstInfo.topped_up_balance);
      const granted = toFiniteQuotaNumber(firstInfo.granted_balance);
      const detailParts: string[] = [];
      if (toppedUp !== undefined) detailParts.push(`Cash ${formatQuotaCurrency(currency, toppedUp)}`);
      if (granted !== undefined) detailParts.push(`Granted ${formatQuotaCurrency(currency, granted)}`);
      if (parsed.is_available === false) detailParts.push("Unavailable");
      return {
        supported: true,
        ok: true,
        kind: "balance",
        summary: formatQuotaCurrency(currency, total),
        ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
        currency,
        availableBalance: total,
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
      };
    }

    if (kind === "kimi-coding") {
      const windows: ProviderQuotaWindow[] = [];
      const usageObj = isRecord(parsed.usage) ? parsed.usage : null;
      if (usageObj) {
        const limit = toFiniteQuotaNumber(usageObj.limit);
        const used = toFiniteQuotaNumber(usageObj.used);
        const remaining =
          toFiniteQuotaNumber(usageObj.remaining) ??
          (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
        const percentRemaining = computePercentRemaining(remaining, used, limit);
        const resetAt = typeof usageObj.resetTime === "string" ? usageObj.resetTime : undefined;
        windows.push({
          label: "Total",
          ...(used !== undefined ? { used } : {}),
          ...(remaining !== undefined ? { remaining } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(percentRemaining !== undefined ? { percentRemaining } : {}),
          ...(resetAt ? { resetAt } : {}),
        });
      }

      const rawLimits = Array.isArray(parsed.limits) ? parsed.limits : [];
      for (const item of rawLimits) {
        if (!isRecord(item)) continue;
        const winMeta = isRecord(item.window) ? item.window : null;
        const detailMeta = isRecord(item.detail) ? item.detail : item;
        const duration = toFiniteQuotaNumber(winMeta?.duration);
        const label = formatRollingWindowLabel(
          duration,
          typeof item.name === "string" ? item.name : undefined,
        );
        const limit = toFiniteQuotaNumber(detailMeta.limit);
        const used = toFiniteQuotaNumber(detailMeta.used);
        const remaining =
          toFiniteQuotaNumber(detailMeta.remaining) ??
          (limit !== undefined && used !== undefined ? Math.max(0, limit - used) : undefined);
        const percentRemaining = computePercentRemaining(remaining, used, limit);
        const resetAt = typeof detailMeta.resetTime === "string" ? detailMeta.resetTime : undefined;
        windows.push({
          label,
          ...(used !== undefined ? { used } : {}),
          ...(remaining !== undefined ? { remaining } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(percentRemaining !== undefined ? { percentRemaining } : {}),
          ...(resetAt ? { resetAt } : {}),
        });
      }

      const userObj = isRecord(parsed.user) ? parsed.user : null;
      const membershipObj = userObj && isRecord(userObj.membership) ? userObj.membership : null;
      const membershipLevel =
        membershipObj && typeof membershipObj.level === "string"
          ? membershipObj.level.trim()
          : "";

      const summaryParts = windows
        .slice(0, 2)
        .map((w) => {
          if (w.percentRemaining !== undefined) {
            return w.label === "Total" ? `${w.percentRemaining}%` : `${w.label} ${w.percentRemaining}%`;
          }
          if (w.remaining !== undefined && w.limit !== undefined) {
            return `${w.label} ${w.remaining}/${w.limit}`;
          }
          return w.label;
        })
        .filter(Boolean);

      const detailParts: string[] = [];
      if (membershipLevel) detailParts.push(`Tier: ${membershipLevel}`);
      if (windows[0]?.remaining !== undefined && windows[0]?.limit !== undefined) {
        detailParts.push(`${windows[0].remaining}/${windows[0].limit}`);
      }

      return {
        supported: true,
        ok: true,
        kind: "usage",
        summary: summaryParts.length > 0 ? summaryParts.join(" · ") : "Active",
        ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
        ...(windows.length > 0 ? { windows } : {}),
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
      };
    }

    // Kimi / Moonshot Standard
    const data = isRecord(parsed.data) ? parsed.data : null;
    if (!data) {
      return {
        supported: true,
        ok: false,
        kind: "balance",
        summary: "Error",
        ...(consoleUrl ? { consoleUrl } : {}),
        checkedAt,
        error: `Provider "${provider.id}" quota response missing data object`,
      };
    }
    const host = extractUrlHost(cleanBase);
    const currency = host && hostMatchesDomain(host, "moonshot.ai") ? "USD" : "CNY";
    const available = toFiniteQuotaNumber(data.available_balance) ?? 0;
    const cash = toFiniteQuotaNumber(data.cash_balance);
    const voucher = toFiniteQuotaNumber(data.voucher_balance);
    const detailParts: string[] = [];
    if (cash !== undefined) detailParts.push(`Cash ${formatQuotaCurrency(currency, cash)}`);
    if (voucher !== undefined) detailParts.push(`Voucher ${formatQuotaCurrency(currency, voucher)}`);

    return {
      supported: true,
      ok: true,
      kind: "balance",
      summary: formatQuotaCurrency(currency, available),
      ...(detailParts.length > 0 ? { detail: detailParts.join(" · ") } : {}),
      currency,
      availableBalance: available,
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
    };
  } catch (error) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      supported: true,
      ok: false,
      kind: quotaKind,
      summary: "Error",
      ...(consoleUrl ? { consoleUrl } : {}),
      checkedAt,
      error: redactProviderSecret(rawMsg, cleanKey),
    };
  }
}

/**
 * Default-deny hard-gate for sending MR diffs/metadata to an external global API provider.
 * Verifies MR enablement, disclaimer acceptance, MR URL host, and local repo origin host.
 */
export function assertProviderHostAllowed(options: {
  provider: ApiProviderConfig;
  canonicalUrl: string;
  repoDir?: string;
  config?: Config;
}): void {
  const { provider } = options;
  if (provider.mr_enabled !== true) {
    throw new Error(`Provider "${provider.id}" is not enabled for MR review`);
  }
  const effectiveDisclaimer =
    provider.disclaimer_accepted_at?.trim() || getGlobalThirdPartyDisclaimerAcceptedAt(options.config);
  if (!effectiveDisclaimer) {
    throw new Error(`Provider "${provider.id}" disclaimer has not been accepted`);
  }

  const unifiedHosts = options.config ? getUnifiedCloudAllowedHosts(options.config) : [];
  const allowed = new Set(
    [...provider.allowed_hosts, ...unifiedHosts]
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean),
  );
  if (allowed.size === 0) {
    throw new Error(
      `Provider "${provider.id}" host whitelist is empty (default-deny): add the target Git host before running`,
    );
  }

  let urlHost: string;
  try {
    urlHost = new URL(options.canonicalUrl).host.toLowerCase();
  } catch {
    throw new Error(
      `Invalid MR/PR URL for provider "${provider.id}" host whitelist check: "${options.canonicalUrl}"`,
    );
  }

  if (!allowed.has(urlHost)) {
    throw new Error(
      `Host "${urlHost}" is not in provider "${provider.id}" allowed_hosts whitelist`,
    );
  }

  if (options.repoDir && fs.existsSync(options.repoDir)) {
    const res = spawnSync("git", ["-C", options.repoDir, "remote", "get-url", "origin"], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim()) {
      const rawRemote = res.stdout.trim();
      const normalized = normalizeGitRemoteUrl(rawRemote);
      if (!normalized) {
        throw new Error(
          `Unable to verify local repository origin remote host against provider "${provider.id}" whitelist`,
        );
      }
      const remoteHost = normalized.host.toLowerCase();
      const isSshScheme = /^ssh:\/\//i.test(rawRemote);
      const remoteAllowed =
        allowed.has(remoteHost) ||
        (isSshScheme && allowed.has(normalized.hostname.toLowerCase()));
      if (!remoteAllowed) {
        throw new Error(
          `Local repository origin remote host "${remoteHost}" is not in provider "${provider.id}" allowed_hosts whitelist`,
        );
      }
    }
  }
}
