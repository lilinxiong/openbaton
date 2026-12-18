import type { CliId } from "../../../adapters/contract.js";
import { isRecord } from "../../../types.js";
import {
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type Config,
} from "../../config.js";
import {
  getEngineApiKey,
  loadMrSecrets,
  type MrSecretsData,
  type MrSecretsTarget,
} from "../secrets.js";
import type {
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrLocalCliPreset,
  MrReviewEngineConfig,
} from "../types.js";
import { resolveGeminiApiBinary } from "./binaries.js";
import {
  API_ENGINE_PRESETS,
  LOCAL_CLI_PRESETS,
  type LocalCliPresetMeta,
  type ResolvedReviewEngine,
} from "./types.js";

interface BuiltinCliDefault {
  id: "codex" | "agy";
  name: string;
  cli: "codex" | "agy";
}

const BUILTIN_CLI_DEFAULTS: readonly BuiltinCliDefault[] = [
  { id: "codex", name: "Codex CLI", cli: "codex" },
  { id: "agy", name: "Antigravity CLI", cli: "agy" },
];

function dedupeStrings(values: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const trimmed = typeof val === "string" ? val.trim() : "";
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function isSecretsData(value: unknown): value is MrSecretsData {
  return (
    isRecord(value) &&
    isRecord(value.engineApiKeys) &&
    isRecord(value.hostCookies) &&
    isRecord(value.hostTokens)
  );
}

export function resolveApiKeyForEngine(
  engineId: string,
  secrets?: MrSecretsData | MrSecretsTarget,
): string | undefined {
  if (isSecretsData(secrets)) {
    const key = secrets.engineApiKeys[engineId];
    return typeof key === "string" && key.trim() ? key.trim() : undefined;
  }
  return getEngineApiKey(engineId, secrets);
}

function loadSecretsData(
  secrets?: MrSecretsData | MrSecretsTarget,
): MrSecretsData | null {
  if (isSecretsData(secrets)) return secrets;
  try {
    return loadMrSecrets(secrets);
  } catch {
    return null;
  }
}

export function resolveBuiltinCandidateModels(
  config: Config,
  cliId: string,
  explicitModel?: string,
): string[] {
  const profile = config.cli?.[cliId as CliId];
  return dedupeStrings([
    explicitModel,
    ...(profile?.review_models ?? []),
    ...(profile?.fallback_models ?? []),
  ]);
}

export function resolveApiEngineFields(engine: MrReviewEngineConfig): {
  protocol: MrApiEngineProtocol;
  baseUrl: string;
  model: string;
  preset?: MrApiEnginePreset;
} {
  const presetMeta = engine.preset ? API_ENGINE_PRESETS[engine.preset] : undefined;
  const protocol: MrApiEngineProtocol =
    engine.protocol ?? presetMeta?.protocol ?? "openai-compatible";
  const baseUrl = (engine.baseUrl ?? presetMeta?.baseUrl ?? "").trim().replace(/\/+$/, "");
  const model = (engine.model ?? presetMeta?.defaultModel ?? "").trim();
  return {
    protocol,
    baseUrl,
    model,
    ...(engine.preset ? { preset: engine.preset } : {}),
  };
}

export function resolveLocalCliPreset(engine: MrReviewEngineConfig): MrLocalCliPreset {
  if (engine.cliPreset === "gemini-api" || engine.cliPreset === "custom") {
    return engine.cliPreset;
  }
  return engine.command?.trim() === "gemini-api" ? "gemini-api" : "custom";
}

/** Resolve local CLI preset metadata with binary availability probed against `env`. */
export function resolveLocalCliPresets(
  env: NodeJS.ProcessEnv = process.env,
): Record<MrLocalCliPreset, LocalCliPresetMeta> {
  return {
    "gemini-api": {
      ...LOCAL_CLI_PRESETS["gemini-api"],
      suggestedModels: [...LOCAL_CLI_PRESETS["gemini-api"].suggestedModels],
      detectedAvailable: Boolean(resolveGeminiApiBinary(env)),
    },
    custom: {
      ...LOCAL_CLI_PRESETS.custom,
      suggestedModels: [],
      detectedAvailable: false,
    },
  };
}

/** Resolve all configured, built-in, plugin, and provider review engines with availability status. */
export function resolveAvailableEngines(
  config: Config,
  secrets?: MrSecretsData | MrSecretsTarget,
): ResolvedReviewEngine[] {
  const secretsData = loadSecretsData(secrets);
  const configured = config.mr?.engines ?? [];
  const results: ResolvedReviewEngine[] = [];
  const coveredBuiltinClis = new Set<string>();

  for (const engine of configured) {
    if (engine.kind === "plugin") {
      continue;
    }

    if (engine.kind === "builtin-cli") {
      const cliId = (engine.cli || engine.id).trim();
      coveredBuiltinClis.add(cliId);
      const candidateModels = resolveBuiltinCandidateModels(
        config,
        cliId,
        engine.model,
      );
      const available = engine.enabled && candidateModels.length > 0;
      const unavailableReason = !engine.enabled
        ? "Engine is disabled"
        : candidateModels.length === 0
          ? `No review_models or fallback_models configured for cli.${cliId}`
          : undefined;
      results.push({
        ...engine,
        cli: cliId,
        candidateModels,
        available,
        ...(unavailableReason ? { unavailableReason } : {}),
      });
      continue;
    }

    if (engine.kind === "local-cli") {
      const cliPreset = resolveLocalCliPreset(engine);
      const command = (
        engine.command ??
        (cliPreset === "gemini-api" ? LOCAL_CLI_PRESETS["gemini-api"].command : "")
      ).trim();
      const model = (
        engine.model ??
        (cliPreset === "gemini-api" ? LOCAL_CLI_PRESETS["gemini-api"].defaultModel : "")
      ).trim();
      const candidateModels = model ? [model] : [];
      const missingParts: string[] = [];
      if (!engine.enabled) missingParts.push("Engine is disabled");
      if (cliPreset !== "gemini-api" && !command) missingParts.push("Missing command");

      results.push({
        ...engine,
        cliPreset,
        ...(command ? { command } : {}),
        ...(model ? { model } : {}),
        candidateModels,
        available: engine.enabled && (cliPreset === "gemini-api" || Boolean(command)),
        ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
      });
      continue;
    }

    const resolved = resolveApiEngineFields(engine);
    const hasApiKey = Boolean(
      secretsData
        ? secretsData.engineApiKeys[engine.id]?.trim()
        : resolveApiKeyForEngine(engine.id, secrets),
    );
    const candidateModels = resolved.model ? [resolved.model] : [];
    const missingParts: string[] = [];
    if (!engine.enabled) missingParts.push("Engine is disabled");
    if (!hasApiKey) missingParts.push("Missing API key");
    if (!resolved.baseUrl) missingParts.push("Missing baseUrl");
    if (!resolved.model) missingParts.push("Missing model");

    results.push({
      ...engine,
      protocol: resolved.protocol,
      baseUrl: resolved.baseUrl,
      model: resolved.model,
      candidateModels,
      hasApiKey,
      available: engine.enabled && hasApiKey && Boolean(resolved.baseUrl) && Boolean(resolved.model),
      ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
    });
  }

  for (const def of BUILTIN_CLI_DEFAULTS) {
    if (coveredBuiltinClis.has(def.cli)) continue;
    const profile = config.cli?.[def.cli];
    const enabled = profile?.enabled === true;
    const candidateModels = resolveBuiltinCandidateModels(config, def.cli);
    const available = enabled && candidateModels.length > 0;
    const unavailableReason = !enabled
      ? `cli.${def.cli} is disabled`
      : candidateModels.length === 0
        ? `No review_models or fallback_models configured for cli.${def.cli}`
        : undefined;
    results.push({
      id: def.id,
      name: def.name,
      kind: "builtin-cli",
      cli: def.cli,
      enabled,
      candidateModels,
      available,
      ...(unavailableReason ? { unavailableReason } : {}),
    });
  }

  const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(config);
  const unifiedHosts = getUnifiedCloudAllowedHosts(config);

  if (config.plugins?.coderabbit !== undefined) {
    const cr = config.plugins.coderabbit;
    const effectiveDisclaimer = Boolean(cr.disclaimer_accepted_at?.trim() || globalDisclaimer);
    const hasAllowedHosts = cr.allowed_hosts.length > 0 || unifiedHosts.length > 0;
    const enabled = Boolean(cr.enabled && effectiveDisclaimer && hasAllowedHosts);
    const missingParts: string[] = [];
    if (!cr.enabled) missingParts.push("CodeRabbit plugin is disabled");
    if (!effectiveDisclaimer) {
      missingParts.push("CodeRabbit disclaimer has not been accepted");
    }
    if (!hasAllowedHosts) {
      missingParts.push("No allowed Git hosts configured");
    }
    results.push({
      id: "coderabbit",
      name: "CodeRabbit Review",
      kind: "plugin",
      enabled,
      model: "coderabbit-cli",
      candidateModels: ["coderabbit-cli"],
      available: enabled,
      ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
    });
  }

  for (const provider of Object.values(config.providers ?? {})) {
    if (!provider || provider.mr_enabled !== true) continue;
    const engineId = `provider:${provider.id}`;
    const providerEnabled = provider.enabled !== false;
    const hasApiKey = Boolean(
      secretsData
        ? secretsData.engineApiKeys[engineId]?.trim()
        : resolveApiKeyForEngine(engineId, secrets),
    );
    const effectiveDisclaimer = Boolean(
      provider.disclaimer_accepted_at?.trim() || globalDisclaimer,
    );
    const hasAllowedHosts = provider.allowed_hosts.length > 0 || unifiedHosts.length > 0;
    const candidateModels = [...provider.review_models];
    const model = candidateModels[0] ?? "";
    const missingParts: string[] = [];
    if (!providerEnabled) {
      missingParts.push("Provider is disabled");
    }
    if (!effectiveDisclaimer) {
      missingParts.push("Provider disclaimer has not been accepted");
    }
    if (!hasAllowedHosts) {
      missingParts.push("No allowed Git hosts configured");
    }
    if (!hasApiKey) missingParts.push("Missing API key");
    if (!provider.base_url) missingParts.push("Missing base_url");
    if (!model) missingParts.push("No review_models configured");

    results.push({
      id: engineId,
      providerId: provider.id,
      name: provider.name,
      kind: "api-key",
      enabled: providerEnabled,
      protocol: provider.protocol,
      preset: provider.preset as MrApiEnginePreset,
      baseUrl: provider.base_url,
      ...(model ? { model } : {}),
      candidateModels,
      hasApiKey,
      available:
        providerEnabled &&
        effectiveDisclaimer &&
        hasAllowedHosts &&
        hasApiKey &&
        Boolean(provider.base_url) &&
        Boolean(model),
      ...(missingParts.length ? { unavailableReason: missingParts.join("; ") } : {}),
    });
  }

  return results;
}
