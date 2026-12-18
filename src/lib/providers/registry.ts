import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { isRecord } from "../../types.js";
import type {
  ApiProviderConfig,
  ApiProviderPresetId,
  ApiProviderProtocol,
  Config,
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
}

export const API_PROVIDER_PRESETS: Record<ApiProviderPresetId, ApiProviderPresetMeta> = {
  deepseek: {
    preset: "deepseek",
    label: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    suggestedModels: ["deepseek-chat", "deepseek-reasoner"],
  },
  kimi: {
    preset: "kimi",
    label: "Kimi (Moonshot)",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModel: "moonshot-v1-auto",
    suggestedModels: ["moonshot-v1-auto", "kimi-k2-0711-preview"],
  },
  mimo: {
    preset: "mimo",
    label: "Xiaomi MiMo",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    defaultModel: "mimo-v2-flash",
    suggestedModels: ["mimo-v2-flash"],
  },
  openai: {
    preset: "openai",
    label: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1-mini",
    suggestedModels: ["gpt-4.1-mini", "gpt-4.1", "o4-mini"],
  },
  anthropic: {
    preset: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModel: "claude-sonnet-4-5",
    suggestedModels: ["claude-sonnet-4-5", "claude-haiku-4-5"],
  },
  gemini: {
    preset: "gemini",
    label: "Gemini API",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-2.5-flash",
    suggestedModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
  },
  custom: {
    preset: "custom",
    label: "Custom",
    protocol: "openai-compatible",
    baseUrl: "",
    defaultModel: "",
    suggestedModels: [],
  },
};

export interface ProviderSummary extends ApiProviderConfig {
  hasApiKey: boolean;
  apiKeyHint: string;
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

export function summarizeProvider(
  provider: ApiProviderConfig,
  apiKey?: string | null,
): ProviderSummary {
  const trimmedKey = typeof apiKey === "string" ? apiKey.trim() : "";
  const hasApiKey = Boolean(trimmedKey);
  return {
    ...provider,
    models: [...provider.models],
    execution_models: [...provider.execution_models],
    implementation_models: [...provider.implementation_models],
    investigation_models: [...provider.investigation_models],
    review_models: [...provider.review_models],
    triage_models: [...provider.triage_models],
    allowed_hosts: [...provider.allowed_hosts],
    hasApiKey,
    apiKeyHint: hasApiKey ? maskSecret(trimmedKey) : "",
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

/**
 * Default-deny hard-gate for sending MR diffs/metadata to an external global API provider.
 * Verifies MR enablement, disclaimer acceptance, MR URL host, and local repo origin host.
 */
export function assertProviderHostAllowed(options: {
  provider: ApiProviderConfig;
  canonicalUrl: string;
  repoDir?: string;
}): void {
  const { provider } = options;
  if (provider.mr_enabled !== true) {
    throw new Error(`Provider "${provider.id}" is not enabled for MR review`);
  }
  if (!provider.disclaimer_accepted_at || !provider.disclaimer_accepted_at.trim()) {
    throw new Error(`Provider "${provider.id}" disclaimer has not been accepted`);
  }

  const allowed = new Set(
    provider.allowed_hosts.map((h) => h.trim().toLowerCase()).filter(Boolean),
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
