import * as v from "valibot";
import { isRecord } from "../../types.js";
import { hasProxyUrlFields, normalizeCliProxy, shouldSerializeCliProxy } from "../proxy.js";
import {
  nullableField,
  nullableTrimmedStringSchema,
  optionalTrimmedString,
  parseWith,
  stringList,
  tableSchema,
  validateCliKey,
  validateEnum,
} from "./shared.js";
import {
  API_PROVIDER_PRESETS_IDS,
  DEFAULT_CODERABBIT_BATCH_SIZE,
  MAX_CODERABBIT_BATCH_SIZE,
  MIN_CODERABBIT_BATCH_SIZE,
  MR_API_PROTOCOLS,
  type ApiProviderConfig,
  type ApiProviderPresetId,
  type ApiProviderProtocol,
  type CodeRabbitPluginConfig,
  type Config,
  type PluginsConfig,
} from "./types.js";

const DEFAULT_PROVIDER_PRESET_PROTOCOLS: Record<ApiProviderPresetId, ApiProviderProtocol> = {
  deepseek: "openai-compatible",
  kimi: "openai-compatible",
  mimo: "openai-compatible",
  openai: "openai-compatible",
  anthropic: "anthropic",
  gemini: "gemini",
  custom: "openai-compatible",
};

const DEFAULT_PROVIDER_PRESET_URLS: Record<ApiProviderPresetId, string> = {
  deepseek: "https://api.deepseek.com/v1",
  kimi: "https://api.moonshot.cn/v1",
  mimo: "https://api.xiaomimimo.com/v1",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  custom: "",
};

const DNS_LABEL_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV6_BRACKET_RE = /^\[[0-9a-f:]+\]$/i;

const PROVIDER_MODEL_LIST_FIELDS = [
  "models",
  "execution_models",
  "implementation_models",
  "investigation_models",
  "review_models",
  "triage_models",
] as const;

function validateProviderModelList(value: unknown, field: string): string[] {
  if (value === undefined || value === null) return [];
  const msg = `Invalid ${field}: expected array of strings`;
  return parseWith(
    v.pipe(
      v.array(v.string(msg), msg),
      v.transform((items) => stringList(items)),
    ),
    value,
  );
}

/**
 * Normalize and validate an allowed Git host entry (`hostname` or `hostname:port`).
 * Rejects wildcards, URL schemes, userinfo, paths, whitespace, and malformed hostnames.
 */
export function normalizeAllowedGitHost(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("Allowed git host must be a string");
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    throw new Error("Allowed git host cannot be empty");
  }
  if (/[\s\r\n]/.test(trimmed)) {
    throw new Error(`Invalid git host "${raw}": whitespace is not allowed`);
  }
  if (trimmed.includes("*")) {
    throw new Error(`Invalid git host "${raw}": wildcards are not allowed`);
  }
  if (trimmed.includes("://")) {
    throw new Error(`Invalid git host "${raw}": URL scheme is not allowed`);
  }
  if (/[/?#@\\]/.test(trimmed)) {
    throw new Error(
      `Invalid git host "${raw}": paths, query strings, and credentials are not allowed`,
    );
  }
  if (trimmed.endsWith(":")) {
    throw new Error(`Invalid git host "${raw}": missing port after ':'`);
  }

  let parsed: URL;
  try {
    parsed = new URL(`https://${trimmed}`);
  } catch {
    throw new Error(`Invalid git host "${raw}": malformed hostname or port`);
  }

  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    !parsed.hostname
  ) {
    throw new Error(`Invalid git host "${raw}": expected hostname or hostname:port`);
  }

  if (parsed.port) {
    const portNum = Number(parsed.port);
    if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65_535) {
      throw new Error(`Invalid git host "${raw}": port out of range`);
    }
  }

  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname.startsWith(".") ||
    hostname.endsWith(".") ||
    hostname.includes("..") ||
    (!DNS_LABEL_RE.test(hostname) && !IPV6_BRACKET_RE.test(hostname))
  ) {
    throw new Error(`Invalid git host "${raw}": invalid hostname`);
  }

  return parsed.host.toLowerCase();
}

