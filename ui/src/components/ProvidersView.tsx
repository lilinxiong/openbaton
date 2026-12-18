/** @jsxImportSource preact */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  acceptGlobalThirdPartyDisclaimer,
  deleteProvider,
  fetchProviderBalance,
  fetchProviderModels,
  fetchProviders,
  saveProvider,
  testProviderConnection,
} from "../api";
import { formatFetchedAt } from "../i18n";
import type {
  ApiProviderPreset,
  ApiProviderPresetId,
  ApiProviderProtocol,
  ApiProviderStatus,
  ApiProviderWorkMode,
  BannerType,
  ProviderBalanceResult,
  SaveProviderRequest,
  TranslateFn,
  UiLang,
} from "../types";

export interface ProvidersViewProps {
  token: string;
  lang: UiLang;
  t: TranslateFn;
  onProvidersChanged?: (providers: ApiProviderStatus[]) => void;
  onBanner?: (type: BannerType, text: string) => void;
}

type ProviderModePoolKey =
  | "execution_models"
  | "implementation_models"
  | "investigation_models"
  | "review_models"
  | "triage_models";

interface WorkModeSpec {
  mode: ApiProviderWorkMode;
  poolKey: ProviderModePoolKey;
}

const WORK_MODES: readonly WorkModeSpec[] = [
  { mode: "execution", poolKey: "execution_models" },
  { mode: "implementation", poolKey: "implementation_models" },
  { mode: "investigation", poolKey: "investigation_models" },
  { mode: "review", poolKey: "review_models" },
  { mode: "triage", poolKey: "triage_models" },
];

const PRESET_ORDER: readonly ApiProviderPresetId[] = [
  "deepseek",
  "kimi",
  "mimo",
  "openai",
  "anthropic",
  "gemini",
  "custom",
];

interface NormalizedPreset {
  id: ApiProviderPresetId;
  label: string;
  protocol: ApiProviderProtocol;
  baseUrl: string;
  defaultModels: string[];
  defaultTriageModel?: string;
  supportsBalance?: boolean;
  consoleUrl?: string;
}

