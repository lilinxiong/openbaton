import { isRecord } from "../../../types.js";
import type { ApiProviderConfig, Config, MrFunnelConfig } from "../../config.js";
import { assertProviderHostAllowed, resolveProviderModelForMode } from "../../providers/registry.js";
import { resolveAvailableEngines, type ResolvedReviewEngine } from "../engines.js";
import { getProviderApiKey, type MrSecretsData, type MrSecretsTarget } from "../secrets.js";
import type { MrApiEnginePreset } from "../types.js";

function resolveProviderKeyFromSecrets(
  providerId: string,
  secrets?: MrSecretsData | MrSecretsTarget,
): string | undefined {
  const keyName = `provider:${providerId}`;
  if (
    secrets &&
    typeof secrets === "object" &&
    "engineApiKeys" in secrets &&
    isRecord(secrets.engineApiKeys)
  ) {
    const val = secrets.engineApiKeys[keyName];
    return typeof val === "string" && val.trim() ? val.trim() : undefined;
  }
  return getProviderApiKey(providerId, secrets as MrSecretsTarget | undefined);
}

export interface ResolveL1TriageEngineOptions {
  canonicalUrl: string;
  repoDir?: string;
  funnelConfig: MrFunnelConfig;
  config: Config;
  secrets?: MrSecretsData | MrSecretsTarget;
}

export interface ResolveL1TriageEngineResult {
  engine: ResolvedReviewEngine | null;
  providerId?: string;
  providerName?: string;
  model?: string;
  disabled?: boolean;
  error?: string;
}

function buildGlobalProviderTriageEngine(
  provider: ApiProviderConfig,
  model: string,
): ResolvedReviewEngine {
  return {
    id: `provider:${provider.id}`,
    providerId: provider.id,
    name: provider.name,
    kind: "api-key",
    enabled: true,
    protocol: provider.protocol,
    preset: provider.preset as MrApiEnginePreset,
    baseUrl: provider.base_url,
    model,
    candidateModels: [model],
    hasApiKey: true,
    available: true,
  };
}

function resolveAvailableEngineWithL1Override(
  found: ResolvedReviewEngine,
  l1ModelOverride?: string,
): ResolveL1TriageEngineResult {
  const overrideModel = l1ModelOverride?.trim();
  const effectiveModel = overrideModel || found.candidateModels[0] || found.model || "";
  const effectiveEngine: ResolvedReviewEngine = overrideModel
    ? {
        ...found,
        model: overrideModel,
        candidateModels: [overrideModel],
      }
    : found;

  return {
    engine: effectiveEngine,
    providerId: found.id,
    providerName: found.name,
    model: effectiveModel || undefined,
  };
}

/**
 * Resolve the L1 semantic triage engine from explicit `l1_provider_id` or auto-select
 * when `l1_enabled` is true and `l1_provider_id` is empty/unset.
 */
export function resolveL1TriageEngine(
  options: ResolveL1TriageEngineOptions,
): ResolveL1TriageEngineResult {
  const rawId = options.funnelConfig.l1_provider_id?.trim();
  if (!rawId) {
    if (!options.funnelConfig.l1_enabled) {
      return {
        engine: null,
        error: "L1 semantic triage is disabled in MR funnel settings",
      };
    }

    // (i) First configured global provider with a triage model, base_url, API key, and allowed host
    for (const provider of Object.values(options.config.providers ?? {})) {
      if (!provider || provider.enabled === false) continue;
      const triageModel = resolveProviderModelForMode(provider, "triage");
      if (!triageModel) continue;
      if (!provider.base_url?.trim()) continue;
      const apiKey = resolveProviderKeyFromSecrets(provider.id, options.secrets);
      if (!apiKey) continue;
      try {
        assertProviderHostAllowed({
          provider,
          canonicalUrl: options.canonicalUrl,
          repoDir: options.repoDir,
          config: options.config,
        });
      } catch {
        continue;
      }
      const effectiveModel = options.funnelConfig.l1_model?.trim() || triageModel;
      return {
        engine: buildGlobalProviderTriageEngine(provider, effectiveModel),
        providerId: provider.id,
        providerName: provider.name,
        model: effectiveModel,
      };
    }

    // (ii) First available non-plugin local-cli engine, else (iii) first available builtin-cli engine
    const resolved = resolveAvailableEngines(options.config, options.secrets);
    const localCli = resolved.find((e) => e.available && e.kind === "local-cli");
    if (localCli) {
      return resolveAvailableEngineWithL1Override(localCli, options.funnelConfig.l1_model);
    }

    const builtinCli = resolved.find((e) => e.available && e.kind === "builtin-cli");
    if (builtinCli) {
      return resolveAvailableEngineWithL1Override(builtinCli, options.funnelConfig.l1_model);
    }

    return {
      engine: null,
      error: "No available triage provider or local CLI for L1 auto-select; failing open to Deep CR",
    };
  }

  const normalizedProviderId = rawId.startsWith("provider:")
    ? rawId.slice("provider:".length)
    : rawId;
  const globalProvider = options.config.providers?.[normalizedProviderId];

  if (globalProvider) {
    if (globalProvider.enabled === false) {
      return {
        engine: null,
        providerId: globalProvider.id,
        providerName: globalProvider.name,
        disabled: true,
        error: `Provider "${globalProvider.id}" is disabled; skipping L1 semantic triage and failing open to Deep CR`,
      };
    }

    // Hard-gate MUST throw before any network request or diff transmission
    assertProviderHostAllowed({
      provider: globalProvider,
      canonicalUrl: options.canonicalUrl,
      repoDir: options.repoDir,
      config: options.config,
    });

    const model = resolveProviderModelForMode(
      globalProvider,
      "triage",
      options.funnelConfig.l1_model,
    );
    if (!model) {
      return {
        engine: null,
        providerId: globalProvider.id,
        providerName: globalProvider.name,
        error: `Provider "${globalProvider.id}" has no triage_models or l1_model configured; failing open to Deep CR`,
      };
    }

    const apiKey = resolveProviderKeyFromSecrets(globalProvider.id, options.secrets);
    if (!apiKey) {
      return {
        engine: null,
        providerId: globalProvider.id,
        providerName: globalProvider.name,
        model,
        error: `Missing API key for provider "${globalProvider.id}"; failing open to Deep CR`,
      };
    }

    if (!globalProvider.base_url) {
      return {
        engine: null,
        providerId: globalProvider.id,
        providerName: globalProvider.name,
        model,
        error: `Missing base_url for provider "${globalProvider.id}"; failing open to Deep CR`,
      };
    }

    return {
      engine: buildGlobalProviderTriageEngine(globalProvider, model),
      providerId: globalProvider.id,
      providerName: globalProvider.name,
      model,
    };
  }

  const resolved = resolveAvailableEngines(options.config, options.secrets);
  const found = resolved.find(
    (e) => e.id === rawId && e.kind !== "plugin",
  );
  if (!found) {
    return {
      engine: null,
      providerId: rawId,
      providerName: rawId,
      error: `L1 triage engine "${rawId}" not found; failing open to Deep CR`,
    };
  }
  if (!found.available) {
    return {
      engine: null,
      providerId: found.id,
      providerName: found.name,
      error:
        found.unavailableReason ??
        `L1 triage engine "${found.id}" is unavailable; failing open to Deep CR`,
    };
  }

  return resolveAvailableEngineWithL1Override(found, options.funnelConfig.l1_model);
}
