import ipaddr from "ipaddr.js";
import type { CliId } from "../adapters/contract.js";
import { isRecord, type UnknownRecord } from "../types.js";

export const SUPPORTED_PROXY_SCHEMES = [
  "http:",
  "https:",
  "socks4:",
  "socks5:",
  "socks5h:",
] as const;

export const CLI_PROXY_MODES = ["inherit", "custom", "direct"] as const;
export type CliProxyMode = (typeof CLI_PROXY_MODES)[number];

export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

export interface ProxySettings {
  http_proxy?: string;
  https_proxy?: string;
  all_proxy?: string;
  no_proxy?: string;
}

export interface GlobalProxySettings extends ProxySettings {
  enabled: boolean;
}

export interface CliProxySettings extends ProxySettings {
  mode: CliProxyMode;
}

export interface EffectiveProxy extends ProxySettings {
  source: "global" | "custom" | "direct";
}

export interface ProxyConfigLike {
  proxy?: GlobalProxySettings;
  cli?: Partial<Record<CliId, { proxy?: CliProxySettings }>>;
}

/**
 * Redact userinfo credentials (user:pass@ or user@) from proxy URLs and error text.
 */
export function redactProxyCredentials(text: string): string {
  const withStandalone = text
    .replace(
      /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s:@]+:(?!\s|\d{1,5}\s)[^/@]+(?<!\s|--))@((?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?)$/,
      "$1***:***@$3",
    )
    .replace(
      /^([^/\s:@]+:(?!\s|\d{1,5}\s)[^/@]+(?<!\s|--))@((?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9.-]+)(?::\d{1,5})?)$/,
      "***:***@$2",
    );
  const withScheme = withStandalone.replace(
    /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/\s@]+)@/g,
    (_match, scheme: string, userinfo: string) =>
      `${scheme}${userinfo.includes(":") ? "***:***" : "***"}@`,
  );
  return withScheme.replace(
    /(^|[\s"'(=,])([^/\s:@]+:[^/\s@]+)@(?=[^\s/@])/g,
    "$1***:***@",
  );
}

/**
 * Validate a proxy URL against supported schemes (http, https, socks4, socks5, socks5h).
 * Redacts any credentials in thrown errors.
 */
export function validateProxyUrl(raw: string, field = "proxy"): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${field} URL: value cannot be empty`);
  }
  if (/[\r\n\s]/.test(trimmed)) {
    throw new Error(
      `Invalid ${field} URL "${redactProxyCredentials(trimmed)}": whitespace is not allowed`,
    );
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) {
    throw new Error(
      `Invalid ${field} URL "${redactProxyCredentials(trimmed)}": missing scheme (expected http://, https://, socks4://, socks5://, or socks5h://)`,
    );
  }
  const scheme = `${schemeMatch[1].toLowerCase()}:`;
  if (!(SUPPORTED_PROXY_SCHEMES as readonly string[]).includes(scheme)) {
    throw new Error(
      `Invalid ${field} URL "${redactProxyCredentials(trimmed)}": unsupported scheme "${schemeMatch[1]}://" (expected http://, https://, socks4://, socks5://, or socks5h://)`,
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(
      `Invalid ${field} URL "${redactProxyCredentials(trimmed)}": malformed URL`,
    );
  }
  if (!parsed.hostname) {
    throw new Error(
      `Invalid ${field} URL "${redactProxyCredentials(trimmed)}": missing host`,
    );
  }
  if (parsed.hash) {
    throw new Error(
      `Invalid ${field} URL "${redactProxyCredentials(trimmed)}": unexpected '#' fragment (percent-encode '#' in credentials as %23)`,
    );
  }
  return trimmed;
}

export function hasProxyFields(proxy?: ProxySettings | null): boolean {
  return Boolean(
    proxy &&
      (proxy.http_proxy ||
        proxy.https_proxy ||
        proxy.all_proxy ||
        proxy.no_proxy),
  );
}