const FALLBACK_PRESETS: Record<ApiProviderPresetId, NormalizedPreset> = {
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

function providerSupportsBalanceUi(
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

function resolveConsoleUrlUi(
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

function formatCurrencyAmount(currency: string, amount: string): string {
  const upper = currency.trim().toUpperCase();
  if (upper === "CNY" || upper === "RMB") return `¥${amount}`;
  if (upper === "USD") return `$${amount}`;
  return `${amount} ${upper}`;
}

function quotaSeverityClass(usedPercent: number): string {
  if (usedPercent >= 95) return "is-danger";
  if (usedPercent >= 75) return "is-warn";
  return "is-ok";
}

function formatQuotaWindowShortLabel(name: string): string {
  const s = name.trim().toLowerCase();
  const hourMatch = s.match(/^(\d+)\s*h(?:our|r)?s?$/);
  if (hourMatch) return `${hourMatch[1]}h`;
  const dayMatch = s.match(/^(\d+)\s*d(?:ay)?s?$/);
  if (dayMatch) return `${dayMatch[1]}d`;
  const minMatch = s.match(/^(\d+)\s*m(?:in(?:ute)?)?s?$/);
  if (minMatch) return `${minMatch[1]}m`;
  if (s === "month") return "1M";
  return name.trim();
}

interface ProviderDraft {
  isNew: boolean;
  id: string;
  name: string;
  preset: ApiProviderPresetId;
  protocol: ApiProviderProtocol;
  base_url: string;
  models: string[];
  execution_models: string[];
  implementation_models: string[];
  investigation_models: string[];
  review_models: string[];
  triage_models: string[];
  apiKeyInput: string;
  clearApiKey: boolean;
  hasApiKey: boolean;
  apiKeyHint: string;
  disclaimer_accepted_at?: string;
  enabled: boolean;
  mr_enabled?: boolean;
  allowed_hosts: string[];
}

export function normalizeProvidersCollection(
  raw: ApiProviderStatus[] | Record<string, ApiProviderStatus> | undefined | null,
): ApiProviderStatus[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  return Object.values(raw);
}

function normalizePresetsMap(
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

function draftFromStatus(provider: ApiProviderStatus): ProviderDraft {
  return {
    isNew: false,
    id: provider.id,
    name: provider.name,
    preset: provider.preset,
    protocol: provider.protocol,
    base_url: provider.base_url,
    models: [...(provider.models ?? [])],
    execution_models: [...(provider.execution_models ?? [])],
    implementation_models: [...(provider.implementation_models ?? [])],
    investigation_models: [...(provider.investigation_models ?? [])],
    review_models: [...(provider.review_models ?? [])],
    triage_models: [...(provider.triage_models ?? [])],
    apiKeyInput: "",
    clearApiKey: false,
    hasApiKey: Boolean(provider.hasApiKey),
    apiKeyHint: provider.apiKeyHint || provider.maskedApiKey || "",
    disclaimer_accepted_at: provider.disclaimer_accepted_at,
    enabled: provider.enabled !== false,
    mr_enabled: provider.mr_enabled,
    allowed_hosts: [...(provider.allowed_hosts ?? [])],
  };
}

function nextUniqueProviderId(
  presetId: ApiProviderPresetId,
  existing: readonly ApiProviderStatus[],
): string {
  const base = presetId === "custom" ? "custom-provider" : presetId;
  if (!existing.some((p) => p.id === base)) return base;
  let n = 2;
  while (existing.some((p) => p.id === `${base}-${n}`)) {
    n += 1;
  }
  return `${base}-${n}`;
}

function draftFromPreset(
  preset: NormalizedPreset,
  existing: readonly ApiProviderStatus[],
): ProviderDraft {
  const id = nextUniqueProviderId(preset.id, existing);
  const models = [...preset.defaultModels];
  const primary = models[0];
  const triageDefault = preset.defaultTriageModel || primary;
  return {
    isNew: true,
    id,
    name: preset.label,
    preset: preset.id,
    protocol: preset.protocol,
    base_url: preset.baseUrl,
    models,
    execution_models: primary ? [primary] : [],
    implementation_models: primary ? [primary] : [],
    investigation_models: primary ? [primary] : [],
    review_models: primary ? [primary] : [],
    triage_models: triageDefault ? [triageDefault] : [],
    apiKeyInput: "",
    clearApiKey: false,
    hasApiKey: false,
    apiKeyHint: "",
    disclaimer_accepted_at: undefined,
    enabled: true,
    mr_enabled: false,
    allowed_hosts: [],
  };
}

export function ProvidersView({
  token,
  lang,
  t,
  onProvidersChanged,
  onBanner,
}: ProvidersViewProps) {
  const [providers, setProviders] = useState<ApiProviderStatus[]>([]);
  const [presets, setPresets] = useState<Record<ApiProviderPresetId, NormalizedPreset>>(
    FALLBACK_PRESETS,
  );
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);

  const [poolSearch, setPoolSearch] = useState<string>("");
  const [manualModelInput, setManualModelInput] = useState<string>("");
  const [saving, setSaving] = useState<boolean>(false);
  const [testing, setTesting] = useState<boolean>(false);
  const [fetchingModels, setFetchingModels] = useState<boolean>(false);
  const [deleting, setDeleting] = useState<boolean>(false);
  const [confirmDelete, setConfirmDelete] = useState<boolean>(false);
  const [togglingIds, setTogglingIds] = useState<Record<string, boolean>>({});
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [globalDisclaimerAcceptedAt, setGlobalDisclaimerAcceptedAt] = useState<string>("");
  const [disclaimerChecked, setDisclaimerChecked] = useState<boolean>(false);
  const [disclaimerExpanded, setDisclaimerExpanded] = useState<boolean>(false);
  const [statusNotice, setStatusNotice] = useState<{
    type: "success" | "error" | "info";
    text: string;
  } | null>(null);
  const [balanceByProviderId, setBalanceByProviderId] = useState<
    Record<string, ProviderBalanceResult>
  >({});
  const [balanceLoadingId, setBalanceLoadingId] = useState<string | null>(null);
  const autoFetchedBalanceIdsRef = useRef<Set<string>>(new Set());

  const triggerBackgroundBalanceFetch = useCallback(
    (list: readonly ApiProviderStatus[]) => {
      const targets = list.filter(
        (p) =>
          p.hasApiKey &&
          providerSupportsBalanceUi(p) &&
          !autoFetchedBalanceIdsRef.current.has(p.id),
      );
      if (targets.length === 0) return;
      for (const p of targets) {
        autoFetchedBalanceIdsRef.current.add(p.id);
      }
      void Promise.allSettled(
        targets.map(async (p) => {
          const res = await fetchProviderBalance(token, p.id);
          setBalanceByProviderId((prev) => ({ ...prev, [p.id]: res }));
        }),
      );
    },
    [token],
  );

  const loadAll = useCallback(
    async (selectTargetId?: string | null) => {
      setLoading(true);
      setLoadError(null);
      try {
        const res = await fetchProviders(token);
        setGlobalDisclaimerAcceptedAt(res.thirdPartyDisclaimerAcceptedAt ?? "");
        const list = normalizeProvidersCollection(res.providers);
        setProviders(list);
        onProvidersChanged?.(list);
        setPresets(normalizePresetsMap(res.presets));
        triggerBackgroundBalanceFetch(list);
        const target =
          (selectTargetId ? list.find((p) => p.id === selectTargetId) : undefined) ??
          (selectedId ? list.find((p) => p.id === selectedId) : undefined) ??
          list[0] ??
          null;
        if (target) {
          setSelectedId(target.id);
          setDraft(draftFromStatus(target));
        } else {
          setSelectedId(null);
          setDraft(null);
        }
      } catch (err) {
        setLoadError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [token, selectedId, onProvidersChanged],
  );

  useEffect(() => {
    void loadAll();
  }, [token]);

  const selectExistingProvider = (provider: ApiProviderStatus) => {
    setSelectedId(provider.id);
    setDraft(draftFromStatus(provider));
    setStatusNotice(null);
    setConfirmDelete(false);
    setDisclaimerChecked(false);
    setDisclaimerExpanded(false);
    setPoolSearch("");
    setManualModelInput("");
    if (!balanceByProviderId[provider.id]) {
      triggerBackgroundBalanceFetch([provider]);
    }
  };

  const handleQuickAddPreset = (presetId: ApiProviderPresetId) => {
    const preset = presets[presetId] ?? FALLBACK_PRESETS[presetId];
    const nextDraft = draftFromPreset(preset, providers);
    setSelectedId(nextDraft.id);
    setDraft(nextDraft);
    setStatusNotice(null);
    setConfirmDelete(false);
    setDisclaimerChecked(false);
    setDisclaimerExpanded(false);
    setPoolSearch("");
    setManualModelInput("");
  };

  const buildSavePayload = (current: ProviderDraft, extra?: Partial<SaveProviderRequest>): SaveProviderRequest => {
    const payload: SaveProviderRequest = {
      name: current.name.trim() || current.id.trim(),
      preset: current.preset,
      protocol: current.protocol,
      base_url: current.base_url.trim(),
      models: current.models,
      execution_models: current.execution_models,
      implementation_models: current.implementation_models,
      investigation_models: current.investigation_models,
      review_models: current.review_models,
      triage_models: current.triage_models,
      enabled: current.enabled,
      ...(current.apiKeyInput.trim() ? { apiKey: current.apiKeyInput.trim() } : {}),
      ...(current.clearApiKey ? { clearApiKey: true } : {}),
      ...extra,
    };
    return payload;
  };

  const handleToggleProviderEnabled = async (
    provider: ApiProviderStatus,
    nextEnabled: boolean,
  ) => {
    if (togglingIds[provider.id]) return;
    const prevEnabled = provider.enabled !== false;
    setTogglingIds((prev) => ({ ...prev, [provider.id]: true }));
    setToggleError(null);
    setProviders((prev) => {
      const next = prev.map((p) => (p.id === provider.id ? { ...p, enabled: nextEnabled } : p));
      onProvidersChanged?.(next);
      return next;
    });
    setDraft((prev) =>
      prev && !prev.isNew && prev.id === provider.id ? { ...prev, enabled: nextEnabled } : prev,
    );
    try {
      const res = await saveProvider(token, provider.id, { enabled: nextEnabled });
      const saved = res.provider;
      setProviders((prev) => {
        const next = prev.map((p) => (p.id === saved.id ? saved : p));
        onProvidersChanged?.(next);
        return next;
      });
      setDraft((prev) =>
        prev && !prev.isNew && prev.id === saved.id
          ? { ...prev, enabled: saved.enabled !== false }
          : prev,
      );
    } catch (err) {
      const errText = t("providerToggleFailedMsg", {
        err: err instanceof Error ? err.message : String(err),
      });
      setProviders((prev) => {
        const reverted = prev.map((p) =>
          p.id === provider.id ? { ...p, enabled: prevEnabled } : p,
        );
        onProvidersChanged?.(reverted);
        return reverted;
      });
      setDraft((prev) =>
        prev && !prev.isNew && prev.id === provider.id ? { ...prev, enabled: prevEnabled } : prev,
      );
      setToggleError(errText);
      onBanner?.("error", errText);
    } finally {
      setTogglingIds((prev) => {
        const next = { ...prev };
        delete next[provider.id];
        return next;
      });
    }
  };

  const persistDraft = async (
    current: ProviderDraft,
    extra?: Partial<SaveProviderRequest>,
  ): Promise<ApiProviderStatus> => {
    const cleanId = current.id.trim();
    const cleanUrl = current.base_url.trim();
    if (!cleanId || !cleanUrl) {
      throw new Error(t("providerValidationError"));
    }
    const res = await saveProvider(token, cleanId, buildSavePayload(current, extra));
    const saved = res.provider;
    setProviders((prev) => {
      const exists = prev.some((p) => p.id === saved.id);
      const next = exists
        ? prev.map((p) => (p.id === saved.id ? saved : p))
        : [...prev, saved];
      onProvidersChanged?.(next);
      return next;
    });
    setSelectedId(saved.id);
    setDraft(draftFromStatus(saved));
    return saved;
  };

  const handleSave = async () => {
    if (!draft || saving) return;
    setSaving(true);
    setStatusNotice(null);
    try {
      const hadNewKey = Boolean(draft.apiKeyInput.trim());
      const saved = await persistDraft(draft);
      setStatusNotice({
        type: "success",
        text: t("providerSavedMsg", { name: saved.name }),
      });
      if (saved.hasApiKey && providerSupportsBalanceUi(saved) && (hadNewKey || !balanceByProviderId[saved.id])) {
        autoFetchedBalanceIdsRef.current.delete(saved.id);
        triggerBackgroundBalanceFetch([saved]);
      }
    } catch (err) {
      setStatusNotice({
        type: "error",
        text: t("providerSaveFailedMsg", {
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async () => {
    if (!draft || testing) return;
    setTesting(true);
    setStatusNotice(null);
    try {
      const saved = await persistDraft(draft);
      const res = await testProviderConnection(token, saved.id, {
        base_url: saved.base_url,
        protocol: saved.protocol,
        model: saved.triage_models[0] || saved.review_models[0] || saved.models[0],
      });
      if (res.balance) {
        setBalanceByProviderId((prev) => ({ ...prev, [saved.id]: res.balance! }));
      } else if (res.ok && saved.hasApiKey && providerSupportsBalanceUi(saved)) {
        autoFetchedBalanceIdsRef.current.delete(saved.id);
        triggerBackgroundBalanceFetch([saved]);
      }
      if (res.ok) {
        setStatusNotice({
          type: "success",
          text: t("providerTestConnSuccess", {
            latency: res.latencyMs ?? 0,
            count: res.modelsCount ?? res.models?.length ?? saved.models.length,
          }),
        });
      } else {
        setStatusNotice({
          type: "error",
          text: t("providerTestConnFailed", { err: res.error || "Unknown error" }),
        });
      }
    } catch (err) {
      setStatusNotice({
        type: "error",
        text: t("providerTestConnFailed", {
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleRefreshBalance = async () => {
    if (!draft || balanceLoadingId === draft.id) return;
    const targetId = draft.id.trim();
    if (!targetId) return;
    setBalanceLoadingId(targetId);
    try {
      const res = await fetchProviderBalance(token, targetId, {
        ...(draft.apiKeyInput.trim() ? { apiKey: draft.apiKeyInput.trim() } : {}),
        base_url: draft.base_url.trim(),
        protocol: draft.protocol,
        preset: draft.preset,
      });
      setBalanceByProviderId((prev) => ({ ...prev, [targetId]: res }));
    } catch (err) {
      setBalanceByProviderId((prev) => ({
        ...prev,
        [targetId]: {
          supported: providerSupportsBalanceUi(draft),
          ok: false,
          consoleUrl: resolveConsoleUrlUi(draft, presets),
          fetchedAt: new Date().toISOString(),
          error: err instanceof Error ? err.message : String(err),
        },
      }));
    } finally {
      setBalanceLoadingId((cur) => (cur === targetId ? null : cur));
    }
  };

  const handleFetchModels = async () => {
    if (!draft || fetchingModels) return;
    setFetchingModels(true);
    setStatusNotice(null);
    try {
      const saved = await persistDraft(draft);
      const res = await fetchProviderModels(token, saved.id, {
        save: true,
        base_url: saved.base_url,
        protocol: saved.protocol,
      });
      if (res.provider) {
        setProviders((prev) => {
          const next = prev.map((p) => (p.id === res.provider!.id ? res.provider! : p));
          onProvidersChanged?.(next);
          return next;
        });
        setDraft(draftFromStatus(res.provider));
      } else if (Array.isArray(res.models)) {
        const merged = Array.from(new Set([...saved.models, ...res.models]));
        setDraft((prev) => (prev ? { ...prev, models: merged } : prev));
      }
      setStatusNotice({
        type: "success",
        text: t("providerFetchModelsSuccess", {
          count: res.models?.length ?? 0,
          latency: res.latencyMs ?? 0,
        }),
      });
    } catch (err) {
      setStatusNotice({
        type: "error",
        text: t("providerFetchModelsFailed", {
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setFetchingModels(false);
    }
  };

  const handleDelete = async () => {
    if (!draft || draft.isNew || deleting) return;
    setDeleting(true);
    setStatusNotice(null);
    const removedName = draft.name;
    const removedId = draft.id;
    try {
      await deleteProvider(token, removedId);
      const nextList = providers.filter((p) => p.id !== removedId);
      setProviders(nextList);
      onProvidersChanged?.(nextList);
      setConfirmDelete(false);
      if (nextList.length > 0) {
        setSelectedId(nextList[0].id);
        setDraft(draftFromStatus(nextList[0]));
      } else {
        setSelectedId(null);
        setDraft(null);
      }
      onBanner?.("success", t("providerDeletedMsg", { name: removedName }));
    } catch (err) {
      setStatusNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setDeleting(false);
    }
  };

  const handleAcceptDisclaimer = async () => {
    if (!disclaimerChecked || saving) return;
    setSaving(true);
    setStatusNotice(null);
    try {
      const res = await acceptGlobalThirdPartyDisclaimer(token);
      setGlobalDisclaimerAcceptedAt(res.thirdPartyDisclaimerAcceptedAt);
      setDisclaimerChecked(false);
      await loadAll(selectedId);
    } catch (err) {
      setStatusNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleAddManualModel = () => {
    if (!draft) return;
    const modelId = manualModelInput.trim();
    if (!modelId) return;
    if (!draft.models.includes(modelId)) {
      setDraft((prev) => (prev ? { ...prev, models: [...prev.models, modelId] } : prev));
    }
    setManualModelInput("");
  };

  const handleRemovePoolModel = (modelId: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        models: prev.models.filter((m) => m !== modelId),
        execution_models: prev.execution_models.filter((m) => m !== modelId),
        implementation_models: prev.implementation_models.filter((m) => m !== modelId),
        investigation_models: prev.investigation_models.filter((m) => m !== modelId),
        review_models: prev.review_models.filter((m) => m !== modelId),
        triage_models: prev.triage_models.filter((m) => m !== modelId),
      };
    });
  };

  const toggleModeModel = (poolKey: ProviderModePoolKey, modelId: string) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const list = prev[poolKey];
      const exists = list.includes(modelId);
      return {
        ...prev,
        [poolKey]: exists ? list.filter((m) => m !== modelId) : [...list, modelId],
      };
    });
  };

  const moveModeModel = (poolKey: ProviderModePoolKey, index: number, delta: -1 | 1) => {
    setDraft((prev) => {
      if (!prev) return prev;
      const list = [...prev[poolKey]];
      const target = index + delta;
      if (target < 0 || target >= list.length) return prev;
      const [item] = list.splice(index, 1);
      list.splice(target, 0, item);
      return { ...prev, [poolKey]: list };
    });
  };

  const filteredPoolModels = useMemo(() => {
    if (!draft) return [];
    const q = poolSearch.trim().toLowerCase();
    if (!q) return draft.models;
    return draft.models.filter((m) => m.toLowerCase().includes(q));
  }, [draft, poolSearch]);

  const disclaimerAcceptedAt =
    globalDisclaimerAcceptedAt ||
    draft?.disclaimer_accepted_at ||
    providers.find((p) => p.disclaimer_accepted_at)?.disclaimer_accepted_at ||
    "";
  const hasAcceptedDisclaimer = Boolean(disclaimerAcceptedAt);

  return (
    <div class="content-container providers-view" id="providers-view">
      {/* Header Card */}
      <div class="card">
        <div class="card-header" style={{ marginBottom: 0 }}>
          <div>
            <h2 class="card-title">{t("providersTitle")}</h2>
            <div class="card-subtitle">{t("providersSubtitle")}</div>
          </div>
        </div>
      </div>

      {/* Page-level One-Time Third-Party Disclaimer Strip */}
      <div
        class={`plugin-disclaimer-card${hasAcceptedDisclaimer ? " is-accepted" : ""}`}
        id="provider-disclaimer-card"
      >
        {hasAcceptedDisclaimer ? (
          <>
            <div class="plugin-disclaimer-compact-row">
              <span
                class="plugin-disclaimer-compact-text"
                id="provider-disclaimer-accepted-badge"
              >
                {t("providerDisclaimerAcceptedCompact", {
                  time: formatFetchedAt(disclaimerAcceptedAt, lang) || disclaimerAcceptedAt,
                })}
              </span>
              <button
                type="button"
                class="plugin-disclaimer-toggle-btn"
                id="btn-provider-disclaimer-toggle"
                aria-expanded={disclaimerExpanded}
                onClick={() => setDisclaimerExpanded((v) => !v)}
              >
                [
                {disclaimerExpanded
                  ? t("disclaimerHideDetailsBtn")
                  : t("disclaimerShowDetailsBtn")}{" "}
                {disclaimerExpanded ? "▴" : "▾"}]
              </button>
            </div>
            {disclaimerExpanded && (
              <ul class="plugin-disclaimer-list">
                <li>{t("providerDisclaimerP1")}</li>
                <li>{t("providerDisclaimerP2")}</li>
                <li>{t("providerDisclaimerP3")}</li>
              </ul>
            )}
          </>
        ) : (
          <>
            <div class="plugin-disclaimer-header">
              <span class="dot warn" aria-hidden="true" />
              <h4 class="plugin-section-title">{t("providerDisclaimerTitle")}</h4>
            </div>
            <ul class="plugin-disclaimer-list">
              <li>{t("providerDisclaimerP1")}</li>
              <li>{t("providerDisclaimerP2")}</li>
              <li>{t("providerDisclaimerP3")}</li>
            </ul>
            <div class="plugin-disclaimer-ack-row">
              <label class="plugin-confirm-checkbox-row" htmlFor="chk-provider-disclaimer">
                <input
                  id="chk-provider-disclaimer"
                  type="checkbox"
                  checked={disclaimerChecked}
                  disabled={saving}
                  onChange={(e) =>
                    setDisclaimerChecked((e.currentTarget as HTMLInputElement).checked)
                  }
                />
                <span>{t("providerDisclaimerCheckbox")}</span>
              </label>
              <button
                type="button"
                class="btn btn-sm btn-primary"
                id="btn-provider-accept-disclaimer"
                disabled={!disclaimerChecked || saving}
                onClick={() => void handleAcceptDisclaimer()}
              >
                {t("providerDisclaimerAcceptBtn")}
              </button>
            </div>
          </>
        )}
      </div>

      {loadError && (
        <div class="notice error" role="alert">
          <span>{loadError}</span>
          <button type="button" class="btn btn-sm" onClick={() => void loadAll()}>
            {t("insightsRetry")}
          </button>
        </div>
      )}

      <div class="providers-workbench">
        {/* (a) Left Provider Selector & Quick-Add Presets */}
        <aside class="card providers-sidebar-card">
          <div class="providers-sidebar-section">
            <div class="field-label" style={{ marginBottom: "8px" }}>
              {t("providersListTitle")}
            </div>
            {toggleError && (
              <div class="notice error provider-toggle-error" role="alert">
                <span>{toggleError}</span>
                <button type="button" class="btn btn-sm" onClick={() => setToggleError(null)}>
                  {t("dismiss")}
                </button>
              </div>
            )}
            {loading && providers.length === 0 ? (
              <div class="field-hint">{t("loadingState")}</div>
            ) : providers.length === 0 && !draft?.isNew ? (
              <div class="field-hint">{t("providersEmptyList")}</div>
            ) : (
              <div class="providers-list">
                {providers.map((p) => {
                  const active = !draft?.isNew && selectedId === p.id;
                  const isEnabled = p.enabled !== false;
                  const isToggling = Boolean(togglingIds[p.id]);
                  const bal = balanceByProviderId[p.id];
                  const primaryBal = bal?.ok && bal.supported ? bal.balances?.[0] : undefined;
                  const cardQuotas =
                    bal?.ok && bal.supported && bal.quotas && bal.quotas.length > 0
                      ? bal.quotas.slice(0, 2)
                      : [];
                  return (
                    <div
                      key={p.id}
                      role="button"
                      tabIndex={0}
                      class={`provider-list-item ${active ? "active" : ""} ${!isEnabled ? "is-disabled" : ""}`}
                      data-provider-id={p.id}
                      onClick={() => selectExistingProvider(p)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          selectExistingProvider(p);
                        }
                      }}
                    >
                      <div class="provider-list-item-top">
                        <strong class="provider-list-name">{p.name}</strong>
                        <span class="provider-list-item-controls">
                          {cardQuotas.length > 1 ? (
                            cardQuotas.map((q) => (
                              <span
                                key={q.name}
                                class={`provider-balance-pill ${quotaSeverityClass(q.usedPercent)}`}
                                title={`${q.name}: ${t("providerQuotaUsedPct", { pct: q.usedPercent })}`}
                              >
                                {`${formatQuotaWindowShortLabel(q.name)} ${q.usedPercent}%`}
                              </span>
                            ))
                          ) : cardQuotas.length === 1 ? (
                            <span
                              class={`provider-balance-pill ${quotaSeverityClass(cardQuotas[0].usedPercent)}`}
                              title={`${cardQuotas[0].name}: ${t("providerQuotaUsedPct", { pct: cardQuotas[0].usedPercent })}`}
                            >
                              {bal?.planCode
                                ? `${bal.planCode.toLowerCase()} · ${cardQuotas[0].usedPercent}%`
                                : t("providerQuotaUsedShort", { pct: cardQuotas[0].usedPercent })}
                            </span>
                          ) : primaryBal ? (
                            <span
                              class={`provider-balance-pill ${bal?.isAvailable === false ? "is-empty" : "is-ok"}`}
                            >
                              {formatCurrencyAmount(primaryBal.currency, primaryBal.totalBalance)}
                            </span>
                          ) : null}
                          <span
                            class={`dot ${p.hasApiKey ? "on" : "warn"}`}
                            title={
                              p.hasApiKey
                                ? t("providerApiKeyConfiguredHint", { hint: p.apiKeyHint || "••••" })
                                : t("providerApiKeyNotSet")
                            }
                          />
                          <label
                            class={`toggle provider-card-toggle ${isToggling ? "is-busy" : ""}`}
                            title={t("providerToggleTitle")}
                            onClick={(e) => e.stopPropagation()}
                            onKeyDown={(e) => e.stopPropagation()}
                          >
                            <input
                              id={`toggle-provider-card-${p.id}`}
                              type="checkbox"
                              aria-label={p.name}
                              checked={isEnabled}
                              disabled={isToggling}
                              onChange={(e) => {
                                e.stopPropagation();
                                void handleToggleProviderEnabled(
                                  p,
                                  (e.currentTarget as HTMLInputElement).checked,
                                );
                              }}
                            />
                            <span class="toggle-track"><span class="toggle-thumb" /></span>
                          </label>
                        </span>
                      </div>
                      <div class="provider-list-item-meta">
                        <span class="badge mono">{p.id}</span>
                        <span class="badge">{p.protocol}</span>
                        {!isEnabled ? (
                          <span class="badge provider-disabled-badge">
                            {t("providerDisabledBadge")}
                          </span>
                        ) : (
                          p.mr_enabled && (
                            <span class="badge enabled">{t("providerMrActiveBadge")}</span>
                          )
                        )}
                      </div>
                    </div>
                  );
                })}
                {draft?.isNew && (
                  <div class="provider-list-item active is-draft">
                    <div class="provider-list-item-top">
                      <strong class="provider-list-name">{draft.name || draft.id}</strong>
                      <span class="badge warn">new</span>
                    </div>
                    <div class="provider-list-item-meta">
                      <span class="badge mono">{draft.id}</span>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          <div class="providers-sidebar-section providers-presets-section">
            <div class="field-label" style={{ marginBottom: "8px" }}>
              {t("providersQuickAddTitle")}
            </div>
            <div class="providers-preset-grid">
              {PRESET_ORDER.map((presetId) => (
                <button
                  key={presetId}
                  type="button"
                  class="btn btn-sm providers-preset-btn"
                  id={`btn-add-preset-${presetId}`}
                  onClick={() => handleQuickAddPreset(presetId)}
                >
                  + {t(`providerPreset_${presetId}`)}
                </button>
              ))}
            </div>
          </div>
        </aside>

        {/* Right Detail Configuration Panel */}
        <div class="providers-detail-col">
          {!draft ? (
            <div class="card providers-empty-detail">
              <div class="field-hint">{t("providersSelectHint")}</div>
            </div>
          ) : (
            <>
              {/* (b) Independent Provider Connection & Key Card */}
              <div class="card" id="provider-config-card">
                <div class="card-header">
                  <div>
                    <h3 class="card-title">
                      <span>{draft.name || draft.id}</span>
                      <span class="badge mono">{draft.id}</span>
                      <span class={`badge ${draft.hasApiKey ? "enabled" : "warn"}`}>
                        {draft.hasApiKey
                          ? t("providerApiKeyConfiguredHint", {
                              hint: draft.apiKeyHint || "••••",
                            })
                          : t("providerApiKeyNotSet")}
                      </span>
                      {!draft.enabled && (
                        <span class="badge provider-disabled-badge">
                          {t("providerDisabledBadge")}
                        </span>
                      )}
                    </h3>
                  </div>
                  <div class="header-actions">
                    <label
                      class={`toggle provider-detail-toggle ${!draft.isNew && togglingIds[draft.id] ? "is-busy" : ""}`}
                      title={t("providerToggleTitle")}
                    >
                      <input
                        id="toggle-provider-detail-enabled"
                        type="checkbox"
                        checked={draft.enabled}
                        disabled={!draft.isNew && Boolean(togglingIds[draft.id])}
                        onChange={(e) => {
                          const nextEnabled = (e.currentTarget as HTMLInputElement).checked;
                          if (draft.isNew) {
                            setDraft((prev) => (prev ? { ...prev, enabled: nextEnabled } : prev));
                            return;
                          }
                          const targetProvider = providers.find((p) => p.id === draft.id);
                          if (targetProvider) {
                            void handleToggleProviderEnabled(targetProvider, nextEnabled);
                          }
                        }}
                      />
                      <span class="toggle-track"><span class="toggle-thumb" /></span>
                      <span>
                        {draft.enabled ? t("enabled") : t("providerDisabledBadge")}
                      </span>
                    </label>
                    {!draft.isNew && (
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        id="btn-provider-delete-toggle"
                        disabled={saving || deleting}
                        onClick={() => setConfirmDelete((v) => !v)}
                      >
                        {t("providerDeleteBtn")}
                      </button>
                    )}
                    <button
                      type="button"
                      class="btn btn-sm"
                      id="btn-provider-test-conn"
                      disabled={testing || saving || !draft.base_url.trim()}
                      onClick={() => void handleTestConnection()}
                    >
                      {testing ? t("providerTestingConnBtn") : t("providerTestConnBtn")}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm"
                      id="btn-provider-fetch-models"
                      disabled={fetchingModels || saving || !draft.base_url.trim()}
                      onClick={() => void handleFetchModels()}
                    >
                      {fetchingModels ? t("providerFetchingModelsBtn") : t("providerFetchModelsBtn")}
                    </button>
                    <button
                      type="button"
                      class="btn btn-sm btn-primary"
                      id="btn-provider-save"
                      disabled={saving || !draft.id.trim() || !draft.base_url.trim()}
                      onClick={() => void handleSave()}
                    >
                      {saving ? t("providerSavingBtn") : t("providerSaveBtn")}
                    </button>
                  </div>
                </div>

                {confirmDelete && !draft.isNew && (
                  <div class="plugin-inline-panel is-danger" style={{ marginBottom: "12px" }}>
                    <div style={{ fontWeight: 600 }}>
                      {t("providerDeleteConfirmText", { name: draft.name })}
                    </div>
                    <div class="plugin-inline-panel-actions">
                      <button
                        type="button"
                        class="btn btn-sm"
                        disabled={deleting}
                        onClick={() => setConfirmDelete(false)}
                      >
                        {t("pluginCancelBtn")}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-danger-solid"
                        id="btn-provider-delete-confirm"
                        disabled={deleting}
                        onClick={() => void handleDelete()}
                      >
                        {t("providerDeleteBtn")}
                      </button>
                    </div>
                  </div>
                )}

                {statusNotice && (
                  <div class={`notice ${statusNotice.type}`} style={{ marginBottom: "12px" }}>
                    <span>{statusNotice.text}</span>
                    <button
                      type="button"
                      class="btn btn-sm"
                      onClick={() => setStatusNotice(null)}
                    >
                      {t("dismiss")}
                    </button>
                  </div>
                )}

                <div class="form-grid">
                  <div class="field">
                    <label class="field-label" htmlFor="input-provider-id">
                      {t("providerIdLabel")}
                    </label>
                    <input
                      id="input-provider-id"
                      type="text"
                      class="input mono"
                      value={draft.id}
                      disabled={!draft.isNew}
                      onInput={(e) => {
                        const val = (e.currentTarget as HTMLInputElement).value;
                        setDraft((p) => (p ? { ...p, id: val } : p));
                      }}
                    />
                  </div>
                  <div class="field">
                    <label class="field-label" htmlFor="input-provider-name">
                      {t("providerNameLabel")}
                    </label>
                    <input
                      id="input-provider-name"
                      type="text"
                      class="input"
                      value={draft.name}
                      onInput={(e) => {
                        const val = (e.currentTarget as HTMLInputElement).value;
                        setDraft((p) => (p ? { ...p, name: val } : p));
                      }}
                    />
                  </div>
                  <div class="field">
                    <label class="field-label" htmlFor="select-provider-protocol">
                      {t("providerProtocolLabel")}
                    </label>
                    <select
                      id="select-provider-protocol"
                      class="select"
                      value={draft.protocol}
                      onChange={(e) => {
                        const val = (e.currentTarget as HTMLSelectElement)
                          .value as ApiProviderProtocol;
                        setDraft((p) => (p ? { ...p, protocol: val } : p));
                      }}
                    >
                      <option value="openai-compatible">openai-compatible</option>
                      <option value="anthropic">anthropic</option>
                      <option value="gemini">gemini</option>
                    </select>
                  </div>
                  <div class="field">
                    <label class="field-label" htmlFor="input-provider-baseurl">
                      {t("providerBaseUrlLabel")}
                    </label>
                    <input
                      id="input-provider-baseurl"
                      type="url"
                      class="input mono"
                      value={draft.base_url}
                      placeholder={t("providerBaseUrlPlaceholder")}
                      onInput={(e) => {
                        const val = (e.currentTarget as HTMLInputElement).value;
                        setDraft((p) => (p ? { ...p, base_url: val } : p));
                      }}
                    />
                  </div>
                  <div class="field full">
                    <label class="field-label" htmlFor="input-provider-apikey">
                      {t("providerApiKeyLabel")}
                    </label>
                    <div class="mr-inline-add-row">
                      <input
                        id="input-provider-apikey"
                        type="password"
                        autocomplete="off"
                        class="input mono"
                        value={draft.apiKeyInput}
                        placeholder={
                          draft.hasApiKey
                            ? t("providerApiKeyReplacePlaceholder")
                            : t("providerApiKeyPlaceholder")
                        }
                        onInput={(e) => {
                          const val = (e.currentTarget as HTMLInputElement).value;
                          setDraft((p) =>
                            p ? { ...p, apiKeyInput: val, clearApiKey: false } : p,
                          );
                        }}
                      />
                      {draft.hasApiKey && (
                        <button
                          type="button"
                          class={`btn btn-sm ${draft.clearApiKey ? "btn-danger-solid" : "btn-danger"}`}
                          id="btn-provider-clear-key"
                          onClick={() =>
                            setDraft((p) =>
                              p
                                ? {
                                    ...p,
                                    clearApiKey: !p.clearApiKey,
                                    apiKeyInput: "",
                                  }
                                : p,
                            )
                          }
                        >
                          {t("providerClearApiKeyBtn")}
                        </button>
                      )}
                    </div>
                    {draft.clearApiKey && (
                      <div class="field-hint" style={{ color: "var(--danger)", marginTop: "4px" }}>
                        {t("providerClearKeyPending")}
                      </div>
                    )}
                  </div>
                  {(() => {
                    const supportsBal = providerSupportsBalanceUi(draft);
                    const bal = balanceByProviderId[draft.id];
                    const consoleUrl = bal?.consoleUrl || resolveConsoleUrlUi(draft, presets);
                    const isBalLoading = balanceLoadingId === draft.id;
                    const hasKeyAvailable =
                      Boolean(draft.apiKeyInput.trim()) || (draft.hasApiKey && !draft.clearApiKey);
                    return (
                      <div class="field full">
                        <div class="provider-balance-strip" id="provider-balance-strip">
                          <div class="provider-balance-main">
                            <span class="field-label" style={{ marginBottom: 0 }}>
                              {t("providerBalanceLabel")}:
                            </span>
                            {supportsBal ? (
                              bal?.ok && bal.supported && bal.quotas && bal.quotas.length > 0 ? (
                                <div class="provider-quota-list">
                                  {bal.quotas.map((q) => (
                                    <div key={q.name} class="provider-quota-row">
                                      <div class="provider-quota-row-head">
                                        <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                                          {bal.planCode && (
                                            <span class="badge mono">{bal.planCode.toUpperCase()}</span>
                                          )}
                                          <strong>{q.name}</strong>
                                        </span>
                                        <span class="provider-balance-breakdown">
                                          {q.unit === "credits" && q.used !== undefined && q.limit !== undefined
                                            ? `${q.used.toLocaleString()} / ${q.limit.toLocaleString()} ${t("providerQuotaCreditsUnit")} · ${t("providerQuotaUsedPct", { pct: q.usedPercent })}`
                                            : t("providerQuotaUsedPct", { pct: q.usedPercent })}
                                          {q.resetsAt
                                            ? ` · ${t("providerQuotaResetsAt", { time: formatFetchedAt(q.resetsAt, lang) || q.resetsAt })}`
                                            : ""}
                                        </span>
                                      </div>
                                      <div class="provider-quota-bar">
                                        <div
                                          class={`provider-quota-fill ${quotaSeverityClass(q.usedPercent)}`}
                                          style={{ width: `${Math.min(100, Math.max(0, q.usedPercent))}%` }}
                                        />
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              ) : bal?.ok && bal.supported && bal.balances && bal.balances.length > 0 ? (
                                <>
                                  {bal.balances.map((entry) => (
                                    <span
                                      key={entry.currency}
                                      style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "6px",
                                        flexWrap: "wrap",
                                      }}
                                    >
                                      <span class="provider-balance-amount">
                                        {formatCurrencyAmount(entry.currency, entry.totalBalance)}
                                      </span>
                                      {(entry.toppedUpBalance !== undefined ||
                                        entry.grantedBalance !== undefined) && (
                                        <span class="provider-balance-breakdown">
                                          (
                                          {[
                                            entry.toppedUpBalance !== undefined
                                              ? t("providerBalanceToppedUp", {
                                                  amount: formatCurrencyAmount(
                                                    entry.currency,
                                                    entry.toppedUpBalance,
                                                  ),
                                                })
                                              : null,
                                            entry.grantedBalance !== undefined
                                              ? t("providerBalanceGranted", {
                                                  amount: formatCurrencyAmount(
                                                    entry.currency,
                                                    entry.grantedBalance,
                                                  ),
                                                })
                                              : null,
                                          ]
                                            .filter(Boolean)
                                            .join(" · ")}
                                          )
                                        </span>
                                      )}
                                    </span>
                                  ))}
                                  {bal.isAvailable === false && (
                                    <span class="badge warn">{t("providerBalanceUnavailable")}</span>
                                  )}
                                </>
                              ) : bal && !bal.ok ? (
                                <span class="field-hint" style={{ color: "var(--danger)", margin: 0 }}>
                                  {bal.error}
                                </span>
                              ) : !hasKeyAvailable ? (
                                <span class="field-hint" style={{ margin: 0 }}>
                                  {t("providerBalanceNeedKey")}
                                </span>
                              ) : (
                                <span class="field-hint" style={{ margin: 0 }}>
                                  {isBalLoading
                                    ? t("providerBalanceRefreshingBtn")
                                    : t("providerBalanceNotFetched")}
                                </span>
                              )
                            ) : (
                              <span class="field-hint" style={{ margin: 0 }}>
                                {t("providerBalanceUnsupportedNote")}
                              </span>
                            )}
                          </div>
                          <div class="provider-balance-actions">
                            {supportsBal && (
                              <button
                                type="button"
                                class="btn btn-sm"
                                id="btn-provider-refresh-balance"
                                disabled={isBalLoading || !hasKeyAvailable || !draft.base_url.trim()}
                                onClick={() => void handleRefreshBalance()}
                              >
                                {isBalLoading
                                  ? t("providerBalanceRefreshingBtn")
                                  : t("providerBalanceRefreshBtn")}
                              </button>
                            )}
                            {consoleUrl && (
                              <a
                                href={consoleUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                class="provider-console-link"
                                id="link-provider-console"
                              >
                                {supportsBal
                                  ? t("providerBalanceConsoleLink")
                                  : t("providerBalanceOpenConsoleLink")}
                              </a>
                            )}
                          </div>
                        </div>
                      </div>
                    );
                  })()}
                </div>
              </div>

              {/* (c) Model Pool & (d) 5-Mode Work-Mode Allocation */}
              <div class="card" id="provider-models-card">
                <div class="card-header">
                  <div>
                    <h3 class="card-title">
                      {t("providerModelPoolTitle")}
                      <span class="badge">{draft.models.length}</span>
                    </h3>
                    <div class="card-subtitle">{t("providerModelPoolSubtitle")}</div>
                  </div>
                </div>

                <div class="mr-inline-add-row" style={{ marginBottom: "10px" }}>
                  <input
                    id="input-provider-manual-model"
                    type="text"
                    class="input mono"
                    value={manualModelInput}
                    placeholder={t("providerModelAddPlaceholder")}
                    onInput={(e) =>
                      setManualModelInput((e.currentTarget as HTMLInputElement).value)
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        e.preventDefault();
                        handleAddManualModel();
                      }
                    }}
                  />
                  <button
                    type="button"
                    class="btn btn-primary"
                    id="btn-provider-add-model"
                    disabled={!manualModelInput.trim()}
                    onClick={handleAddManualModel}
                  >
                    {t("providerModelAddBtn")}
                  </button>
                </div>

                {draft.models.length > 6 && (
                  <input
                    type="search"
                    class="input"
                    style={{ marginBottom: "10px" }}
                    value={poolSearch}
                    placeholder={t("providerModelSearchPlaceholder")}
                    onInput={(e) => setPoolSearch((e.currentTarget as HTMLInputElement).value)}
                  />
                )}

                {draft.models.length === 0 ? (
                  <div class="plugin-whitelist-empty">{t("providerModelPoolEmpty")}</div>
                ) : (
                  <div class="provider-model-pool-list">
                    {filteredPoolModels.map((modelId) => (
                      <div key={modelId} class="provider-pool-row">
                        <div class="provider-pool-model-info">
                          <span class="mono model-id">{modelId}</span>
                          <button
                            type="button"
                            class="btn btn-icon btn-danger"
                            title={t("remove")}
                            onClick={() => handleRemovePoolModel(modelId)}
                          >
                            ×
                          </button>
                        </div>
                        <div class="catalog-item-pills">
                          {WORK_MODES.map((wm) => {
                            const added = draft[wm.poolKey].includes(modelId);
                            return (
                              <button
                                key={wm.mode}
                                type="button"
                                class={`pool-quick-pill ${added ? "added" : ""}`}
                                onClick={() => toggleModeModel(wm.poolKey, modelId)}
                              >
                                {added ? "✓ " : "+ "}
                                {t(`providerModeShort_${wm.mode}`)}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div class="provider-workmodes-divider" />

                <div style={{ marginBottom: "10px" }}>
                  <h4 class="plugin-section-title">{t("providerWorkModesTitle")}</h4>
                  <div class="card-subtitle">{t("providerWorkModesSubtitle")}</div>
                </div>

                <div class="provider-workmodes-grid">
                  {WORK_MODES.map((wm) => {
                    const selected = draft[wm.poolKey];
                    const availableToAdd = draft.models.filter((m) => !selected.includes(m));
                    return (
                      <div key={wm.mode} class="pool-box" id={`provider-pool-${wm.mode}`}>
                        <div class="pool-header">
                          <div>
                            <div class="pool-title">
                              <span class="mono">{t(`providerMode_${wm.mode}`)}</span>
                              <span class="badge">{t("poolCount", { count: selected.length })}</span>
                            </div>
                            <div class="pool-desc">{t(`providerModeDesc_${wm.mode}`)}</div>
                          </div>
                        </div>

                        {selected.length > 0 ? (
                          <div class="pool-list">
                            {selected.map((modelId, index) => (
                              <div key={`${wm.mode}:${modelId}`} class="pool-item">
                                <div class="pool-item-left">
                                  <span class="priority-rank mono">#{index + 1}</span>
                                  <span class="model-id mono">{modelId}</span>
                                </div>
                                <div class="pool-item-actions">
                                  <button
                                    type="button"
                                    class="btn btn-icon"
                                    disabled={index === 0}
                                    title={t("moveUp")}
                                    onClick={() => moveModeModel(wm.poolKey, index, -1)}
                                  >
                                    ↑
                                  </button>
                                  <button
                                    type="button"
                                    class="btn btn-icon"
                                    disabled={index === selected.length - 1}
                                    title={t("moveDown")}
                                    onClick={() => moveModeModel(wm.poolKey, index, 1)}
                                  >
                                    ↓
                                  </button>
                                  <button
                                    type="button"
                                    class="btn btn-icon btn-danger"
                                    title={t("remove")}
                                    onClick={() => toggleModeModel(wm.poolKey, modelId)}
                                  >
                                    ×
                                  </button>
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div class="pool-empty">
                            {t("providerModeEmpty", {
                              short: t(`providerModeShort_${wm.mode}`),
                            })}
                          </div>
                        )}

                        {availableToAdd.length > 0 && (
                          <select
                            class="select provider-mode-add-select"
                            value=""
                            onChange={(e) => {
                              const picked = (e.currentTarget as HTMLSelectElement).value;
                              if (picked) toggleModeModel(wm.poolKey, picked);
                            }}
                          >
                            <option value="">
                              {t("providerModePickerPlaceholder", {
                                mode: t(`providerMode_${wm.mode}`),
                              })}
                            </option>
                            {availableToAdd.map((m) => (
                              <option key={m} value={m}>
                                {m}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>

            </>
          )}
        </div>
      </div>
    </div>
  );
}
