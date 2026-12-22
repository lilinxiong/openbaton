import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  ApiHttpError,
  acceptGlobalThirdPartyDisclaimer,
  deleteProvider,
  fetchProviderBalance,
  fetchProviderModels,
  fetchProviders,
  saveProvider,
  testProviderConnection,
} from "../../api";
import type {
  ApiProviderPresetId,
  ApiProviderStatus,
  BannerType,
  ProviderBalanceResult,
  SaveProviderRequest,
  TranslateFn,
} from "../../types";
import {
  applySavedDraft,
  buildConnectionTestPayload,
  buildSavePayload,
  draftFromPreset,
  draftFromStatus,
  mergeFetchedModels,
  normalizeProvidersCollection,
  parseProviderConcurrency,
  validateProviderProxy,
  type ProviderDraft,
} from "./draftHelpers";
import {
  FALLBACK_PRESETS,
  normalizePresetsMap,
  providerSupportsBalanceUi,
  resolveConsoleUrlUi,
  type NormalizedPreset,
  type ProviderModePoolKey,
} from "./presets";

interface UseProvidersControllerParams {
  token: string;
  t: TranslateFn;
  onProvidersChanged?: (providers: ApiProviderStatus[]) => void;
  onBanner?: (type: BannerType, text: string) => void;
}

export function useProvidersController({
  token,
  t,
  onProvidersChanged,
  onBanner,
}: UseProvidersControllerParams) {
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
          try {
            const res = await fetchProviderBalance(token, p.id, { expected_proxy: p.proxy ?? null });
            setBalanceByProviderId((prev) => ({ ...prev, [p.id]: res }));
          } catch {
            // A later selection may retry using a refreshed provider status.
            autoFetchedBalanceIdsRef.current.delete(p.id);
          }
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
    [token, selectedId, onProvidersChanged, triggerBackgroundBalanceFetch],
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
      const res = await saveProvider(token, provider.id, { enabled: nextEnabled, expected_proxy: provider.proxy ?? null });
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
      const errText = t("providerToggleFailedMsg", { err: await providerRequestError(err) });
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

  const providerRequestError = async (err: unknown): Promise<string> => {
    if (err instanceof ApiHttpError && err.status === 409) {
      try {
        const res = await fetchProviders(token);
        const list = normalizeProvidersCollection(res.providers);
        setProviders(list);
        onProvidersChanged?.(list);
      } catch {
        // Keep the current draft and allow the user to reload from the server.
      }
      return t("providerConflictError");
    }
    return err instanceof Error ? err.message : String(err);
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
    if (parseProviderConcurrency(current.max_concurrency) === undefined) {
      throw new Error(t("providerConcurrencyError"));
    }
    const proxyError = validateProviderProxy(current.proxy, t, current.base_url);
    if (proxyError) throw new Error(proxyError);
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
    setSelectedId((id) => (id === selectedId ? saved.id : id));
    setDraft((prev) => applySavedDraft(prev, current, saved));
    return saved;
  };

  const handleSave = async () => {
    if (!draft || saving || fetchingModels) return;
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
      const errText = await providerRequestError(err);
      setStatusNotice({
        type: "error",
        text: t("providerSaveFailedMsg", {
          err: errText,
        }),
      });
    } finally {
      setSaving(false);
    }
  };

  const handleTestConnection = async (agentModel?: string) => {
    if (!draft || testing || fetchingModels) return;
    setTesting(true);
    setStatusNotice(null);
    try {
      const saved = await persistDraft(draft);
      const res = await testProviderConnection(token, saved.id, buildConnectionTestPayload(saved, agentModel));
      if (agentModel) {
        setStatusNotice(res.ok
          ? { type: "success", text: t("agentTestSuccess", { model: agentModel, latency: res.latencyMs ?? 0 }) }
          : { type: "error", text: res.error || res.message || t("agentTestFailed") });
        return;
      }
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
      const errText = await providerRequestError(err);
      setStatusNotice({
        type: "error",
        text: t("providerTestConnFailed", {
          err: errText,
        }),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleRefreshBalance = async () => {
    if (!draft || balanceLoadingId === draft.id) return;
    const targetId = draft.id.trim();
    if (!targetId || validateProviderProxy(draft.proxy, t, draft.base_url)) return;
    setBalanceLoadingId(targetId);
    try {
      const res = await fetchProviderBalance(token, targetId, {
        ...(draft.apiKeyInput.trim() ? { apiKey: draft.apiKeyInput.trim() } : {}),
        base_url: draft.base_url.trim(),
        protocol: draft.protocol,
        preset: draft.preset,
        proxy: buildSavePayload(draft).proxy,
        expected_proxy: draft.proxyBaseline.value,
      });
      setBalanceByProviderId((prev) => ({ ...prev, [targetId]: res }));
    } catch (err) {
      const errText = await providerRequestError(err);
      setBalanceByProviderId((prev) => ({
        ...prev,
        [targetId]: {
          supported: providerSupportsBalanceUi(draft),
          ok: false,
          consoleUrl: resolveConsoleUrlUi(draft, presets),
          fetchedAt: new Date().toISOString(),
          error: errText,
        },
      }));
    } finally {
      setBalanceLoadingId((cur) => (cur === targetId ? null : cur));
    }
  };

  const handleFetchModels = async () => {
    if (!draft || fetchingModels || testing || saving) return;
    setFetchingModels(true);
    setStatusNotice(null);
    try {
      const saved = await persistDraft(draft);
      const res = await fetchProviderModels(token, saved.id, {
        save: true,
        base_url: saved.base_url,
        protocol: saved.protocol,
        anthropic_auth: saved.anthropic_auth,
        proxy: saved.proxy,
        expected_proxy: saved.proxy ?? null,
      });
      if (res.provider) {
        setProviders((prev) => {
          const next = prev.map((p) => (p.id === res.provider!.id ? res.provider! : p));
          onProvidersChanged?.(next);
          return next;
        });
      }
      setDraft((prev) => mergeFetchedModels(prev, saved, res.models));
      setStatusNotice({
        type: "success",
        text: t("providerFetchModelsSuccess", {
          count: res.models?.length ?? 0,
          latency: res.latencyMs ?? 0,
        }),
      });
    } catch (err) {
      const errText = await providerRequestError(err);
      setStatusNotice({
        type: "error",
        text: t("providerFetchModelsFailed", {
          err: errText,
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

  return {
    providers,
    presets,
    loading,
    loadError,
    selectedId,
    draft,
    setDraft,
    poolSearch,
    setPoolSearch,
    manualModelInput,
    setManualModelInput,
    saving,
    testing,
    fetchingModels,
    deleting,
    confirmDelete,
    setConfirmDelete,
    togglingIds,
    toggleError,
    setToggleError,
    disclaimerChecked,
    setDisclaimerChecked,
    disclaimerExpanded,
    setDisclaimerExpanded,
    statusNotice,
    setStatusNotice,
    balanceByProviderId,
    balanceLoadingId,
    filteredPoolModels,
    disclaimerAcceptedAt,
    hasAcceptedDisclaimer,
    loadAll,
    selectExistingProvider,
    handleQuickAddPreset,
    handleToggleProviderEnabled,
    handleSave,
    handleTestConnection,
    handleRefreshBalance,
    handleFetchModels,
    handleDelete,
    handleAcceptDisclaimer,
    handleAddManualModel,
    handleRemovePoolModel,
    toggleModeModel,
    moveModeModel,
  };
}