export function hasProxyUrlFields(proxy?: ProxySettings | null): boolean {
  if (!proxy) return false;
  return Boolean(
    (typeof proxy.http_proxy === "string" && proxy.http_proxy.trim()) ||
      (typeof proxy.https_proxy === "string" && proxy.https_proxy.trim()) ||
      (typeof proxy.all_proxy === "string" && proxy.all_proxy.trim()),
  );
}

function normalizeProxyFields(raw: UnknownRecord, contextLabel: string): ProxySettings {
  const result: ProxySettings = {};
  for (const field of ["http_proxy", "https_proxy", "all_proxy"] as const) {
    const value = raw[field];
    if (value === undefined || value === null) continue;
    if (typeof value !== "string") {
      throw new Error(`Invalid ${contextLabel}.${field}: expected string`);
    }
    const trimmed = value.trim();
    if (!trimmed) continue;
    result[field] = validateProxyUrl(trimmed, `${contextLabel}.${field}`);
  }

  const noProxy = raw.no_proxy;
  if (noProxy !== undefined && noProxy !== null) {
    if (typeof noProxy !== "string") {
      throw new Error(`Invalid ${contextLabel}.no_proxy: expected string`);
    }
    const trimmed = noProxy.trim();
    if (/[\r\n]/.test(trimmed)) {
      throw new Error(`Invalid ${contextLabel}.no_proxy: newlines are not allowed`);
    }
    if (trimmed) result.no_proxy = trimmed;
  }

  return result;
}

export function normalizeGlobalProxy(raw: unknown): GlobalProxySettings {
  if (!isRecord(raw)) {
    throw new Error("Invalid proxy config: expected table");
  }
  return {
    enabled: raw.enabled === true,
    ...normalizeProxyFields(raw, "proxy"),
  };
}

export function normalizeCliProxy(raw: unknown, cliId?: string): CliProxySettings {
  const label = cliId ? `cli.${cliId}.proxy` : "cli.proxy";
  if (!isRecord(raw)) {
    throw new Error(`Invalid ${label} config: expected table`);
  }
  const rawMode = raw.mode;
  let mode: CliProxyMode = "inherit";
  if (rawMode !== undefined && rawMode !== null) {
    if (
      typeof rawMode !== "string" ||
      !(CLI_PROXY_MODES as readonly string[]).includes(rawMode)
    ) {
      throw new Error(
        `Invalid ${label}.mode "${redactProxyCredentials(String(rawMode))}": expected inherit, custom, or direct`,
      );
    }
    mode = rawMode as CliProxyMode;
  }
  return {
    mode,
    ...normalizeProxyFields(raw, label),
  };
}

export function shouldSerializeCliProxy(proxy?: CliProxySettings | null): boolean {
  return Boolean(proxy && (proxy.mode !== "inherit" || hasProxyFields(proxy)));
}

function cleanActiveFields(proxy?: ProxySettings | null): ProxySettings {
  if (!proxy) return {};
  const clean: ProxySettings = {};
  for (const field of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const) {
    const value = typeof proxy[field] === "string" ? proxy[field].trim() : "";
    if (value) clean[field] = value;
  }
  return clean;
}

/**
 * Resolve effective proxy settings from global [proxy] and per-CLI [cli.<id>.proxy]:
 * - mode='custom' -> use CLI proxy settings
 * - mode='direct' -> explicit direct mode (clears inherited shell proxy vars)
 * - mode='inherit' or omitted -> use global [proxy] if enabled===true, else null
 */
export function resolveEffectiveProxyFromParts(
  globalProxy?: GlobalProxySettings | null,
  cliProxy?: CliProxySettings | null,
): EffectiveProxy | null {
  const mode: CliProxyMode = cliProxy?.mode ?? "inherit";
  if (mode === "direct") return { source: "direct" };

  if (mode === "custom") {
    const fields = cleanActiveFields(cliProxy);
    return hasProxyFields(fields) ? { source: "custom", ...fields } : null;
  }

  if (!globalProxy || globalProxy.enabled !== true) return null;
  const fields = cleanActiveFields(globalProxy);
  return hasProxyFields(fields) ? { source: "global", ...fields } : null;
}

