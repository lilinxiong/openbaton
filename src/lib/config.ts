import fs from "node:fs";
import { isRecord, type CodedError, type UnknownRecord } from "../types.js";
import type { CliId } from "../adapters/registry.js";
import { writeFileAtomicSync } from "./fs-utils.js";
import {
  type MrApiEnginePreset,
  type MrApiEngineProtocol,
  type MrCollaborationMode,
  type MrConfig,
  type MrDiffMode,
  type MrLocalCliPreset,
  type MrReviewEngineConfig,
  type MrReviewEngineKind,
  type MrShortcutAction,
  type MrShortcutsConfig,
  type MrTreeViewMode,
  type MrViewPrefs,
} from "./mr/types.js";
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
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCollaborationMode,
  MrConfig,
  MrDiffMode,
  MrLocalCliPreset,
  MrReviewEngineConfig,
  MrReviewEngineKind,
  MrShortcutAction,
  MrShortcutsConfig,
  MrTreeViewMode,
  MrViewPrefs,
  ProxySettings,
};

export const CONFIG_SCHEMA_VERSION = 4;
export const DEFAULT_SUBAGENTS = 3;
export const MAX_SUBAGENTS = 20;
export const WATCHDOG_INTERVAL_OPTIONS = [0, 60, 90, 120, 180, 300] as const;
export type WatchdogIntervalSec = (typeof WATCHDOG_INTERVAL_OPTIONS)[number];
export const DEFAULT_WATCHDOG_INTERVAL_SEC: WatchdogIntervalSec = 90;

export function validateWatchdogInterval(value: unknown): WatchdogIntervalSec {
  if (
    typeof value !== "number" ||
    !(WATCHDOG_INTERVAL_OPTIONS as readonly number[]).includes(value)
  ) {
    throw new Error(
      `watchdog_interval_sec must be one of ${WATCHDOG_INTERVAL_OPTIONS.join(", ")}`,
    );
  }
  return value as WatchdogIntervalSec;
}

export function effectiveWatchdogIntervalSec(
  profile?: CliProfileSettings,
): WatchdogIntervalSec {
  return profile?.watchdog_interval_sec ?? DEFAULT_WATCHDOG_INTERVAL_SEC;
}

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
  fallback_models?: string[];
  fallback_to_root?: boolean;
  watchdog_interval_sec?: WatchdogIntervalSec;
  proxy?: CliProxySettings;
}
export type CliProfiles = Partial<Record<CliId, CliProfileSettings>>;
export interface CodeRabbitPluginConfig {
  enabled: boolean;
  disclaimer_accepted_at?: string;
  allowed_hosts: string[];
}
export interface PluginsConfig {
  coderabbit?: CodeRabbitPluginConfig;
}
export interface Config {
  schema_version: number;
  proxy?: GlobalProxySettings;
  cli: CliProfiles;
  mr?: MrConfig;
  plugins?: PluginsConfig;
}
export interface ConfigEnvOptions {
  env?: NodeJS.ProcessEnv;
}

export const MR_COLLABORATION_MODES = ["cross_review", "load_balance"] as const;
export const MR_ENGINE_KINDS = ["builtin-cli", "local-cli", "api-key", "plugin"] as const;
export const MR_LOCAL_CLI_PRESETS = ["gemini-api", "custom"] as const;
export const MR_API_PROTOCOLS = ["openai-compatible", "gemini", "anthropic"] as const;
export const MR_API_PRESETS = [
  "deepseek",
  "kimi",
  "gemini",
  "openai",
  "anthropic",
  "custom",
] as const;
export const DEFAULT_MR_SYNTHESIZER_ENGINE_ID = "codex";
export const DEFAULT_MR_MAX_CONCURRENCY = 2;
export const DEFAULT_MR_TIMEOUT_SEC = 90;
export const MIN_MR_DIFF_FONT_SIZE = 11;
export const MAX_MR_DIFF_FONT_SIZE = 22;
export const DEFAULT_MR_DIFF_FONT_SIZE = 13;

