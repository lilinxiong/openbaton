import { withProviderSlot } from "./concurrency.js";
import { parseModelLimits, type ModelLimits } from "./model-limit-cache.js";
import { isRecord } from "../../types.js";
import type { ApiProviderConfig, ApiProviderProtocol } from "../config.js";
import { httpJsonRequest } from "../mr/engines.js";
import { resolveProviderEffectiveProxy } from "../proxy.js";
import {
  DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
  redactProviderSecret,
  resolveProviderEndpointFields,
  type ProviderConnectionTestResult,
  type ProviderRequestOptions,
} from "./presets.js";

function extractModelsFromPayload(
  protocol: ApiProviderProtocol,
  payload: unknown,
) {
  if (!isRecord(payload)) {
    throw new Error("Provider /models returned invalid JSON object");
  }

  const rawList: unknown[] =
    Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : [];

  const limits = new Map<string, ModelLimits>();
  const seen = new Set<string>();
  const out: string[] = [];

  const pushModel = (rawId: unknown, entry?: unknown) => {
    if (typeof rawId !== "string") return;
    let id = rawId.trim();
    if (protocol === "gemini" && id.startsWith("models/")) {
      id = id.slice("models/".length).trim();
    }
    if (!id) return;
    const limit = parseModelLimits(entry);
    if (limit) limits.set(id, limit);
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };

  for (const entry of rawList) {
    if (typeof entry === "string") {
      pushModel(entry);
    } else if (isRecord(entry)) {
      pushModel(entry.id ?? entry.name, entry);
    }
  }

  out.sort((a, b) => a.localeCompare(b));
  return { models: out, limits };
}

/**
 * Fetch available model IDs from a provider's live `/models` endpoint.
 */
export async function fetchProviderModels(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url" | "proxy" | "anthropic_auth" | "max_concurrency">,
  apiKey: string,
  opts: ProviderRequestOptions = {},
): Promise<string[]> {
  return (await fetchProviderCatalog(provider, apiKey, opts)).models;
}

export async function fetchProviderCatalog(
  provider: Parameters<typeof fetchProviderModels>[0],
  apiKey: string,
  opts: ProviderRequestOptions = {},
) {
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
      ...(provider.anthropic_auth === "bearer"
        ? { Authorization: `Bearer ${cleanKey}` }
        : { "x-api-key": cleanKey }),
      "anthropic-version": "2023-06-01",
    };
  } else {
    headers = {
      Accept: "application/json",
      Authorization: `Bearer ${cleanKey}`,
    };
  }

  const url = `${baseUrl}/models`;
  const effectiveProxy = resolveProviderEffectiveProxy(opts.config?.proxy, provider.proxy);
  const { status, text } = await withProviderSlot({
    providerId: provider.id,
    limit: (opts.config?.providers?.[provider.id] ?? provider).max_concurrency,
    env: opts.env,
    signal: opts.signal,
  }, () => httpJsonRequest({
    method: "GET",
    url,
    headers,
    effectiveProxy,
    baseEnv: opts.env ?? process.env,
    timeoutMs: opts.timeoutMs ?? DEFAULT_PROVIDER_REQUEST_TIMEOUT_MS,
    signal: opts.signal,
    fetchOverride: opts.fetchOverride,
  }));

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

  return { baseUrl, ...extractModelsFromPayload(protocol, parsed) };
}

/**
 * Probe connectivity and credentials for a provider via its `/models` endpoint.
 */
export async function testProviderConnection(
  provider: Pick<ApiProviderConfig, "id" | "preset" | "protocol" | "base_url" | "proxy" | "anthropic_auth" | "max_concurrency">,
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
