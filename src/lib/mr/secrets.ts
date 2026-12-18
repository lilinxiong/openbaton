import fs from "node:fs";
import { isRecord } from "../../types.js";
import { writeFileAtomicSync } from "../fs-utils.js";
import { mrSecretsPath } from "../paths.js";
import type {
  BrowserCookieEntry,
  HostAuthSessionSummary,
  MrPlatform,
} from "./types.js";

export interface MrHostCookieRecord {
  platform?: MrPlatform;
  updatedAt: number;
  cookies: BrowserCookieEntry[];
}

export interface MrHostTokenRecord {
  token: string;
  updatedAt: number;
}

export interface MrSecretsData {
  engineApiKeys: Record<string, string>;
  hostCookies: Record<string, MrHostCookieRecord>;
  hostTokens: Record<string, MrHostTokenRecord>;
}

export interface MrSecretsOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
}

export type MrSecretsTarget = string | MrSecretsOptions;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function resolveTargetFile(target?: MrSecretsTarget): string {
  if (typeof target === "string") {
    return mrSecretsPath(target);
  }
  if (target?.homeDir) {
    return mrSecretsPath(target.homeDir);
  }
  return mrSecretsPath({ env: target?.env });
}

function emptySecrets(): MrSecretsData {
  return {
    engineApiKeys: {},
    hostCookies: {},
    hostTokens: {},
  };
}

function normalizeHostKey(host: string): string {
  const normalized = host.trim().toLowerCase();
  if (!normalized || FORBIDDEN_KEYS.has(normalized)) {
    throw new Error(`Invalid MR host key "${host}"`);
  }
  return normalized;
}

function normalizeEngineKey(engineId: string): string {
  const normalized = engineId.trim();
  if (!normalized || FORBIDDEN_KEYS.has(normalized)) {
    throw new Error(`Invalid MR engine id "${engineId}"`);
  }
  return normalized;
}

function normalizePlatform(value: unknown): MrPlatform | undefined {
  return value === "gitlab" || value === "github" ? value : undefined;
}

function normalizeCookies(raw: unknown): BrowserCookieEntry[] {
  if (!Array.isArray(raw)) return [];
  const cookies: BrowserCookieEntry[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const name = typeof entry.name === "string" ? entry.name : "";
    const value = typeof entry.value === "string" ? entry.value : "";
    const domain = typeof entry.domain === "string" ? entry.domain : "";
    const cookiePath = typeof entry.path === "string" && entry.path ? entry.path : "/";
    if (!name || !domain) continue;
    cookies.push({
      name,
      value,
      domain,
      path: cookiePath,
      ...(typeof entry.expires === "number" && Number.isFinite(entry.expires)
        ? { expires: entry.expires }
        : {}),
      ...(typeof entry.httpOnly === "boolean" ? { httpOnly: entry.httpOnly } : {}),
      ...(typeof entry.secure === "boolean" ? { secure: entry.secure } : {}),
      ...(typeof entry.sameSite === "string" && entry.sameSite
        ? { sameSite: entry.sameSite }
        : {}),
    });
  }
  return cookies;
}

function normalizeSecrets(raw: unknown): MrSecretsData {
  if (!isRecord(raw)) return emptySecrets();
  const out = emptySecrets();

  if (isRecord(raw.engineApiKeys)) {
    for (const [id, key] of Object.entries(raw.engineApiKeys)) {
      if (FORBIDDEN_KEYS.has(id) || !id.trim()) continue;
      if (typeof key === "string" && key.trim()) {
        out.engineApiKeys[id.trim()] = key.trim();
      }
    }
  }

  if (isRecord(raw.hostCookies)) {
    for (const [host, entry] of Object.entries(raw.hostCookies)) {
      if (FORBIDDEN_KEYS.has(host) || !host.trim() || !isRecord(entry)) continue;
      const platform = normalizePlatform(entry.platform);
      const updatedAt =
        typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
          ? entry.updatedAt
          : 0;
      const cookies = normalizeCookies(entry.cookies);
      out.hostCookies[host.trim().toLowerCase()] = {
        ...(platform ? { platform } : {}),
        updatedAt,
        cookies,
      };
    }
  }

  if (isRecord(raw.hostTokens)) {
    for (const [host, entry] of Object.entries(raw.hostTokens)) {
      if (FORBIDDEN_KEYS.has(host) || !host.trim() || !isRecord(entry)) continue;
      if (typeof entry.token === "string" && entry.token.trim()) {
        const updatedAt =
          typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)
            ? entry.updatedAt
            : 0;
        out.hostTokens[host.trim().toLowerCase()] = {
          token: entry.token.trim(),
          updatedAt,
        };
      }
    }
  }

  return out;
}

