import fs from "node:fs";
import { isRecord, type CodedError, type UnknownRecord } from "../../types.js";
import { writeFileAtomicSync } from "../fs-utils.js";
import { configPath } from "../paths.js";
import {
  hasProxyFields,
  normalizeGlobalProxy,
  shouldSerializeCliProxy,
  type ProxySettings,
} from "../proxy.js";
import { parseToml, stringifyToml } from "../toml.js";
import { normalizeCliProfile } from "./normalize-cli.js";
import {
  normalizeMrConfig,
  normalizeMrDiffFontSize,
  normalizeMrShortcuts,
} from "./normalize-mr.js";
import {
  normalizeAllowedGitHostList,
  normalizePluginsConfig,
  normalizeProvidersConfig,
} from "./normalize-providers-plugins.js";
import { nullableTrimmedStringSchema, parseWith, validateCliKey } from "./shared.js";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CODERABBIT_BATCH_SIZE,
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  type ApiProviderConfig,
  type CliProfiles,
  type Config,
  type ConfigEnvOptions,
  type MrConfig,
  type PluginsConfig,
} from "./types.js";

/** Normalize and validate a full Baton configuration object. */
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
  const providers =
    source.providers !== undefined && source.providers !== null
      ? normalizeProvidersConfig(source.providers)
      : undefined;
  const mr =
    source.mr !== undefined && source.mr !== null
      ? normalizeMrConfig(source.mr)
      : undefined;
  const plugins =
    source.plugins !== undefined && source.plugins !== null
      ? normalizePluginsConfig(source.plugins)
      : undefined;
  const third_party_disclaimer_accepted_at = parseWith(
    nullableTrimmedStringSchema("third_party_disclaimer_accepted_at must be a string"),
    source.third_party_disclaimer_accepted_at,
  );
  const cloud_allowed_hosts = normalizeAllowedGitHostList(
    source.cloud_allowed_hosts,
    "cloud_allowed_hosts",
  );

  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    ...(proxy ? { proxy } : {}),
    cli: profiles,
    ...(providers ? { providers } : {}),
    ...(mr ? { mr } : {}),
    ...(plugins ? { plugins } : {}),
    ...(third_party_disclaimer_accepted_at ? { third_party_disclaimer_accepted_at } : {}),
    ...(cloud_allowed_hosts.length > 0 ? { cloud_allowed_hosts } : {}),
  };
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
    ...(mr.funnel
      ? {
          funnel: {
            l0_enabled: mr.funnel.l0_enabled,
            l1_enabled: mr.funnel.l1_enabled,
            ...(mr.funnel.l1_provider_id ? { l1_provider_id: mr.funnel.l1_provider_id } : {}),
            ...(mr.funnel.l1_model ? { l1_model: mr.funnel.l1_model } : {}),
            ...(mr.funnel.planner_enabled !== undefined ? { planner_enabled: mr.funnel.planner_enabled } : {}),
            ...(mr.funnel.planner_provider_id ? { planner_provider_id: mr.funnel.planner_provider_id } : {}),
            ...(mr.funnel.planner_model ? { planner_model: mr.funnel.planner_model } : {}),
            ...(mr.funnel.planner_custom_prompt?.trim() ? { planner_custom_prompt: mr.funnel.planner_custom_prompt.trim() } : {}),
            filter_categories: [...mr.funnel.filter_categories],
            ...(mr.funnel.custom_prompt?.trim()
              ? { custom_prompt: mr.funnel.custom_prompt.trim() }
              : {}),
          },
        }
      : {}),
    ...(mr.custom_prompt !== undefined ? { custom_prompt: mr.custom_prompt } : {}),
  };
}

function serializeProvidersConfig(
  providers: Record<string, ApiProviderConfig>,
): UnknownRecord | undefined {
  const out: UnknownRecord = {};
  for (const [id, provider] of Object.entries(providers)) {
    if (!provider) continue;
    out[id] = {
      id: provider.id,
      name: provider.name,
      preset: provider.preset,
      protocol: provider.protocol,
      ...(provider.agent_runtime ? { agent_runtime: provider.agent_runtime } : {}),
      ...(provider.anthropic_auth ? { anthropic_auth: provider.anthropic_auth } : {}),
      base_url: provider.base_url,
      ...(provider.proxy && shouldSerializeCliProxy(provider.proxy)
        ? {
            proxy: {
              mode: provider.proxy.mode,
              ...serializeProxyFields(provider.proxy),
            },
          }
        : {}),
      ...(provider.enabled === false ? { enabled: false } : {}),
      ...(provider.max_concurrency !== undefined ? { max_concurrency: provider.max_concurrency } : {}),
      models: [...provider.models],
      execution_models: [...provider.execution_models],
      implementation_models: [...provider.implementation_models],
      investigation_models: [...provider.investigation_models],
      review_models: [...provider.review_models],
      triage_models: [...provider.triage_models],
      ...(provider.disclaimer_accepted_at
        ? { disclaimer_accepted_at: provider.disclaimer_accepted_at }
        : {}),
      ...(provider.mr_enabled !== undefined ? { mr_enabled: provider.mr_enabled } : {}),
      allowed_hosts: [...provider.allowed_hosts],
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function serializePluginsConfig(plugins: PluginsConfig): UnknownRecord | undefined {
  if (!plugins.coderabbit) return undefined;
  const cr = plugins.coderabbit;
  return {
    coderabbit: {
      enabled: cr.enabled,
      ...(cr.disclaimer_accepted_at ? { disclaimer_accepted_at: cr.disclaimer_accepted_at } : {}),
      allowed_hosts: cr.allowed_hosts,
      ...(cr.batch_review === true ? { batch_review: true } : {}),
      ...(cr.batch_size !== undefined && cr.batch_size !== DEFAULT_CODERABBIT_BATCH_SIZE
        ? { batch_size: cr.batch_size }
        : {}),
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
  for (const [id, profile] of Object.entries(config.cli)) {
    if (profile) {
      cli[id] = {
        enabled: profile.enabled,
        ...(profile.auto_trigger === true ? { auto_trigger: true } : {}),
        ...(profile.max_concurrent_subagents === undefined
          ? {}
          : { max_concurrent_subagents: profile.max_concurrent_subagents }),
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
    }
  }
  const providers = config.providers ? serializeProvidersConfig(config.providers) : undefined;
  const plugins = config.plugins ? serializePluginsConfig(config.plugins) : undefined;
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    ...(proxy ? { proxy } : {}),
    cli,
    ...(providers ? { providers } : {}),
    ...(config.mr ? { mr: serializeMrConfig(config.mr) } : {}),
    ...(plugins ? { plugins } : {}),
    ...(config.third_party_disclaimer_accepted_at
      ? { third_party_disclaimer_accepted_at: config.third_party_disclaimer_accepted_at }
      : {}),
    ...(config.cloud_allowed_hosts?.length
      ? { cloud_allowed_hosts: [...config.cloud_allowed_hosts] }
      : {}),
  };
}

/** Load and normalize the Baton TOML configuration from disk. */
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

/** Normalize, serialize, and atomically write the Baton TOML configuration to disk. */
export function saveConfig(
  cwd: string,
  config: unknown,
  options: ConfigEnvOptions = {},
): string {
  const file = configPath(cwd, { env: options.env });
  writeFileAtomicSync(file, stringifyToml(serializeConfig(normalizeConfig(config))));
  return file;
}