export const MR_SHORTCUT_ACTIONS = [
  "search",
  "next_file",
  "prev_file",
  "toggle_read",
  "file_comment",
  "toggle_wrap",
  "font_increase",
  "font_decrease",
  "font_reset",
  "save_comment",
] as const satisfies readonly MrShortcutAction[];

export const DEFAULT_MR_SHORTCUTS: MrShortcutsConfig = {
  search: "/",
  next_file: "j",
  prev_file: "k",
  toggle_read: "r",
  file_comment: "c",
  toggle_wrap: "w",
  font_increase: "Mod+=",
  font_decrease: "Mod+-",
  font_reset: "Mod+0",
  save_comment: "Mod+Enter",
};

export function normalizeMrShortcuts(raw: unknown): MrShortcutsConfig {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_MR_SHORTCUTS };
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid mr.shortcuts: expected table");
  }
  const out = {} as MrShortcutsConfig;
  for (const action of MR_SHORTCUT_ACTIONS) {
    const val = raw[action];
    if (val === undefined || val === null) {
      out[action] = DEFAULT_MR_SHORTCUTS[action];
    } else if (typeof val !== "string") {
      throw new Error(`mr.shortcuts.${action} must be a string`);
    } else {
      out[action] = val.trim();
    }
  }
  return out;
}

export const MR_DIFF_MODES = ["split", "unified"] as const satisfies readonly MrDiffMode[];
export const MR_TREE_VIEW_MODES = ["tree", "flat"] as const satisfies readonly MrTreeViewMode[];

export function normalizeMrDiffFontSize(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_MR_DIFF_FONT_SIZE;
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error("mr.diff_font_size must be a finite number");
  }
  return Math.min(MAX_MR_DIFF_FONT_SIZE, Math.max(MIN_MR_DIFF_FONT_SIZE, Math.round(value)));
}

export function normalizeMrViewPrefs(raw: unknown): MrViewPrefs | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw new Error("Invalid mr.view_prefs: expected table");
  }

  const out: MrViewPrefs = {};
  if (raw.diff_mode !== undefined && raw.diff_mode !== null) {
    out.diff_mode = validateEnum(raw.diff_mode, MR_DIFF_MODES, "mr.view_prefs.diff_mode");
  }
  if (raw.view_mode !== undefined && raw.view_mode !== null) {
    out.view_mode = validateEnum(raw.view_mode, MR_TREE_VIEW_MODES, "mr.view_prefs.view_mode");
  }

  const boolFields = [
    "wrap_lines",
    "unread_only",
    "hide_pure_move",
    "sort_by_churn",
    "main_sidebar_collapsed",
    "show_none_findings",
  ] as const;
  for (const field of boolFields) {
    const val = raw[field];
    if (val !== undefined && val !== null) {
      if (typeof val !== "boolean") {
        throw new Error(`mr.view_prefs.${field} must be a boolean`);
      }
      out[field] = val;
    }
  }

  if (raw.sidebar_width !== undefined && raw.sidebar_width !== null) {
    if (typeof raw.sidebar_width !== "number" || !Number.isFinite(raw.sidebar_width) || raw.sidebar_width <= 0) {
      throw new Error("mr.view_prefs.sidebar_width must be a positive finite number");
    }
    out.sidebar_width = Math.min(800, Math.max(120, Math.round(raw.sidebar_width)));
  }

  return Object.keys(out).length > 0 ? out : undefined;
}

export function defaultMrConfig(): MrConfig {
  return {
    enabled: false,
    auto_review: true,
    mode: "cross_review",
    synthesizer_enabled: true,
    synthesizer_engine_id: DEFAULT_MR_SYNTHESIZER_ENGINE_ID,
    max_concurrency: DEFAULT_MR_MAX_CONCURRENCY,
    timeout_sec: DEFAULT_MR_TIMEOUT_SEC,
    diff_font_size: DEFAULT_MR_DIFF_FONT_SIZE,
    shortcuts: { ...DEFAULT_MR_SHORTCUTS },
    workspace_dirs: [],
    engines: [],
  };
}

