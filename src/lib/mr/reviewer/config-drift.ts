import { riskCacheKey } from "./risk-cache.js";
import { resolvePlannerPrompt } from "../planner/prompt.js";
import crypto from "node:crypto";
import { isRecord } from "../../../types.js";
import {
  defaultMrConfig,
  defaultMrFunnelConfig,
  getGlobalThirdPartyDisclaimerAcceptedAt,
  getUnifiedCloudAllowedHosts,
  type Config,
} from "../../config.js";
import { resolveProviderModelForMode } from "../../providers/registry.js";
import { resolveAvailableEngines, type ResolvedReviewEngine } from "../engines.js";
import { getProviderApiKey, type MrSecretsData, type MrSecretsTarget } from "../secrets.js";
import type {
  MrReviewConfigSnapshot,
  MrReviewDriftKind,
  MrReviewDriftSummary,
} from "../types.js";
import { resolveMrCustomPrompt } from "./prompts.js";

/** Return true when `synthesizerEngineId` resolves to a global provider with `enabled === false`. */
export function isSynthesizerProviderDisabled(
  config: Config,
  synthesizerEngineId: string,
  byId?: ReadonlyMap<string, ResolvedReviewEngine>,
): boolean {
  const trimmed = synthesizerEngineId.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("provider:")) {
    const providerId = trimmed.slice("provider:".length).trim();
    return config.providers?.[providerId]?.enabled === false;
  }
  const resolved = byId?.get(trimmed);
  if (resolved) {
    return Boolean(resolved.providerId && !resolved.enabled);
  }
  return config.providers?.[trimmed]?.enabled === false;
}

