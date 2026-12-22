import type {
  ApiProviderPresetId,
  ApiProviderProtocol,
  ApiProviderStatus,
  SaveProviderRequest,
  TestProviderConnectionRequest,
  UiCliProxy,
  CliProxySettings,
  TranslateFn,
} from "../../types";
import { hasGlobalProxyUrl, validateProxyUrl } from "../ProxyFieldsForm";
import { normalizeCliProxy, serializeCliProxyDraft } from "../../lib/cliProfileDraft";
import type { NormalizedPreset } from "./presets";

export interface ProviderDraft {
  isNew: boolean;
  proxy: UiCliProxy;
  proxyBaseline: { value: CliProxySettings | null };
  id: string;
  name: string;
  preset: ApiProviderPresetId;
  protocol: ApiProviderProtocol;
  agent_runtime?: ApiProviderStatus["agent_runtime"];
  anthropic_auth?: ApiProviderStatus["anthropic_auth"];
  base_url: string;
  max_concurrency: string;
  models: string[];
  execution_models: string[];
  implementation_models: string[];
  investigation_models: string[];
  review_models: string[];
  triage_models: string[];
  apiKeyInput: string;
  clearApiKey: boolean;
  hasApiKey: boolean;
  apiKeyHint: string;
  disclaimer_accepted_at?: string;
  enabled: boolean;
  mr_enabled?: boolean;
  allowed_hosts: string[];
}

export function formatCurrencyAmount(currency: string, amount: string): string {
  const upper = currency.trim().toUpperCase();
  if (upper === "CNY" || upper === "RMB") return `¥${amount}`;
  if (upper === "USD") return `$${amount}`;
  return `${amount} ${upper}`;
}

export function quotaSeverityClass(usedPercent: number): string {
  if (usedPercent >= 95) return "is-danger";
  if (usedPercent >= 75) return "is-warn";
  return "is-ok";
}

export function formatQuotaWindowShortLabel(name: string): string {
  const s = name.trim().toLowerCase();
  const hourMatch = s.match(/^(\d+)\s*h(?:our|r)?s?$/);
  if (hourMatch) return `${hourMatch[1]}h`;
  const dayMatch = s.match(/^(\d+)\s*d(?:ay)?s?$/);
  if (dayMatch) return `${dayMatch[1]}d`;
  const minMatch = s.match(/^(\d+)\s*m(?:in(?:ute)?)?s?$/);
  if (minMatch) return `${minMatch[1]}m`;
  if (s === "month") return "1M";
  return name.trim();
}

export function normalizeProvidersCollection(
  raw: ApiProviderStatus[] | Record<string, ApiProviderStatus> | undefined | null,
): ApiProviderStatus[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return Object.values(raw);
}

export function draftFromStatus(provider: ApiProviderStatus): ProviderDraft {
  return {
    isNew: false,
    proxy: normalizeCliProxy(provider.proxy),
    proxyBaseline: { value: provider.proxy ? { ...provider.proxy } : null },
    id: provider.id,
    name: provider.name,
    preset: provider.preset,
    protocol: provider.protocol,
    agent_runtime: provider.agent_runtime,
    anthropic_auth: provider.anthropic_auth,
    base_url: provider.base_url,
    max_concurrency: String(provider.max_concurrency ?? DEFAULT_PROVIDER_CONCURRENCY),
    models: [...(provider.models ?? [])],
    execution_models: [...(provider.execution_models ?? [])],
    implementation_models: [...(provider.implementation_models ?? [])],
    investigation_models: [...(provider.investigation_models ?? [])],
    review_models: [...(provider.review_models ?? [])],
    triage_models: [...(provider.triage_models ?? [])],
    apiKeyInput: "",
    clearApiKey: false,
    hasApiKey: Boolean(provider.hasApiKey),
    apiKeyHint: provider.apiKeyHint || provider.maskedApiKey || "",
    disclaimer_accepted_at: provider.disclaimer_accepted_at,
    enabled: provider.enabled !== false,
    mr_enabled: provider.mr_enabled,
    allowed_hosts: [...(provider.allowed_hosts ?? [])],
  };
}

export function applySavedDraft(
  active: ProviderDraft | null,
  submitted: ProviderDraft,
  saved: ApiProviderStatus,
): ProviderDraft | null {
  // A different draft object means the user edited the form or changed selection during PUT.
  if (active === submitted) return draftFromStatus(saved);
  // Keep concurrent UI edits, but advance the baseline after our own successful PUT.
  if (active?.id === submitted.id && active.proxyBaseline === submitted.proxyBaseline) {
    const expectedProxy = saved.proxy ?? null;
    if (JSON.stringify(expectedProxy) !== JSON.stringify(active.proxyBaseline.value)) {
      return { ...active, proxyBaseline: { value: expectedProxy } };
    }
  }
  return active;
}