function emptyCliProfile(): CliProfileSettings {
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
  const profile = isRecord(value) ? value : {};
  const optional = (
    name:
      | "execution_models"
      | "implementation_models"
      | "investigation_models"
      | "review_models"
      | "fallback_models",
  ) => {
    const models = stringList(profile[name]);
    return models.length ? { [name]: models } : {};
  };
  const rawProxy = isRecord(profile.proxy)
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
    ...optional("fallback_models"),
    ...(profile.fallback_to_root === true ? { fallback_to_root: true } : {}),
    ...(profile.watchdog_interval_sec === undefined ? {} : {
      watchdog_interval_sec: validateWatchdogInterval(profile.watchdog_interval_sec),
    }),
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

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function validateEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  field: string,
): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`${field} must be one of ${allowed.join(", ")}`);
  }
  return value as T[number];
}

function validatePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${field} must be a positive integer`);
  }
  return value;
}

function normalizeMrEngine(raw: unknown, index: number): MrReviewEngineConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid mr.engines[${index}]: expected table`);
  }
  const id = optionalTrimmedString(raw.id);
  if (!id || FORBIDDEN_CLI_KEYS.has(id)) {
    throw new Error(`Invalid mr.engines[${index}].id: expected non-empty string`);
  }
  const name = optionalTrimmedString(raw.name) ?? id;
  const cli = optionalTrimmedString(raw.cli);
  const rawCliPreset = raw.cliPreset ?? raw.cli_preset;
  const cliPreset =
    rawCliPreset !== undefined && rawCliPreset !== null && rawCliPreset !== ""
      ? validateEnum(rawCliPreset, MR_LOCAL_CLI_PRESETS, `mr.engines[${index}].cliPreset`)
      : undefined;
  const command = optionalTrimmedString(raw.command);
  let args: string[] | undefined;
  if (raw.args !== undefined && raw.args !== null) {
    if (!Array.isArray(raw.args) || raw.args.some((item) => typeof item !== "string")) {
      throw new Error(`Invalid mr.engines[${index}].args: expected array of strings`);
    }
    const cleaned = raw.args.map((item) => item.trim()).filter(Boolean);
    if (cleaned.length > 0) {
      args = cleaned;
    }
  }
  const kind: MrReviewEngineKind =
    raw.kind === undefined || raw.kind === null
      ? cli
        ? "builtin-cli"
        : cliPreset || command
          ? "local-cli"
          : "api-key"
      : validateEnum(raw.kind, MR_ENGINE_KINDS, `mr.engines[${index}].kind`);
  const enabled = raw.enabled === true;
  const protocol =
    raw.protocol !== undefined && raw.protocol !== null && raw.protocol !== ""
      ? validateEnum(raw.protocol, MR_API_PROTOCOLS, `mr.engines[${index}].protocol`)
      : undefined;
  const preset =
    raw.preset !== undefined && raw.preset !== null && raw.preset !== ""
      ? validateEnum(raw.preset, MR_API_PRESETS, `mr.engines[${index}].preset`)
      : undefined;
  const baseUrl = optionalTrimmedString(raw.baseUrl ?? raw.base_url);
  const model = optionalTrimmedString(raw.model);
  const rawUseProxy = raw.useProxy ?? raw.use_proxy;
  if (rawUseProxy !== undefined && typeof rawUseProxy !== "boolean") {
    throw new Error(`mr.engines[${index}].useProxy must be a boolean`);
  }

  return {
    id,
    name,
    kind,
    enabled,
    ...(cli ? { cli } : {}),
    ...(cliPreset ? { cliPreset } : {}),
    ...(command ? { command } : {}),
    ...(args?.length ? { args } : {}),
    ...(protocol ? { protocol } : {}),
    ...(preset ? { preset } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    ...(typeof rawUseProxy === "boolean" ? { useProxy: rawUseProxy } : {}),
  };
}