export function loadMrSecrets(target?: MrSecretsTarget): MrSecretsData {
  const file = resolveTargetFile(target);
  if (!fs.existsSync(file)) {
    return emptySecrets();
  }
  const rawText = fs.readFileSync(file, "utf8").trim();
  if (!rawText) {
    return emptySecrets();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    throw new Error(
      `Failed to parse ${file}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return normalizeSecrets(parsed);
}

export function saveMrSecrets(
  secrets: MrSecretsData,
  target?: MrSecretsTarget,
): string {
  const file = resolveTargetFile(target);
  const normalized = normalizeSecrets(secrets);
  writeFileAtomicSync(file, `${JSON.stringify(normalized, null, 2)}\n`, {
    dirMode: 0o700,
    fileMode: 0o600,
  });
  if (process.platform !== "win32") {
    fs.chmodSync(file, 0o600);
  }
  return file;
}

export function setEngineApiKey(
  engineId: string,
  apiKey: string,
  target?: MrSecretsTarget,
): MrSecretsData {
  const id = normalizeEngineKey(engineId);
  const trimmedKey = apiKey.trim();
  if (!trimmedKey) {
    throw new Error(`API key for engine "${id}" cannot be empty`);
  }
  const secrets = loadMrSecrets(target);
  secrets.engineApiKeys[id] = trimmedKey;
  saveMrSecrets(secrets, target);
  return secrets;
}

export function deleteEngineApiKey(
  engineId: string,
  target?: MrSecretsTarget,
): boolean {
  const id = normalizeEngineKey(engineId);
  const secrets = loadMrSecrets(target);
  if (!(id in secrets.engineApiKeys)) {
    return false;
  }
  delete secrets.engineApiKeys[id];
  saveMrSecrets(secrets, target);
  return true;
}

export function getEngineApiKey(
  engineId: string,
  target?: MrSecretsTarget,
): string | undefined {
  const id = normalizeEngineKey(engineId);
  const secrets = loadMrSecrets(target);
  return secrets.engineApiKeys[id];
}

export function providerSecretKey(providerId: string): string {
  const normalizedId = normalizeEngineKey(providerId);
  if (normalizedId.includes(":")) {
    throw new Error(`Invalid provider id "${providerId}"`);
  }
  return `provider:${normalizedId}`;
}

export function setProviderApiKey(
  providerId: string,
  apiKey: string,
  target?: MrSecretsTarget,
): MrSecretsData {
  return setEngineApiKey(providerSecretKey(providerId), apiKey, target);
}

export function getProviderApiKey(
  providerId: string,
  target?: MrSecretsTarget,
): string | undefined {
  return getEngineApiKey(providerSecretKey(providerId), target);
}

export function deleteProviderApiKey(
  providerId: string,
  target?: MrSecretsTarget,
): boolean {
  return deleteEngineApiKey(providerSecretKey(providerId), target);
}

export function maskSecret(secret: string | undefined | null): string {
  if (!secret) return "";
  const trimmed = secret.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return "****";
  if (trimmed.length < 12) {
    return `${trimmed.slice(0, 2)}...${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`;
}

export interface SetHostCookiesOptions extends MrSecretsOptions {
  platform?: MrPlatform;
  updatedAt?: number;
}

export function setHostCookies(
  host: string,
  cookies: BrowserCookieEntry[],
  optionsOrPlatform?: SetHostCookiesOptions | MrPlatform,
  target?: MrSecretsTarget,
): MrSecretsData {
  const normalizedHost = normalizeHostKey(host);
  const opts: SetHostCookiesOptions =
    typeof optionsOrPlatform === "string"
      ? {
          platform: optionsOrPlatform,
          ...(typeof target === "string" ? { homeDir: target } : target),
        }
      : {
          ...optionsOrPlatform,
          ...(typeof target === "string" ? { homeDir: target } : target),
        };
  const resolvedTarget: MrSecretsTarget | undefined = opts.homeDir
    ? opts.homeDir
    : opts.env
      ? { env: opts.env }
      : undefined;

  const secrets = loadMrSecrets(resolvedTarget);
  const existing = secrets.hostCookies[normalizedHost];
  const platform = normalizePlatform(opts.platform) ?? existing?.platform;
  const updatedAt =
    typeof opts.updatedAt === "number" && Number.isFinite(opts.updatedAt)
      ? opts.updatedAt
      : Date.now();
  secrets.hostCookies[normalizedHost] = {
    ...(platform ? { platform } : {}),
    updatedAt,
    cookies: normalizeCookies(cookies),
  };
  saveMrSecrets(secrets, resolvedTarget);
  return secrets;
}

export function getHostCookies(
  host: string,
  target?: MrSecretsTarget,
): MrHostCookieRecord | undefined {
  const normalizedHost = normalizeHostKey(host);
  const secrets = loadMrSecrets(target);
  return secrets.hostCookies[normalizedHost];
}

export function setHostToken(
  host: string,
  token: string,
  target?: MrSecretsTarget,
  updatedAt = Date.now(),
): MrSecretsData {
  const normalizedHost = normalizeHostKey(host);
  const trimmedToken = token.trim();
  if (!trimmedToken) {
    throw new Error(`Token for host "${normalizedHost}" cannot be empty`);
  }
  const secrets = loadMrSecrets(target);
  secrets.hostTokens[normalizedHost] = {
    token: trimmedToken,
    updatedAt,
  };
  saveMrSecrets(secrets, target);
  return secrets;
}

export function getHostToken(
  host: string,
  target?: MrSecretsTarget,
): string | undefined {
  const normalizedHost = normalizeHostKey(host);
  const secrets = loadMrSecrets(target);
  return secrets.hostTokens[normalizedHost]?.token;
}

export function clearHostAuth(host: string, target?: MrSecretsTarget): boolean {
  const normalizedHost = normalizeHostKey(host);
  const secrets = loadMrSecrets(target);
  const hadCookies = normalizedHost in secrets.hostCookies;
  const hadToken = normalizedHost in secrets.hostTokens;
  if (!hadCookies && !hadToken) {
    return false;
  }
  delete secrets.hostCookies[normalizedHost];
  delete secrets.hostTokens[normalizedHost];
  saveMrSecrets(secrets, target);
  return true;
}

export function listHostAuthSummaries(
  target?: MrSecretsTarget,
): HostAuthSessionSummary[] {
  const secrets = loadMrSecrets(target);
  const hosts = new Set([
    ...Object.keys(secrets.hostCookies),
    ...Object.keys(secrets.hostTokens),
  ]);
  const summaries: HostAuthSessionSummary[] = [];
  for (const host of [...hosts].sort()) {
    const cookieRec = secrets.hostCookies[host];
    const tokenRec = secrets.hostTokens[host];
    const cookieCount = cookieRec?.cookies.length ?? 0;
    const hasCookies = cookieCount > 0;
    const hasToken = Boolean(tokenRec?.token);
    const cookieUpdated = cookieRec?.updatedAt;
    const tokenUpdated = tokenRec?.updatedAt;
    const updatedAt =
      cookieUpdated !== undefined && tokenUpdated !== undefined
        ? Math.max(cookieUpdated, tokenUpdated)
        : (cookieUpdated ?? tokenUpdated);
    let source: HostAuthSessionSummary["source"];
    if (hasCookies && (!hasToken || (cookieUpdated ?? 0) >= (tokenUpdated ?? 0))) {
      source = "browser";
    } else if (hasToken) {
      source = "token";
    }
    summaries.push({
      host,
      ...(cookieRec?.platform ? { platform: cookieRec.platform } : {}),
      hasCookies,
      cookieCount,
      hasToken,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(source ? { source } : {}),
    });
  }
  return summaries;
}