export function mergeFetchedModels(
  active: ProviderDraft | null,
  saved: ApiProviderStatus,
  models: string[],
): ProviderDraft | null {
  if (
    !active || active.isNew || active.id !== saved.id ||
    active.base_url.trim().replace(/\/+$/, "") !== saved.base_url ||
    active.protocol !== saved.protocol ||
    JSON.stringify(serializeCliProxyDraft(active.proxy)) !==
      JSON.stringify(serializeCliProxyDraft(normalizeCliProxy(saved.proxy))) ||
    active.agent_runtime !== saved.agent_runtime ||
    (active.anthropic_auth ?? "x-api-key") !== (saved.anthropic_auth ?? "x-api-key") ||
    active.apiKeyInput.trim() || active.clearApiKey ||
    active.hasApiKey !== saved.hasApiKey ||
    active.apiKeyHint !== (saved.apiKeyHint || saved.maskedApiKey || "")
  ) return active;
  return { ...active, models: [...new Set([...active.models, ...models])] };
}

function nextUniqueProviderId(
  presetId: ApiProviderPresetId,
  existing: readonly ApiProviderStatus[],
): string {
  const base = presetId === "custom" ? "custom-provider" : presetId;
  if (!existing.some((p) => p.id === base)) return base;
  let n = 2;
  while (existing.some((p) => p.id === `${base}-${n}`)) {
    n += 1;
  }
  return `${base}-${n}`;
}

export function draftFromPreset(
  preset: NormalizedPreset,
  existing: readonly ApiProviderStatus[],
): ProviderDraft {
  const id = nextUniqueProviderId(preset.id, existing);
  const models = [...preset.defaultModels];
  const primary = models[0];
  const triageDefault = preset.defaultTriageModel || primary;
  return {
    isNew: true,
    proxy: normalizeCliProxy(undefined),
    proxyBaseline: { value: null },
    id,
    name: preset.label,
    preset: preset.id,
    protocol: preset.protocol,
    base_url: preset.baseUrl,
    max_concurrency: String(DEFAULT_PROVIDER_CONCURRENCY),
    models,
    execution_models: primary ? [primary] : [],
    implementation_models: primary ? [primary] : [],
    investigation_models: primary ? [primary] : [],
    review_models: primary ? [primary] : [],
    triage_models: triageDefault ? [triageDefault] : [],
    apiKeyInput: "",
    clearApiKey: false,
    hasApiKey: false,
    apiKeyHint: "",
    disclaimer_accepted_at: undefined,
    enabled: true,
    mr_enabled: false,
    allowed_hosts: [],
  };
}

export const DEFAULT_PROVIDER_CONCURRENCY = 3;

export function parseProviderConcurrency(value: string): number | undefined {
  const parsed = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

export function validateProviderProxy(proxy: UiCliProxy, t: TranslateFn, baseUrl?: string): string | null {
  if (proxy.mode !== "custom") return null;
  if (!hasGlobalProxyUrl(proxy)) return t("providerProxyRequiredError");
  for (const [key, label] of [
    ["http_proxy", "HTTP Proxy"],
    ["https_proxy", "HTTPS Proxy"],
    ["all_proxy", "ALL Proxy"],
  ] as const) {
    const error = validateProxyUrl(proxy[key], label, t);
    if (error) return error;
  }
  if (baseUrl && !proxy.all_proxy.trim()) {
    let scheme: string | undefined;
    try {
      scheme = new URL(baseUrl).protocol;
    } catch {
      // The base URL has its own validation.
    }
    if ((scheme === "https:" && !proxy.https_proxy.trim()) ||
        (scheme === "http:" && !proxy.http_proxy.trim())) {
      return t("providerProxySchemeRequiredError", { scheme: scheme.slice(0, -1).toUpperCase() });
    }
  }
  return null;
}

export function buildSavePayload(
  current: ProviderDraft,
  extra?: Partial<SaveProviderRequest>,
): SaveProviderRequest {
  return {
    expected_proxy: current.proxyBaseline.value,
    proxy: serializeCliProxyDraft(current.proxy),
    name: current.name.trim() || current.id.trim(),
    preset: current.preset,
    protocol: current.protocol,
    agent_runtime: current.agent_runtime ?? "",
    ...(current.protocol === "anthropic" ? { anthropic_auth: current.anthropic_auth ?? "x-api-key" } : {}),
    base_url: current.base_url.trim(),
    max_concurrency: parseProviderConcurrency(current.max_concurrency),
    models: current.models,
    execution_models: current.execution_models,
    implementation_models: current.implementation_models,
    investigation_models: current.investigation_models,
    review_models: current.review_models,
    triage_models: current.triage_models,
    enabled: current.enabled,
    ...(current.apiKeyInput.trim() ? { apiKey: current.apiKeyInput.trim() } : {}),
    ...(current.clearApiKey ? { clearApiKey: true } : {}),
    ...extra,
  };
}

export function buildConnectionTestPayload(
  saved: ApiProviderStatus,
  agentModel?: string,
): TestProviderConnectionRequest {
  return {
    base_url: saved.base_url,
    protocol: saved.protocol,
    anthropic_auth: saved.anthropic_auth,
    proxy: saved.proxy,
    expected_proxy: saved.proxy ?? null,
    ...(agentModel
      ? { test_agent: true, agent_model: agentModel, agent_runtime: saved.agent_runtime }
      : { model: saved.triage_models[0] || saved.review_models[0] || saved.models[0] }),
  };
}