/** Resolve a provider override, requiring an explicit proxy URL in custom mode. */
export function resolveProviderEffectiveProxy(
  globalProxy?: GlobalProxySettings | null,
  providerProxy?: CliProxySettings | null,
): EffectiveProxy | null {
  if (providerProxy?.mode === "custom" && !hasProxyUrlFields(providerProxy)) {
    throw new Error("Custom provider proxy requires at least one proxy URL");
  }
  return resolveEffectiveProxyFromParts(globalProxy, providerProxy);
}

/** Match the explicitly configured bypass list, including wildcard, domain suffix, port and CIDR. */
function matchesNoProxy(url: URL, noProxy?: string): boolean {
  const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  for (const raw of noProxy?.split(/[\s,]+/) ?? []) {
    const entry = raw.toLowerCase();
    if (!entry) continue;
    if (entry === "*") return true;
    if (entry.includes("/")) {
      try {
        const [network, prefix] = ipaddr.parseCIDR(entry);
        const address = ipaddr.parse(hostname);
        if (address.kind() === network.kind() && address.match(network, prefix)) return true;
      } catch {
        // A non-IP target cannot match a CIDR entry.
      }
      continue;
    }
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry);
    if (!match) {
      if (hostname === entry) return true;
      continue;
    }
    if (match[2] && match[2] !== port) continue;
    const host = match[1].replace(/^\*?\.|^\[|\]$/g, "");
    if (hostname === host || (!ipaddr.isValid(host) && hostname.endsWith(`.${host}`))) return true;
  }
  return false;
}

/** Resolve custom provider proxy routing without access to process environment or global settings. */
export function resolveCustomProxyUrl(url: URL, proxy: ProxySettings): URL | null {
  if (matchesNoProxy(url, proxy.no_proxy)) return null;
  const value = (url.protocol === "https:" ? proxy.https_proxy : proxy.http_proxy) || proxy.all_proxy;
  if (!value) throw new Error(`Custom provider proxy has no applicable URL for ${url.protocol}`);
  return new URL(validateProxyUrl(value));
}

export function resolveEffectiveProxy(
  config: ProxyConfigLike | undefined,
  host: CliId,
): EffectiveProxy | null {
  return resolveEffectiveProxyFromParts(config?.proxy, config?.cli?.[host]?.proxy);
}

/**
 * Return a cloned env with proxy variables updated according to effectiveProxy:
 * - source='direct': delete all 8 proxy env vars from the cloned env
 * - source='custom' or 'global' (or active ProxySettings): delete all 8 proxy env vars first,
 *   then set only the configured fields
 * - inactive inherit (null/undefined): return baseEnv unchanged
 */
export function applyProxyEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  effectiveProxy?: ProxySettings | EffectiveProxy | null,
): NodeJS.ProcessEnv {
  if (!effectiveProxy) return baseEnv;

  const isDirect = "source" in effectiveProxy && effectiveProxy.source === "direct";
  const fields = isDirect ? {} : cleanActiveFields(effectiveProxy);
  if (!isDirect && !hasProxyFields(fields)) return baseEnv;

  const env: NodeJS.ProcessEnv = { ...baseEnv };
  for (const key of PROXY_ENV_KEYS) {
    delete env[key];
  }
  if (isDirect) return env;

  if (fields.http_proxy) {
    env.HTTP_PROXY = fields.http_proxy;
    env.http_proxy = fields.http_proxy;
  }
  if (fields.https_proxy) {
    env.HTTPS_PROXY = fields.https_proxy;
    env.https_proxy = fields.https_proxy;
  }
  if (fields.all_proxy) {
    env.ALL_PROXY = fields.all_proxy;
    env.all_proxy = fields.all_proxy;
  }
  if (fields.no_proxy) {
    env.NO_PROXY = fields.no_proxy;
    env.no_proxy = fields.no_proxy;
  }
  return env;
}
