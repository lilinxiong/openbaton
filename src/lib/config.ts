import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CodedError, UnknownRecord } from "../types.js";
import type { CliId } from "../adapters/registry.js";
import { configPath } from "./paths.js";
import {
  hasProxyFields,
  normalizeCliProxy,
  normalizeGlobalProxy,
  shouldSerializeCliProxy,
  type CliProxyMode,
  type CliProxySettings,
  type GlobalProxySettings,
  type ProxySettings,
} from "./proxy.js";
import { parseToml, stringifyToml } from "./toml.js";

export type {
  CliProxyMode,
  CliProxySettings,
  GlobalProxySettings,
  ProxySettings,
};

export const CONFIG_SCHEMA_VERSION = 4;
export const DEFAULT_SUBAGENTS = 3;
export const MAX_SUBAGENTS = 20;
export function validateSubagents(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > MAX_SUBAGENTS)
    throw new Error(`max_concurrent_subagents must be an integer from 1 to ${MAX_SUBAGENTS}`);
  return value;
}
export interface CliProfileSettings {
  enabled: boolean;
  auto_trigger?: boolean;
  max_concurrent_subagents?: number;
  execution_models?: string[];
  implementation_models?: string[];
  investigation_models?: string[];
  review_models?: string[];
  proxy?: CliProxySettings;
}
export type CliProfiles = Partial<Record<CliId, CliProfileSettings>>;
export interface Config {
  schema_version: number;
  proxy?: GlobalProxySettings;
  cli: CliProfiles;
}
export interface ConfigEnvOptions {
  env?: NodeJS.ProcessEnv;
}

export function isUnknownRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
export function emptyConfig(): Config {
  return { schema_version: CONFIG_SCHEMA_VERSION, cli: {} };
}
export function emptyCliProfile(): CliProfileSettings {
  return { enabled: false };
}

function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.map((item) => String(item || "").trim()).filter(Boolean),
        ),
      ]
    : [];
}
function normalizeCliProfile(value: unknown, hostId?: string): CliProfileSettings {
  const profile = isUnknownRecord(value) ? value : {};
  const optional = (
    name: "execution_models" | "implementation_models" | "investigation_models" | "review_models",
  ) => {
    const models = stringList(profile[name]);
    return models.length ? { [name]: models } : {};
  };
  const rawProxy = isUnknownRecord(profile.proxy)
    ? normalizeCliProxy(profile.proxy, hostId)
    : undefined;
  const proxy = rawProxy && shouldSerializeCliProxy(rawProxy) ? rawProxy : undefined;
  return {
    enabled: profile.enabled === true,
    ...(profile.auto_trigger === true ? { auto_trigger: true } : {}),
    ...(profile.max_concurrent_subagents === undefined ? {} : {
      max_concurrent_subagents: validateSubagents(profile.max_concurrent_subagents),
    }),
    ...optional("execution_models"),
    ...optional("implementation_models"),
    ...optional("investigation_models"),
    ...optional("review_models"),
    ...(proxy ? { proxy } : {}),
  };
}
const CLI_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/i;
const FORBIDDEN_CLI_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function validateCliKey(id: string): void {
  if (
    !id ||
    FORBIDDEN_CLI_KEYS.has(id) ||
    !CLI_KEY_RE.test(id) ||
    id.split(".").some((segment) => !segment || FORBIDDEN_CLI_KEYS.has(segment))
  ) {
    throw new Error(`Invalid CLI key "${id}"`);
  }
}

export function normalizeConfig(raw: unknown): Config {
  const source = isUnknownRecord(raw) ? raw : {};
  const rawProxy = isUnknownRecord(source.proxy)
    ? normalizeGlobalProxy(source.proxy)
    : undefined;
  const proxy =
    rawProxy && (rawProxy.enabled || hasProxyFields(rawProxy))
      ? rawProxy
      : undefined;
  const cli = isUnknownRecord(source.cli) ? source.cli : {};
  const profiles: CliProfiles = {};
  for (const [id, value] of Object.entries(cli)) {
    validateCliKey(id);
    if (isUnknownRecord(value)) profiles[id] = normalizeCliProfile(value, id);
  }
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    ...(proxy ? { proxy } : {}),
    cli: profiles,
  };
}
export function cliProfileForHost(
  config: Pick<Config, "cli">,
  host: CliId,
): CliProfileSettings {
  return config.cli[host] || emptyCliProfile();
}
function serializeProxyFields(proxy: ProxySettings): UnknownRecord {
  return {
    ...(proxy.http_proxy ? { http_proxy: proxy.http_proxy } : {}),
    ...(proxy.https_proxy ? { https_proxy: proxy.https_proxy } : {}),
    ...(proxy.all_proxy ? { all_proxy: proxy.all_proxy } : {}),
    ...(proxy.no_proxy ? { no_proxy: proxy.no_proxy } : {}),
  };
}
function serializeConfig(config: Config): UnknownRecord {
  const proxy =
    config.proxy && (config.proxy.enabled || hasProxyFields(config.proxy))
      ? {
          enabled: config.proxy.enabled,
          ...serializeProxyFields(config.proxy),
        }
      : undefined;
  const cli: UnknownRecord = {};
  for (const [id, profile] of Object.entries(config.cli))
    if (profile)
      cli[id] = {
        enabled: profile.enabled,
        ...(profile.auto_trigger === true ? { auto_trigger: true } : {}),
        ...(profile.max_concurrent_subagents === undefined ? {} : {
          max_concurrent_subagents: profile.max_concurrent_subagents,
        }),
        ...(profile.execution_models?.length
          ? { execution_models: profile.execution_models }
          : {}),
        ...(profile.implementation_models?.length
          ? { implementation_models: profile.implementation_models }
          : {}),
        ...(profile.investigation_models?.length
          ? { investigation_models: profile.investigation_models }
          : {}),
        ...(profile.review_models?.length
          ? { review_models: profile.review_models }
          : {}),
        ...(profile.proxy && shouldSerializeCliProxy(profile.proxy)
          ? {
              proxy: {
                mode: profile.proxy.mode,
                ...serializeProxyFields(profile.proxy),
              },
            }
          : {}),
      };
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    ...(proxy ? { proxy } : {}),
    cli,
  };
}
export function loadConfig(
  cwd: string,
  options: ConfigEnvOptions = {},
): Config {
  const file = configPath(cwd, { env: options.env });
  if (!fs.existsSync(file)) {
    const error = new Error(
      `baton is not initialized here (missing ${file}). Run: baton init`,
    ) as CodedError;
    error.code = "BATON_NOT_INITIALIZED";
    throw error;
  }
  return normalizeConfig(parseToml(fs.readFileSync(file, "utf8")));
}
export function saveConfig(
  cwd: string,
  config: unknown,
  options: ConfigEnvOptions = {},
): string {
  const file = configPath(cwd, { env: options.env });
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(
      temporary,
      stringifyToml(serializeConfig(normalizeConfig(config))),
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
  return file;
}