export function normalizeMrConfig(raw: unknown): MrConfig {
  if (!isRecord(raw)) {
    throw new Error("Invalid mr config: expected table");
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error("mr.enabled must be a boolean");
  }
  if (raw.auto_review !== undefined && typeof raw.auto_review !== "boolean") {
    throw new Error("mr.auto_review must be a boolean");
  }
  const auto_review =
    typeof raw.auto_review === "boolean" ? raw.auto_review : true;
  if (
    raw.synthesizer_enabled !== undefined &&
    typeof raw.synthesizer_enabled !== "boolean"
  ) {
    throw new Error("mr.synthesizer_enabled must be a boolean");
  }
  const synthesizer_enabled =
    typeof raw.synthesizer_enabled === "boolean" ? raw.synthesizer_enabled : true;
  const mode: MrCollaborationMode =
    raw.mode === undefined || raw.mode === null
      ? "cross_review"
      : validateEnum(raw.mode, MR_COLLABORATION_MODES, "mr.mode");
  const synthesizer_engine_id =
    optionalTrimmedString(raw.synthesizer_engine_id) ??
    DEFAULT_MR_SYNTHESIZER_ENGINE_ID;
  const max_concurrency =
    raw.max_concurrency === undefined
      ? DEFAULT_MR_MAX_CONCURRENCY
      : validatePositiveInt(raw.max_concurrency, "mr.max_concurrency");
  const timeout_sec =
    raw.timeout_sec === undefined
      ? DEFAULT_MR_TIMEOUT_SEC
      : validatePositiveInt(raw.timeout_sec, "mr.timeout_sec");
  const diff_font_size = normalizeMrDiffFontSize(raw.diff_font_size);
  const shortcuts = normalizeMrShortcuts(raw.shortcuts);
  const view_prefs = normalizeMrViewPrefs(raw.view_prefs);
  const workspace_dirs = stringList(raw.workspace_dirs);
  if (raw.engines !== undefined && !Array.isArray(raw.engines)) {
    throw new Error("Invalid mr.engines: expected array");
  }
  const rawEngines: unknown[] = Array.isArray(raw.engines) ? raw.engines : [];
  const engines: MrReviewEngineConfig[] = [];
  const seenIds = new Set<string>();
  for (const [index, entry] of rawEngines.entries()) {
    const engine = normalizeMrEngine(entry, index);
    if (seenIds.has(engine.id)) {
      throw new Error(`Duplicate mr.engines id "${engine.id}"`);
    }
    seenIds.add(engine.id);
    engines.push(engine);
  }

  return {
    enabled: raw.enabled === true,
    auto_review,
    mode,
    synthesizer_enabled,
    synthesizer_engine_id,
    max_concurrency,
    timeout_sec,
    diff_font_size,
    shortcuts,
    ...(view_prefs ? { view_prefs } : {}),
    workspace_dirs,
    engines,
  };
}

const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const IPV6_BRACKET_RE = /^\[[0-9a-f:]+\]$/i;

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
    throw new Error(`Invalid git host "${raw}": paths, query strings, and credentials are not allowed`);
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

export function defaultCodeRabbitPluginConfig(): CodeRabbitPluginConfig {
  return {
    enabled: false,
    allowed_hosts: [],
  };
}

export function normalizeCodeRabbitPluginConfig(raw: unknown): CodeRabbitPluginConfig {
  if (!isRecord(raw)) {
    throw new Error("Invalid plugins.coderabbit config: expected table");
  }
  if (raw.enabled !== undefined && typeof raw.enabled !== "boolean") {
    throw new Error("plugins.coderabbit.enabled must be a boolean");
  }
  let disclaimer_accepted_at: string | undefined;
  if (raw.disclaimer_accepted_at !== undefined && raw.disclaimer_accepted_at !== null) {
    if (typeof raw.disclaimer_accepted_at !== "string") {
      throw new Error("plugins.coderabbit.disclaimer_accepted_at must be a string");
    }
    const trimmed = raw.disclaimer_accepted_at.trim();
    if (trimmed) {
      disclaimer_accepted_at = trimmed;
    }
  }
  if (raw.allowed_hosts !== undefined && raw.allowed_hosts !== null && !Array.isArray(raw.allowed_hosts)) {
    throw new Error("Invalid plugins.coderabbit.allowed_hosts: expected array");
  }
  const rawHosts = Array.isArray(raw.allowed_hosts) ? raw.allowed_hosts : [];
  const allowed_hosts: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawHosts) {
    const normalized = normalizeAllowedGitHost(entry);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      allowed_hosts.push(normalized);
    }
  }
  return {
    enabled: raw.enabled === true,
    ...(disclaimer_accepted_at ? { disclaimer_accepted_at } : {}),
    allowed_hosts,
  };
}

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