/** Validate and deduplicate a list of allowed Git host entries. */
export function normalizeAllowedGitHostList(raw: unknown, field: string): string[] {
  if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
    throw new Error(`Invalid ${field}: expected array`);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of Array.isArray(raw) ? raw : []) {
    const normalized = normalizeAllowedGitHost(entry);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

/** Normalize and validate a single `[providers.<id>]` entry. */
export function normalizeApiProviderConfig(raw: unknown, keyId?: string): ApiProviderConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid providers${keyId ? `.${keyId}` : ""} config: expected table`);
  }
  const id = optionalTrimmedString(raw.id) ?? optionalTrimmedString(keyId);
  if (!id) {
    throw new Error("Invalid provider id: expected non-empty string");
  }
  validateCliKey(id);
  if (keyId && optionalTrimmedString(raw.id) && optionalTrimmedString(raw.id) !== keyId) {
    throw new Error(`Provider id "${raw.id}" does not match key "${keyId}"`);
  }

  const preset: ApiProviderPresetId =
    raw.preset === undefined || raw.preset === null || raw.preset === ""
      ? "custom"
      : validateEnum(raw.preset, API_PROVIDER_PRESETS_IDS, `providers.${id}.preset`);
  const protocol: ApiProviderProtocol =
    raw.protocol === undefined || raw.protocol === null || raw.protocol === ""
      ? DEFAULT_PROVIDER_PRESET_PROTOCOLS[preset]
      : validateEnum(raw.protocol, MR_API_PROTOCOLS, `providers.${id}.protocol`);

  const anthropicAuth =
    protocol === "anthropic" && raw.anthropic_auth !== undefined
      ? validateEnum(raw.anthropic_auth, ["x-api-key", "bearer"] as const, `providers.${id}.anthropic_auth`)
      : undefined;

  const baseUrlRaw = parseWith(
    nullableTrimmedStringSchema(`providers.${id}.base_url must be a string`),
    raw.base_url ?? raw.baseUrl,
  );
  const base_url = (baseUrlRaw ?? DEFAULT_PROVIDER_PRESET_URLS[preset]).replace(/\/+$/, "");

  const name =
    parseWith(nullableTrimmedStringSchema(`providers.${id}.name must be a string`), raw.name) ??
    id;
  const disclaimer_accepted_at = parseWith(
    nullableTrimmedStringSchema(`providers.${id}.disclaimer_accepted_at must be a string`),
    raw.disclaimer_accepted_at,
  );
  const enabled = parseWith(
    nullableField(v.boolean(`providers.${id}.enabled must be a boolean`)),
    raw.enabled,
  );
  const maxConcurrency = raw.max_concurrency;
  if (maxConcurrency !== undefined &&
      (typeof maxConcurrency !== "number" || !Number.isSafeInteger(maxConcurrency) || maxConcurrency < 1)) {
    throw new Error(`providers.${id}.max_concurrency must be a positive safe integer`);
  }
  const mr_enabled = parseWith(
    v.optional(v.boolean(`providers.${id}.mr_enabled must be a boolean`)),
    raw.mr_enabled,
  );
  const allowed_hosts = normalizeAllowedGitHostList(
    raw.allowed_hosts,
    `providers.${id}.allowed_hosts`,
  );

  let proxy: ApiProviderConfig["proxy"];
  if (raw.proxy != null) {
    try {
      const normalized = normalizeCliProxy(raw.proxy, id);
      if (normalized.mode === "custom" && !hasProxyUrlFields(normalized)) {
        throw new Error(`providers.${id}.proxy custom mode requires at least one of http_proxy, https_proxy, or all_proxy`);
      }
      if (shouldSerializeCliProxy(normalized)) proxy = normalized;
    } catch (error) {
      throw new Error(error instanceof Error ? error.message.replace(`cli.${id}.proxy`, `providers.${id}.proxy`) : String(error));
    }
  }

  const modelLists = {} as Record<(typeof PROVIDER_MODEL_LIST_FIELDS)[number], string[]>;
  for (const field of PROVIDER_MODEL_LIST_FIELDS) {
    modelLists[field] = validateProviderModelList(raw[field], `providers.${id}.${field}`);
  }

  return {
    id,
    name,
    preset,
    protocol,
    ...(raw.agent_runtime == null || raw.agent_runtime === "" ? {} : {
      agent_runtime: validateEnum(raw.agent_runtime, ["codex", "claude", "google"] as const, `providers.${id}.agent_runtime`),
    }),
    ...(anthropicAuth ? { anthropic_auth: anthropicAuth } : {}),
    base_url,
    ...(proxy ? { proxy } : {}),
    ...(enabled === false ? { enabled: false } : {}),
    ...(typeof maxConcurrency === "number" ? { max_concurrency: maxConcurrency } : {}),
    ...modelLists,
    ...(disclaimer_accepted_at ? { disclaimer_accepted_at } : {}),
    ...(typeof mr_enabled === "boolean" ? { mr_enabled } : {}),
    allowed_hosts,
  };
}

/** Normalize `[providers]` table, returning undefined when empty or unset. */
export function normalizeProvidersConfig(
  raw: unknown,
): Record<string, ApiProviderConfig> | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid providers config: expected table");
  }
  const out: Record<string, ApiProviderConfig> = {};
  for (const [id, value] of Object.entries(raw)) {
    validateCliKey(id);
    out[id] = normalizeApiProviderConfig(value, id);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** Build a fresh default CodeRabbit plugin configuration. */
export function defaultCodeRabbitPluginConfig(): CodeRabbitPluginConfig {
  return {
    enabled: false,
    allowed_hosts: [],
  };
}

const CODERABBIT_BATCH_SIZE_ERROR = `plugins.coderabbit.batch_size must be an integer from ${MIN_CODERABBIT_BATCH_SIZE} to ${MAX_CODERABBIT_BATCH_SIZE}`;
const coderabbitBatchSizeSchema = v.pipe(
  v.number(CODERABBIT_BATCH_SIZE_ERROR),
  v.safeInteger(CODERABBIT_BATCH_SIZE_ERROR),
  v.minValue(MIN_CODERABBIT_BATCH_SIZE, CODERABBIT_BATCH_SIZE_ERROR),
  v.maxValue(MAX_CODERABBIT_BATCH_SIZE, CODERABBIT_BATCH_SIZE_ERROR),
);

const coderabbitPluginSchema = v.pipe(
  tableSchema("Invalid plugins.coderabbit config: expected table"),
  v.object({
    enabled: v.optional(v.boolean("plugins.coderabbit.enabled must be a boolean"), false),
    disclaimer_accepted_at: nullableTrimmedStringSchema(
      "plugins.coderabbit.disclaimer_accepted_at must be a string",
    ),
    allowed_hosts: v.optional(v.unknown()),
    batch_review: nullableField(v.boolean("plugins.coderabbit.batch_review must be a boolean")),
    batch_size: nullableField(coderabbitBatchSizeSchema),
  }),
);

/** Normalize and validate `[plugins.coderabbit]` configuration. */
export function normalizeCodeRabbitPluginConfig(raw: unknown): CodeRabbitPluginConfig {
  const parsed = parseWith(coderabbitPluginSchema, raw);
  const allowed_hosts = normalizeAllowedGitHostList(
    parsed.allowed_hosts,
    "plugins.coderabbit.allowed_hosts",
  );
  return {
    enabled: parsed.enabled,
    ...(parsed.disclaimer_accepted_at
      ? { disclaimer_accepted_at: parsed.disclaimer_accepted_at }
      : {}),
    allowed_hosts,
    ...(parsed.batch_review === true ? { batch_review: true } : {}),
    ...(parsed.batch_size !== undefined && parsed.batch_size !== DEFAULT_CODERABBIT_BATCH_SIZE
      ? { batch_size: parsed.batch_size }
      : {}),
  };
}

/** Normalize `[plugins]` table, returning undefined when no plugins are configured. */
export function normalizePluginsConfig(raw: unknown): PluginsConfig | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid plugins config: expected table");
  }
  const coderabbit =
    raw.coderabbit !== undefined && raw.coderabbit !== null
      ? normalizeCodeRabbitPluginConfig(raw.coderabbit)
      : undefined;
  if (!coderabbit) {
    return undefined;
  }
  return { coderabbit };
}

/** Return the earliest/first recorded third-party disclaimer acceptance timestamp across config sections. */
export function getGlobalThirdPartyDisclaimerAcceptedAt(
  config?: Config,
): string | undefined {
  if (!config) return undefined;
  const globalTs = config.third_party_disclaimer_accepted_at?.trim();
  if (globalTs) return globalTs;
  const crTs = config.plugins?.coderabbit?.disclaimer_accepted_at?.trim();
  if (crTs) return crTs;
  for (const provider of Object.values(config.providers ?? {})) {
    const pTs = provider?.disclaimer_accepted_at?.trim();
    if (pTs) return pTs;
  }
  return undefined;
}

/** Collect and deduplicate allowed Git hosts across top-level, CodeRabbit, and provider configs. */
export function getUnifiedCloudAllowedHosts(config?: Config): string[] {
  if (!config) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const addRaw = (rawHost: unknown) => {
    if (typeof rawHost !== "string") return;
    const trimmed = rawHost.trim().toLowerCase();
    if (!trimmed) return;
    let normalized = trimmed;
    try {
      normalized = normalizeAllowedGitHost(trimmed);
    } catch {
      // Keep trimmed host if already persisted
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  };
  for (const h of config.cloud_allowed_hosts ?? []) addRaw(h);
  for (const h of config.plugins?.coderabbit?.allowed_hosts ?? []) addRaw(h);
  for (const provider of Object.values(config.providers ?? {})) {
    for (const h of provider?.allowed_hosts ?? []) addRaw(h);
  }
  return out;
}
