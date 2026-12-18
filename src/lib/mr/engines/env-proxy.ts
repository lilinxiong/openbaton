import { spawnSync } from "node:child_process";
import type { CliId } from "../../../adapters/contract.js";
import type { Config } from "../../config.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
  resolveEffectiveProxy,
  resolveEffectiveProxyFromParts,
  type ProxySettings,
} from "../../proxy.js";
import type { MrReviewEngineConfig } from "../types.js";
import { MR_AUTH_ENV_KEYS } from "./types.js";

const MACOS_PROXY_CACHE_TTL_MS = 30_000;
let macOsProxyCache: { expiresAt: number; value: ProxySettings | null } | null = null;

/** Clear the cached macOS `scutil --proxy` lookup result. */
export function clearMacOsSystemProxyCache(): void {
  macOsProxyCache = null;
}

function formatProxyHostPort(
  host: string,
  port: string,
  scheme: "http" | "socks5",
): string | undefined {
  const cleanHost = host.trim();
  const portNum = Number.parseInt(port.trim(), 10);
  if (!cleanHost || !Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) {
    return undefined;
  }
  const formattedHost =
    cleanHost.includes(":") && !cleanHost.startsWith("[") ? `[${cleanHost}]` : cleanHost;
  return `${scheme}://${formattedHost}:${portNum}`;
}

/** Parse `scutil --proxy` stdout into normalized proxy settings, or `null` if none are active. */
export function parseScutilProxyOutput(stdout: string): ProxySettings | null {
  if (!stdout.trim()) return null;
  const scalar = (key: string): string | undefined => {
    const match = stdout.match(new RegExp(`^\\s*${key}\\s*:\\s*(\\S+)\\s*$`, "m"));
    return match?.[1]?.trim();
  };

  const settings: ProxySettings = {};
  if (scalar("HTTPEnable") === "1") {
    const host = scalar("HTTPProxy");
    const port = scalar("HTTPPort");
    if (host && port) {
      const url = formatProxyHostPort(host, port, "http");
      if (url) settings.http_proxy = url;
    }
  }
  if (scalar("HTTPSEnable") === "1") {
    const host = scalar("HTTPSProxy");
    const port = scalar("HTTPSPort");
    if (host && port) {
      const url = formatProxyHostPort(host, port, "http");
      if (url) settings.https_proxy = url;
    }
  }
  if (scalar("SOCKSEnable") === "1") {
    const host = scalar("SOCKSProxy");
    const port = scalar("SOCKSPort");
    if (host && port) {
      const url = formatProxyHostPort(host, port, "socks5");
      if (url) settings.all_proxy = url;
    }
  }

  if (!hasProxyUrlFields(settings)) return null;

  const exceptionsMatch = stdout.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/m);
  if (exceptionsMatch?.[1]) {
    const entries: string[] = [];
    for (const line of exceptionsMatch[1].split(/\r?\n/)) {
      const itemMatch = line.match(/^\s*\d+\s*:\s*(\S+)\s*$/);
      const item = itemMatch?.[1]?.trim();
      if (item && item !== "<local>") {
        entries.push(item);
      }
    }
    if (entries.length > 0) {
      settings.no_proxy = entries.join(",");
    }
  }

  return settings;
}

/** Resolve macOS system proxy settings via `scutil --proxy` with a 30s cache. */
export function resolveMacOsSystemProxy(options?: {
  now?: number;
  scutilRunner?: () => string | null;
}): ProxySettings | null {
  if (options?.scutilRunner) {
    const raw = options.scutilRunner();
    return raw ? parseScutilProxyOutput(raw) : null;
  }
  if (process.platform !== "darwin") return null;

  const now = options?.now ?? Date.now();
  if (macOsProxyCache && now < macOsProxyCache.expiresAt) {
    return macOsProxyCache.value;
  }

  let parsed: ProxySettings | null = null;
  try {
    const res = spawnSync("/usr/sbin/scutil", ["--proxy"], {
      encoding: "utf8",
      timeout: 1_500,
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (!res.error && res.status === 0 && typeof res.stdout === "string") {
      parsed = parseScutilProxyOutput(res.stdout);
    }
  } catch {
    parsed = null;
  }

  macOsProxyCache = {
    expiresAt: now + MACOS_PROXY_CACHE_TTL_MS,
    value: parsed,
  };
  return parsed;
}

function hasEnvProxyConfigured(env: NodeJS.ProcessEnv): boolean {
  return Boolean(
    env.HTTP_PROXY?.trim() ||
      env.http_proxy?.trim() ||
      env.HTTPS_PROXY?.trim() ||
      env.https_proxy?.trim() ||
      env.ALL_PROXY?.trim() ||
      env.all_proxy?.trim(),
  );
}

/** Build a clean child environment for local CLI engines with proxy fallback resolution. */
export function buildLocalCliEnv(
  engine: MrReviewEngineConfig,
  config: Config,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options?: { macOsProxyResolver?: () => ProxySettings | null },
): NodeJS.ProcessEnv {
  const stripped = stripMrAuthEnv(baseEnv);
  if (engine.useProxy === false) {
    return applyProxyEnv(stripped, { source: "direct" });
  }
  const globalProxy = resolveEffectiveProxyFromParts(config.proxy, undefined);
  if (globalProxy && hasProxyUrlFields(globalProxy)) {
    return applyProxyEnv(stripped, globalProxy);
  }
  if (hasEnvProxyConfigured(stripped)) {
    return stripped;
  }
  const sysProxy = (options?.macOsProxyResolver ?? resolveMacOsSystemProxy)();
  if (sysProxy && hasProxyUrlFields(sysProxy)) {
    return applyProxyEnv(stripped, sysProxy);
  }
  return stripped;
}

/** Remove MR host auth tokens from a process environment copy. */
export function stripMrAuthEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cloned: NodeJS.ProcessEnv = { ...baseEnv };
  const blockedLower = new Set(MR_AUTH_ENV_KEYS.map((k) => k.toLowerCase()));
  for (const key of Object.keys(cloned)) {
    if (blockedLower.has(key.toLowerCase())) {
      delete cloned[key];
    }
  }
  return cloned;
}

/** Build a clean child environment for built-in CLI review invocations. */
export function buildCliReviewEnv(
  config: Config,
  cliId: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const stripped = stripMrAuthEnv(baseEnv);
  const effectiveProxy = resolveEffectiveProxy(config, cliId as CliId);
  return applyProxyEnv(stripped, effectiveProxy);
}

export function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const message =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "Review request aborted";
  return Object.assign(new Error(message), { name: "AbortError" });
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function resolveEffectiveIdleTimeoutMs(
  timeoutMs: number,
  explicitIdleMs?: number,
): number {
  if (explicitIdleMs !== undefined) return Math.max(1, explicitIdleMs);
  return timeoutMs < 10_000 ? Math.max(1, timeoutMs) : Math.max(timeoutMs, 120_000);
}

export function resolveEffectiveTotalTimeoutMs(
  timeoutMs: number,
  explicitTotalMs?: number,
  explicitIdleMs?: number,
): number {
  if (explicitTotalMs !== undefined) return Math.max(1, explicitTotalMs);
  if (timeoutMs < 10_000 && explicitIdleMs === undefined) {
    return Math.max(1, timeoutMs);
  }
  return Math.max(timeoutMs * 4, 360_000);
}

export function redactSecret(text: string, secret: string): string {
  const safe = redactProxyCredentials(text);
  return secret ? safe.split(secret).join("***") : safe;
}