export function normalizeConfig(raw: unknown): Config {
  const source = isRecord(raw) ? raw : {};
  const rawProxy = isRecord(source.proxy)
    ? normalizeGlobalProxy(source.proxy)
    : undefined;
  const proxy =
    rawProxy && (rawProxy.enabled || hasProxyFields(rawProxy))
      ? rawProxy
      : undefined;
  const cli = isRecord(source.cli) ? source.cli : {};
  const profiles: CliProfiles = {};
  for (const [id, value] of Object.entries(cli)) {
    validateCliKey(id);
    if (isRecord(value)) profiles[id] = normalizeCliProfile(value, id);
  }
  const mr =
    source.mr !== undefined && source.mr !== null
      ? normalizeMrConfig(source.mr)
      : undefined;
  const plugins =
    source.plugins !== undefined && source.plugins !== null
      ? normalizePluginsConfig(source.plugins)
      : undefined;
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    ...(proxy ? { proxy } : {}),
    cli: profiles,
    ...(mr ? { mr } : {}),
    ...(plugins ? { plugins } : {}),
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
function serializeMrConfig(mr: MrConfig): UnknownRecord {
  return {
    enabled: mr.enabled,
    auto_review: mr.auto_review,
    mode: mr.mode,
    synthesizer_enabled: mr.synthesizer_enabled,
    synthesizer_engine_id: mr.synthesizer_engine_id,
    max_concurrency: mr.max_concurrency,
    timeout_sec: mr.timeout_sec,
    diff_font_size: normalizeMrDiffFontSize(mr.diff_font_size),
    shortcuts: { ...normalizeMrShortcuts(mr.shortcuts) },
    ...(mr.view_prefs && Object.keys(mr.view_prefs).length > 0
      ? { view_prefs: { ...mr.view_prefs } }
      : {}),
    workspace_dirs: mr.workspace_dirs,
    engines: mr.engines.map((engine) => ({
      id: engine.id,
      name: engine.name,
      kind: engine.kind,
      enabled: engine.enabled,
      ...(engine.cli ? { cli: engine.cli } : {}),
      ...(engine.cliPreset ? { cliPreset: engine.cliPreset } : {}),
      ...(engine.command ? { command: engine.command } : {}),
      ...(engine.args?.length ? { args: engine.args } : {}),
      ...(engine.protocol ? { protocol: engine.protocol } : {}),
      ...(engine.preset ? { preset: engine.preset } : {}),
      ...(engine.baseUrl ? { baseUrl: engine.baseUrl } : {}),
      ...(engine.model ? { model: engine.model } : {}),
      ...(typeof engine.useProxy === "boolean" ? { useProxy: engine.useProxy } : {}),
    })),
  };
}

function serializePluginsConfig(plugins: PluginsConfig): UnknownRecord | undefined {
  if (!plugins.coderabbit) return undefined;
  const cr = plugins.coderabbit;
  return {
    coderabbit: {
      enabled: cr.enabled,
      ...(cr.disclaimer_accepted_at ? { disclaimer_accepted_at: cr.disclaimer_accepted_at } : {}),
      allowed_hosts: cr.allowed_hosts,
    },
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
        ...(profile.fallback_models?.length
          ? { fallback_models: profile.fallback_models }
          : {}),
        ...(profile.fallback_to_root === true ? { fallback_to_root: true } : {}),
        ...(profile.watchdog_interval_sec !== undefined &&
        profile.watchdog_interval_sec !== DEFAULT_WATCHDOG_INTERVAL_SEC
          ? { watchdog_interval_sec: profile.watchdog_interval_sec }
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
  const plugins = config.plugins ? serializePluginsConfig(config.plugins) : undefined;
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    ...(proxy ? { proxy } : {}),
    cli,
    ...(config.mr ? { mr: serializeMrConfig(config.mr) } : {}),
    ...(plugins ? { plugins } : {}),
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
  writeFileAtomicSync(file, stringifyToml(serializeConfig(normalizeConfig(config))));
  return file;
}
