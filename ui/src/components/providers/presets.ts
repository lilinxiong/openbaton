import type {
  ApiProviderPreset,
  ApiProviderPresetId,
  ApiProviderProtocol,
  ApiProviderWorkMode,
} from "../../types";

export type ProviderModePoolKey =
  | "execution_models"
  | "implementation_models"
  | "investigation_models"
  | "review_models"
  | "triage_models";

export interface WorkModeSpec {
  mode: ApiProviderWorkMode;
  poolKey: ProviderModePoolKey;
}

export const WORK_MODES: readonly WorkModeSpec[] = [
  { mode: "execution", poolKey: "execution_models" },
  { mode: "implementation", poolKey: "implementation_models" },
  { mode: "investigation", poolKey: "investigation_models" },
  { mode: "review", poolKey: "review_models" },
  { mode: "triage", poolKey: "triage_models" },
];

export const PRESET_ORDER: readonly ApiProviderPresetId[] = [
  "deepseek",
  "kimi",
  "mimo",
  "openai",
  "anthropic",
  "gemini",
  "custom",
];

export interface NormalizedPreset {
  id: ApiProviderPresetId;
  label: string;
  protocol: ApiProviderProtocol;
  baseUrl: string;
  defaultModels: string[];
  defaultTriageModel?: string;
  supportsBalance?: boolean;
  consoleUrl?: string;
}

export const FALLBACK_PRESETS: Record<ApiProviderPresetId, NormalizedPreset> = {
  deepseek: {
    id: "deepseek",
    label: "DeepSeek",
    protocol: "openai-compatible",
    baseUrl: "https://api.deepseek.com/v1",
    defaultModels: ["deepseek-chat", "deepseek-reasoner"],
    defaultTriageModel: "deepseek-chat",
    supportsBalance: true,
    consoleUrl: "https://platform.deepseek.com/usage",
  },
  kimi: {
    id: "kimi",
    label: "Kimi (Moonshot)",
    protocol: "openai-compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    defaultModels: ["moonshot-v1-auto"],
    defaultTriageModel: "moonshot-v1-auto",
    supportsBalance: true,
    consoleUrl: "https://platform.moonshot.cn/console/account",
  },
  mimo: {
    id: "mimo",
    label: "Xiaomi MiMo",
    protocol: "openai-compatible",
    baseUrl: "https://api.xiaomimimo.com/v1",
    defaultModels: ["mimo-v2-flash"],
    defaultTriageModel: "mimo-v2-flash",
    supportsBalance: true,
    consoleUrl: "https://platform.xiaomimimo.com/console/plan-manage",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    defaultModels: ["gpt-4.1-mini", "gpt-4.1"],
    defaultTriageModel: "gpt-4.1-mini",
    supportsBalance: false,
    consoleUrl: "https://platform.openai.com/settings/organization/billing/overview",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com/v1",
    defaultModels: ["claude-sonnet-4-5", "claude-haiku-4-5"],
    defaultTriageModel: "claude-haiku-4-5",
    supportsBalance: false,
    consoleUrl: "https://console.anthropic.com/settings/billing",
  },
  gemini: {
    id: "gemini",
    label: "Gemini",
    protocol: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModels: ["gemini-2.5-flash", "gemini-2.5-pro"],
    defaultTriageModel: "gemini-2.5-flash",
    supportsBalance: false,
    consoleUrl: "https://aistudio.google.com/usage",
  },
  custom: {
    id: "custom",
    label: "Custom",
    protocol: "openai-compatible",
    baseUrl: "",
    defaultModels: [],
    supportsBalance: false,
  },
};

function extractUrlPartsUi(rawUrl?: string): { host: string; pathname: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return { host: "", pathname: "" };
  try {
    const parsed = new URL(trimmed);
    return {
      host: parsed.hostname.toLowerCase(),
      pathname: parsed.pathname.toLowerCase(),
    };
  } catch {
    return { host: "", pathname: "" };
  }
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function providerSupportsBalanceUi(
  provider: { preset: ApiProviderPresetId; base_url?: string; supportsBalance?: boolean },
): boolean {
  if (provider.supportsBalance === true) return true;
  if (provider.preset === "deepseek" || provider.preset === "kimi" || provider.preset === "mimo") {
    return true;
  }
  const { host, pathname } = extractUrlPartsUi(provider.base_url);
  if (!host) return false;
  if ((host === "api.kimi.com" || host === "api.kimi.ai") && pathname.includes("/coding")) {
    return true;
  }
  return (
    hostMatches(host, "deepseek.com") ||
    hostMatches(host, "moonshot.cn") ||
    hostMatches(host, "moonshot.ai") ||
    hostMatches(host, "xiaomimimo.com")
  );
}

export function resolveConsoleUrlUi(
  provider: { preset: ApiProviderPresetId; base_url?: string; consoleUrl?: string },
  presets: Record<ApiProviderPresetId, NormalizedPreset>,
): string | undefined {
  const { host, pathname } = extractUrlPartsUi(provider.base_url);
  if (pathname.includes("/coding") || host.includes("kimi.com")) {
    return "https://www.kimi.com/code/console";
  }
  if (provider.preset === "kimi" || (host && (hostMatches(host, "moonshot.cn") || hostMatches(host, "moonshot.ai")))) {
    return host && (hostMatches(host, "moonshot.ai") || host === "api.kimi.ai")
      ? "https://platform.moonshot.ai/console/account"
      : "https://platform.moonshot.cn/console/account";
  }
  if (provider.preset === "deepseek" || (host && hostMatches(host, "deepseek.com"))) {
    return "https://platform.deepseek.com/usage";
  }
  if (provider.preset === "mimo" || (host && hostMatches(host, "xiaomimimo.com"))) {
    return "https://platform.xiaomimimo.com/console/plan-manage";
  }
  return provider.consoleUrl || presets[provider.preset]?.consoleUrl || FALLBACK_PRESETS[provider.preset]?.consoleUrl;
}

export function normalizePresetsMap(
  raw: ApiProviderPreset[] | Record<string, ApiProviderPreset> | undefined | null,
): Record<ApiProviderPresetId, NormalizedPreset> {
  const result: Record<ApiProviderPresetId, NormalizedPreset> = { ...FALLBACK_PRESETS };
  if (!raw) return result;
  const list = Array.isArray(raw) ? raw : Object.values(raw);
  for (const item of list) {
    const id = (item.id || item.preset) as ApiProviderPresetId | undefined;
    if (!id || !(id in result)) continue;
    const base = result[id];
    const baseUrl = item.base_url ?? item.baseUrl ?? base.baseUrl;
    const defaultModels = Array.isArray(item.default_models)
      ? item.default_models
      : Array.isArray(item.defaultModels)
        ? item.defaultModels
        : item.default_model
          ? [item.default_model]
          : item.defaultModel
            ? [item.defaultModel]
            : base.defaultModels;
    result[id] = {
      id,
      label: item.label || base.label,
      protocol: item.protocol || base.protocol,
      baseUrl,
      defaultModels: defaultModels.length > 0 ? [...new Set(defaultModels)] : base.defaultModels,
      defaultTriageModel:
        item.default_triage_model ?? item.defaultTriageModel ?? base.defaultTriageModel,
      supportsBalance: item.supportsBalance ?? base.supportsBalance,
      consoleUrl: item.consoleUrl ?? base.consoleUrl,
    };
  }
  return result;
}