function sha256Hex(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

export function computeMrCustomPromptHash(customPrompt?: string): string {
  return sha256Hex(resolveMrCustomPrompt(customPrompt));
}

function engineRuntime(config: Config, engine?: ResolvedReviewEngine) {
  return engine?.providerId ? config.providers?.[engine.providerId]?.agent_runtime : undefined;
}

/** Keep the original hash for API reviews and never trust unversioned rows for agents. */
export function engineCacheFields(
  config: Config,
  engine: ResolvedReviewEngine,
  promptHash: string,
  allowUnsetPromptHash = false,
) {
  const runtime = engineRuntime(config, engine);
  const riskKey = riskCacheKey(config);
  if (riskKey) return { promptHash: sha256Hex(JSON.stringify([riskKey, promptHash, runtime])), allowUnsetPromptHash: false };
  return runtime
    ? { promptHash: sha256Hex(JSON.stringify([promptHash, runtime])), allowUnsetPromptHash: false }
    : { promptHash, allowUnsetPromptHash };
}

function normalizeSecretsArg(
  envOrSecrets?: NodeJS.ProcessEnv | MrSecretsData | MrSecretsTarget,
): MrSecretsData | MrSecretsTarget | undefined {
  if (!envOrSecrets) return undefined;
  if (typeof envOrSecrets === "string") {
    return envOrSecrets;
  }
  if (
    "engineApiKeys" in envOrSecrets &&
    "hostCookies" in envOrSecrets &&
    "hostTokens" in envOrSecrets
  ) {
    return envOrSecrets as MrSecretsData;
  }
  if (
    "secretsPath" in envOrSecrets ||
    "homeDir" in envOrSecrets ||
    ("env" in envOrSecrets && typeof envOrSecrets.env === "object")
  ) {
    return envOrSecrets as MrSecretsTarget;
  }
  return { env: envOrSecrets as NodeJS.ProcessEnv };
}

function resolveProviderKeyFromArg(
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

/** Build a deterministic snapshot of all MR review settings that affect pipeline outputs. */
export function buildCurrentMrReviewConfigSnapshot(
  config: Config,
  envOrSecrets?: NodeJS.ProcessEnv | MrSecretsData | MrSecretsTarget,
): MrReviewConfigSnapshot {
  const mrConfig = config.mr ?? defaultMrConfig();
  const funnelConfig = mrConfig.funnel ?? defaultMrFunnelConfig();
  const secretsArg = normalizeSecretsArg(envOrSecrets);
  const allResolved = resolveAvailableEngines(config, secretsArg);
  const byId = new Map(allResolved.map((e) => [e.id, e]));

  const l0Enabled = Boolean(funnelConfig.l0_enabled);
  const l0Categories = [...funnelConfig.filter_categories].sort((a, b) =>
    a.localeCompare(b),
  );

  const l1Enabled = Boolean(funnelConfig.l1_enabled);
  let l1ProviderId: string | null = null;
  let l1Model: string | null = null;
  let l1CustomPromptHash = "";

  if (l1Enabled) {
    const trimmedL1Prompt = funnelConfig.custom_prompt?.trim() ?? "";
    l1CustomPromptHash = trimmedL1Prompt ? sha256Hex(trimmedL1Prompt) : "";
    const rawL1Id = funnelConfig.l1_provider_id?.trim() ?? "";
    const overrideL1Model = funnelConfig.l1_model?.trim() ?? "";

    if (rawL1Id) {
      const normalizedId = rawL1Id.startsWith("provider:")
        ? rawL1Id.slice("provider:".length)
        : rawL1Id;
      const globalProvider = config.providers?.[normalizedId];
      if (globalProvider) {
        if (globalProvider.enabled !== false) {
          l1ProviderId = globalProvider.id;
          l1Model =
            resolveProviderModelForMode(
              globalProvider,
              "triage",
              overrideL1Model || undefined,
            ) ?? null;
        }
      } else {
        const found = allResolved.find((e) => e.id === rawL1Id && e.kind !== "plugin");
        if (found && found.enabled) {
          l1ProviderId = found.id;
          l1Model =
            (overrideL1Model || found.candidateModels[0] || found.model || "").trim() ||
            null;
        }
      }
    } else {
      const globalDisclaimer = getGlobalThirdPartyDisclaimerAcceptedAt(config);
      const unifiedHosts = getUnifiedCloudAllowedHosts(config);
      for (const provider of Object.values(config.providers ?? {})) {
        if (!provider || provider.enabled === false || provider.mr_enabled !== true) {
          continue;
        }
        const effectiveDisclaimer = Boolean(
          provider.disclaimer_accepted_at?.trim() || globalDisclaimer,
        );
        const hasAllowedHosts =
          provider.allowed_hosts.length > 0 || unifiedHosts.length > 0;
        if (!effectiveDisclaimer || !hasAllowedHosts) continue;
        const triageModel = resolveProviderModelForMode(provider, "triage");
        if (!triageModel || !provider.base_url?.trim()) continue;
        const apiKey = resolveProviderKeyFromArg(provider.id, secretsArg);
        if (!apiKey) continue;
        l1ProviderId = provider.id;
        l1Model = (overrideL1Model || triageModel).trim() || null;
        break;
      }

      if (!l1ProviderId) {
        const localCli = allResolved.find(
          (e) => e.available && e.kind === "local-cli",
        );
        if (localCli) {
          l1ProviderId = localCli.id;
          l1Model =
            (
              overrideL1Model ||
              localCli.candidateModels[0] ||
              localCli.model ||
              ""
            ).trim() || null;
        } else {
          const builtinCli = allResolved.find(
            (e) => e.available && e.kind === "builtin-cli",
          );
          if (builtinCli) {
            l1ProviderId = builtinCli.id;
            l1Model =
              (
                overrideL1Model ||
                builtinCli.candidateModels[0] ||
                builtinCli.model ||
                ""
              ).trim() || null;
          }
        }
      }
    }
  }

  const l1AgentRuntime = l1ProviderId ? config.providers?.[l1ProviderId]?.agent_runtime : undefined;
  const plannerProviderId = funnelConfig.planner_provider_id?.trim().replace(/^provider:/, "");
  const plannerProvider = plannerProviderId ? config.providers?.[plannerProviderId] : undefined;
  const plannerConfigHash = funnelConfig.planner_enabled ? sha256Hex(JSON.stringify({
    provider: plannerProviderId,
    runtime: plannerProvider?.agent_runtime,
    model: plannerProvider
      ? resolveProviderModelForMode(plannerProvider, "triage", funnelConfig.planner_model)
      : funnelConfig.planner_model,
    enabled: plannerProvider?.enabled !== false,
    prompt: resolvePlannerPrompt(funnelConfig.planner_custom_prompt),
  })) : undefined;

  const mode = mrConfig.mode === "load_balance" ? "load_balance" : "cross_review";
  const engines = allResolved
    .filter((e) => e.enabled)
    .map((e) => ({
      id: e.id,
      ...(engineRuntime(config, e) ? { agentRuntime: engineRuntime(config, e) } : {}),
      model: (e.candidateModels[0] ?? e.model ?? "").trim() || null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const customPromptHash = computeMrCustomPromptHash(mrConfig.custom_prompt);

  const rawSynthId = mrConfig.synthesizer_engine_id?.trim() ?? "";
  const synthDisabled =
    !mrConfig.synthesizer_enabled ||
    !rawSynthId ||
    isSynthesizerProviderDisabled(config, rawSynthId, byId);
  const synthEngine = rawSynthId ? byId.get(rawSynthId) : undefined;
  const synthesizerEnabled = !synthDisabled;
  const synthesizerEngineId = synthesizerEnabled ? rawSynthId : null;
  const synthesizerModel = synthesizerEnabled
    ? (synthEngine?.candidateModels[0] ?? synthEngine?.model ?? "").trim() || null
    : null;

  const synthesizerAgentRuntime = synthesizerEnabled ? engineRuntime(config, synthEngine) : undefined;
  return {
    ...(synthesizerAgentRuntime ? { synthesizerAgentRuntime } : {}),
    l0Enabled,
    l0Categories,
    l1Enabled,
    l1ProviderId,
    l1Model,
    l1CustomPromptHash,
    ...(l1AgentRuntime ? { l1AgentRuntime } : {}),
    ...(plannerConfigHash ? { plannerConfigHash } : {}),
    mode,
    engines,
    customPromptHash,
    synthesizerEnabled,
    synthesizerEngineId,
    synthesizerModel,
  };
}

function sameSortedStrings(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Compute config drift between the last reviewed snapshot and the current MR configuration. */
export function computeMrReviewDrift(
  previous: MrReviewConfigSnapshot | null | undefined,
  current: MrReviewConfigSnapshot,
): MrReviewDriftSummary {
  if (!previous) {
    return {
      hasDrift: false,
      changes: [],
      addedEngineIds: [],
      removedEngineIds: [],
      changedModelEngineIds: [],
      willRerunL0: false,
      willRerunL1: false,
      willRerunL2: false,
      willRerunSynthesis: false,
    };
  }

  const changes: MrReviewDriftKind[] = [];
  const prevL0Cats = [...previous.l0Categories].sort((a, b) => a.localeCompare(b));
  const currL0Cats = [...current.l0Categories].sort((a, b) => a.localeCompare(b));
  if (
    previous.l0Enabled !== current.l0Enabled ||
    (current.l0Enabled && !sameSortedStrings(prevL0Cats, currL0Cats))
  ) {
    changes.push("l0_changed");
  }

  if (previous.l1Enabled !== current.l1Enabled) {
    changes.push("l1_toggled");
  }

  if (
    previous.plannerConfigHash !== current.plannerConfigHash ||
    (previous.l1Enabled &&
      current.l1Enabled &&
      (previous.l1ProviderId !== current.l1ProviderId ||
        previous.l1Model !== current.l1Model ||
        previous.l1AgentRuntime !== current.l1AgentRuntime ||
        previous.l1CustomPromptHash !== current.l1CustomPromptHash))
  ) {
    changes.push("l1_config_changed");
  }

  const prevEngines = new Map(previous.engines.map((e) => [e.id, e]));
  const currEngines = new Map(current.engines.map((e) => [e.id, e]));

  const addedEngineIds = [...currEngines.keys()]
    .filter((id) => !prevEngines.has(id))
    .sort((a, b) => a.localeCompare(b));
  const removedEngineIds = [...prevEngines.keys()]
    .filter((id) => !currEngines.has(id))
    .sort((a, b) => a.localeCompare(b));
  const changedModelEngineIds = [...currEngines.keys()]
    .filter((id) => {
      const prev = prevEngines.get(id);
      const curr = currEngines.get(id)!;
      return prev && ((prev.model ?? null) !== (curr.model ?? null) || prev.agentRuntime !== curr.agentRuntime);
    })
    .sort((a, b) => a.localeCompare(b));

  if (addedEngineIds.length > 0) changes.push("engines_added");
  if (removedEngineIds.length > 0) changes.push("engines_removed");
  if (changedModelEngineIds.length > 0) changes.push("engine_model_changed");

  if (previous.mode !== current.mode) {
    changes.push("mode_changed");
  }

  if (previous.customPromptHash !== current.customPromptHash) {
    changes.push("custom_prompt_changed");
  }

  if (
    previous.synthesizerEnabled !== current.synthesizerEnabled ||
    (current.synthesizerEnabled &&
      (previous.synthesizerEngineId !== current.synthesizerEngineId ||
        previous.synthesizerAgentRuntime !== current.synthesizerAgentRuntime ||
        previous.synthesizerModel !== current.synthesizerModel))
  ) {
    changes.push("synthesis_changed");
  }

  const changeSet = new Set(changes);
  const willRerunL0 = changeSet.has("l0_changed");
  const willRerunL1 =
    changeSet.has("l1_config_changed") ||
    (changeSet.has("l1_toggled") && current.l1Enabled) ||
    (changeSet.has("l0_changed") && current.l1Enabled);
  const willRerunL2 =
    changeSet.has("l0_changed") ||
    changeSet.has("l1_toggled") ||
    changeSet.has("l1_config_changed") ||
    changeSet.has("engines_added") ||
    changeSet.has("engine_model_changed") ||
    changeSet.has("mode_changed") ||
    changeSet.has("custom_prompt_changed");
  const willRerunSynthesis =
    current.mode === "cross_review" &&
    current.synthesizerEnabled &&
    changes.length > 0;

  return {
    hasDrift: changes.length > 0,
    changes,
    addedEngineIds,
    removedEngineIds,
    changedModelEngineIds,
    willRerunL0,
    willRerunL1,
    willRerunL2,
    willRerunSynthesis,
  };
}
