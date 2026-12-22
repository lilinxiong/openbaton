import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fetchMrConfig } from "../../../api";
import type {
  MrCollaborationMode,
  MrConfigResponse,
  MrShortcutAction,
  MrShortcutsConfig,
  ResolvedEngineSummary,
  TranslateFn,
} from "../../../types";
import {
  DEFAULT_MR_SHORTCUTS,
  MR_SHORTCUT_ACTIONS,
  normalizeShortcutString,
  resolveShortcuts,
} from "../shortcuts";
import type { L1TriageOption } from "./FunnelConfigSection";
import {
  clampDiffFontSize,
  DEFAULT_DIFF_FONT_SIZE,
  DEFAULT_FUNNEL_CATEGORIES,
  plannerDraft,
  type PlannerDraft,
  type DraftEngineRow,
  type FunnelNoiseCategory,
} from "./types";
import { useMrAutoSave } from "./useMrAutoSave";
import { useMrCloudAndAuth } from "./useMrCloudAndAuth";
import { useMrCustomPromptDraft } from "./useMrCustomPromptDraft";
import { useMrLocalCliDraft } from "./useMrLocalCliDraft";
import { useMrWorkspaceDirs } from "./useMrWorkspaceDirs";
import { useShortcutRecorder } from "./useShortcutRecorder";

export interface UseMrSettingsStateOptions {
  token: string;
  configData: MrConfigResponse | null;
  t: TranslateFn;
  onConfigUpdated: (next: MrConfigResponse) => void;
  onConfigSaved?: () => void;
}

export function useMrSettingsState({
  token,
  configData,
  t,
  onConfigUpdated,
  onConfigSaved,
}: UseMrSettingsStateOptions) {
  const [enabled, setEnabled] = useState<boolean>(false);
  const [autoReview, setAutoReview] = useState<boolean>(true);
  const [mode, setMode] = useState<MrCollaborationMode>("cross_review");
  const [synthesizerEnabled, setSynthesizerEnabled] = useState<boolean>(true);
  const [synthesizerEngineId, setSynthesizerEngineId] = useState<string>("codex");
  const [diffFontSize, setDiffFontSize] = useState<number>(DEFAULT_DIFF_FONT_SIZE);
  const [shortcuts, setShortcuts] = useState<MrShortcutsConfig>(() => ({
    ...DEFAULT_MR_SHORTCUTS,
  }));
  const [recordingAction, setRecordingAction] = useState<MrShortcutAction | null>(null);
  const [engines, setEngines] = useState<DraftEngineRow[]>([]);

  const [planner, setPlanner] = useState(() => plannerDraft());
  const [funnelL0Enabled, setFunnelL0Enabled] = useState<boolean>(true);
  const [funnelL1Enabled, setFunnelL1Enabled] = useState<boolean>(false);
  const [funnelL1ProviderId, setFunnelL1ProviderId] = useState<string>("");
  const [funnelL1Model, setFunnelL1Model] = useState<string>("");
  const [funnelCustomPrompt, setFunnelCustomPrompt] = useState<string>("");
  const [funnelCategories, setFunnelCategories] = useState<FunnelNoiseCategory[]>(
    DEFAULT_FUNNEL_CATEGORIES,
  );
  const [hydrated, setHydrated] = useState<boolean>(false);

  const skipNextConfigHydrateRef = useRef(false);
  const mountedRef = useRef(true);
  const pendingCustomPromptOverrideRef = useRef<string | null>(null);
  const isDirtyRef = useRef(false);
  const runUnifiedSaveRef = useRef<
    (options?: { customPromptOverride?: string }) => Promise<boolean>
  >(async () => false);
  const markConfigHydratedRef = useRef<
    (continuous: { planner: PlannerDraft; funnelL1Model: string; funnelCustomPrompt: string; diffFontSize: number }) => void
  >(() => {});

  const syncMrConfigFromServer = useCallback(async () => {
    try {
      const updated = await fetchMrConfig(token);
      skipNextConfigHydrateRef.current = true;
      onConfigUpdated(updated);
    } catch {
      skipNextConfigHydrateRef.current = false;
    }
  }, [token, onConfigUpdated]);

  const cloudAndAuth = useMrCloudAndAuth({
    token,
    configData,
    t,
    onConfigUpdated,
    skipNextConfigHydrateRef,
    syncMrConfigFromServer,
  });

  const { hydrateCloudAndSessionsFromConfig, providers } = cloudAndAuth;
  const workspaceDirsState = useMrWorkspaceDirs({ token, t });
  const { hydrateWorkspaceDirs } = workspaceDirsState;
  const customPromptState = useMrCustomPromptDraft({
    configData,
    t,
    mountedRef,
    pendingCustomPromptOverrideRef,
    isDirtyRef,
    runUnifiedSaveRef,
  });
  const { hydrateCustomPrompt } = customPromptState;

  useEffect(() => {
    if (!configData) return;
    if (skipNextConfigHydrateRef.current) {
      skipNextConfigHydrateRef.current = false;
      return;
    }
    const cfg = configData.config;
    setEnabled(cfg.enabled);
    setAutoReview(cfg.auto_review);
    setMode(cfg.mode);
    setSynthesizerEnabled(cfg.synthesizer_enabled);
    setSynthesizerEngineId(cfg.synthesizer_engine_id || "codex");
    const nextDiffFontSize = clampDiffFontSize(cfg.diff_font_size);
    setDiffFontSize(nextDiffFontSize);
    setShortcuts(resolveShortcuts(cfg.shortcuts));
    setRecordingAction(null);
    hydrateWorkspaceDirs(cfg.workspace_dirs);

    const funnel = cfg.funnel;
    const nextFunnelL1Model = funnel?.l1_model ?? "";
    const nextFunnelCustomPrompt = funnel?.custom_prompt ?? "";

    setPlanner(plannerDraft(funnel, configData.defaultPlannerPrompt));
    setFunnelL0Enabled(funnel?.l0_enabled !== false);
    setFunnelL1Enabled(Boolean(funnel?.l1_enabled));
    setFunnelL1ProviderId(funnel?.l1_provider_id ?? "");
    setFunnelL1Model(nextFunnelL1Model);
    setFunnelCustomPrompt(nextFunnelCustomPrompt);
    setFunnelCategories(
      Array.isArray(funnel?.filter_categories)
        ? [...funnel.filter_categories]
        : [...DEFAULT_FUNNEL_CATEGORIES],
    );

    hydrateCustomPrompt(cfg.custom_prompt);

    setEngines(
      configData.engines.map((e: ResolvedEngineSummary) => ({
        id: e.id,
        name: e.name,
        kind: e.kind,
        enabled: e.enabled,
        cli: e.cli,
        cliPreset: e.cliPreset,
        command: e.command,
        args: e.args ? [...e.args] : undefined,
        model: e.model,
        useProxy: e.kind === "local-cli" ? e.useProxy !== false : Boolean(e.useProxy),
        hasApiKey: e.hasApiKey,
        maskedApiKey: e.maskedApiKey,
        batonReviewModels: [...(e.batonReviewModels ?? [])],
        fallbackModels: [...(e.fallbackModels ?? [])],
        cliAvailable: e.cliAvailable,
        available: e.available,
        unavailableReason: e.unavailableReason,
      })),
    );
    hydrateCloudAndSessionsFromConfig(configData);
    markConfigHydratedRef.current({
      planner: plannerDraft(funnel, configData.defaultPlannerPrompt),
      funnelL1Model: nextFunnelL1Model,
      funnelCustomPrompt: nextFunnelCustomPrompt,
      diffFontSize: nextDiffFontSize,
    });
    setHydrated(true);
  }, [configData, hydrateCloudAndSessionsFromConfig, hydrateCustomPrompt, hydrateWorkspaceDirs]);

  const enabledProviders = useMemo(
    () => providers.filter((p) => p.enabled !== false),
    [providers],
  );
  const disabledProviders = useMemo(
    () => providers.filter((p) => p.enabled === false),
    [providers],
  );
  const disabledProviderIds = useMemo(
    () => new Set(disabledProviders.map((p) => p.id)),
    [disabledProviders],
  );

  const builtinEngines = useMemo(
    () => engines.filter((e) => e.kind === "builtin-cli"),
    [engines],
  );
  const localCliEngines = useMemo(
    () => engines.filter((e) => e.kind === "local-cli"),
    [engines],
  );
  const synthesizableEngines = useMemo(() => {
    const providerById = new Map(providers.map((p) => [p.id, p]));
    const result: DraftEngineRow[] = [];
    const seenIds = new Set<string>();

    for (const e of engines) {
      if (e.kind === "plugin") continue;
      const providerId = e.id.startsWith("provider:") ? e.id.slice("provider:".length) : e.id;
      const isProviderEngine =
        e.kind === "api-key" && (e.id.startsWith("provider:") || providerById.has(providerId));
      if (isProviderEngine && disabledProviderIds.has(providerId)) {
        if (e.id !== synthesizerEngineId) continue;
        result.push({
          ...e,
          name: `${e.name} · ${t("providerDisabledBadge")}`,
        });
        seenIds.add(e.id);
        continue;
      }
      result.push(e);
      seenIds.add(e.id);
    }

    for (const p of providers) {
      const engineId = `provider:${p.id}`;
      if (seenIds.has(engineId) || seenIds.has(p.id)) continue;
      const isDisabled = p.enabled === false;
      if (isDisabled && synthesizerEngineId !== engineId) continue;
      const model = p.review_models?.[0] || p.models?.[0] || "";
      result.push({
        id: engineId,
        name: isDisabled ? `${p.name} · ${t("providerDisabledBadge")}` : p.name,
        kind: "api-key",
        enabled: !isDisabled,
        ...(model ? { model } : {}),
        useProxy: false,
        hasApiKey: p.hasApiKey,
        maskedApiKey: p.maskedApiKey || p.apiKeyHint || "",
        batonReviewModels: [...(p.review_models ?? [])],
        fallbackModels: [...(p.models ?? [])],
        cliAvailable: true,
        available: !isDisabled && p.hasApiKey && Boolean(p.base_url) && Boolean(model),
      });
      seenIds.add(engineId);
    }

    return result;
  }, [engines, providers, disabledProviderIds, synthesizerEngineId, t]);

  const l1TriageOptions = useMemo<L1TriageOption[]>(() => {
    const opts: L1TriageOption[] = [];
    for (const p of providers) {
      const isDisabled = p.enabled === false;
      const isSelectedLegacy = p.id === funnelL1ProviderId || p.id === planner.providerId;
      if (isDisabled && !isSelectedLegacy) {
        continue;
      }
      opts.push({
        id: p.id,
        label: isDisabled
          ? `${p.name} (${p.agent_runtime || p.protocol}) · ${t("providerDisabledBadge")}`
          : `${p.name} (${p.agent_runtime || p.protocol})`,
        disabled: isDisabled,
        models: [...new Set([...(p.triage_models ?? []), ...(p.review_models ?? []), ...(p.models ?? [])])],
        resolvedModel: p.triage_models?.[0] || "",
        isProvider: true,
      });
    }
    for (const e of builtinEngines) {
      opts.push({
        id: e.id,
        label: `${e.name} (${e.cli || e.id})`,
        models: [...new Set([...e.batonReviewModels, ...e.fallbackModels, ...(e.model ? [e.model] : [])])],
        resolvedModel: e.batonReviewModels[0] || e.fallbackModels[0] || e.model || "",
        isProvider: false,
      });
    }
    for (const e of localCliEngines) {
      opts.push({
        id: e.id,
        label: `${e.name} (CLI)`,
        models: e.model ? [e.model] : [],
        resolvedModel: e.model || "",
        isProvider: false,
      });
    }
    return opts;
  }, [providers, planner.providerId, funnelL1ProviderId, builtinEngines, localCliEngines, t]);

  const selectedDisabledL1Provider = useMemo(
    () =>
      funnelL1Enabled && funnelL1ProviderId
        ? disabledProviders.find((p) => p.id === funnelL1ProviderId) ?? null
        : null,
    [funnelL1Enabled, funnelL1ProviderId, disabledProviders],
  );

  const selectedL1Option = useMemo(
    () => l1TriageOptions.find((o) => o.id === funnelL1ProviderId) ?? null,
    [l1TriageOptions, funnelL1ProviderId],
  );

  useShortcutRecorder(recordingAction, setRecordingAction, setShortcuts);

  const shortcutConflicts = useMemo(() => {
    const byBinding = new Map<string, MrShortcutAction[]>();
    for (const action of MR_SHORTCUT_ACTIONS) {
      const norm = normalizeShortcutString(shortcuts[action]);
      if (!norm) continue;
      const list = byBinding.get(norm) ?? [];
      list.push(action);
      byBinding.set(norm, list);
    }
    const conflicts = new Map<MrShortcutAction, MrShortcutAction[]>();
    for (const actions of byBinding.values()) {
      if (actions.length < 2) continue;
      for (const action of actions) {
        conflicts.set(
          action,
          actions.filter((a) => a !== action),
        );
      }
    }
    return conflicts;
  }, [shortcuts]);

  const allShortcutsDefault = useMemo(
    () =>
      MR_SHORTCUT_ACTIONS.every(
        (action) =>
          normalizeShortcutString(shortcuts[action]) ===
          normalizeShortcutString(DEFAULT_MR_SHORTCUTS[action]),
      ),
    [shortcuts],
  );

  const toggleEngineEnabled = (engineId: string, nextVal: boolean) => {
    setEngines((prev) => prev.map((e) => (e.id === engineId ? { ...e, enabled: nextVal } : e)));
  };

  const toggleEngineProxy = (engineId: string, nextVal: boolean) => {
    setEngines((prev) => prev.map((e) => (e.id === engineId ? { ...e, useProxy: nextVal } : e)));
  };

  const toggleFunnelCategory = (cat: FunnelNoiseCategory) => {
    setFunnelCategories((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat],
    );
  };

  const localCliState = useMrLocalCliDraft({
    configData,
    engines,
    localCliEngines,
    setEngines,
    synthesizerEngineId,
    setSynthesizerEngineId,
    t,
  });

  const autoSave = useMrAutoSave({
    token,
    hydrated,
    configData,
    enabled,
    autoReview,
    mode,
    synthesizerEnabled,
    synthesizerEngineId,
    diffFontSize,
    shortcuts,
    workspaceDirs: workspaceDirsState.workspaceDirs,
    engines,
    synthesizableEngines,
    providers,
    planner,
    funnelL0Enabled,
    funnelL1Enabled,
    funnelL1ProviderId,
    funnelL1Model,
    funnelCustomPrompt,
    funnelCategories,
    customPrompt: customPromptState.customPrompt,
    customPromptDraft: customPromptState.customPromptDraft,
    customPromptEditing: customPromptState.customPromptEditing,
    t,
    mountedRef,
    skipNextConfigHydrateRef,
    pendingCustomPromptOverrideRef,
    setCustomPrompt: customPromptState.setCustomPrompt,
    setCustomPromptDraft: customPromptState.setCustomPromptDraft,
    setCustomPromptEditing: customPromptState.setCustomPromptEditing,
    setCustomPromptNotice: customPromptState.setCustomPromptNotice,
    setSynthesizerEngineId,
    setEngines,
    onConfigUpdated,
    onConfigSaved,
  });

  isDirtyRef.current = autoSave.isDirty;
  runUnifiedSaveRef.current = autoSave.runUnifiedSave;
  markConfigHydratedRef.current = autoSave.markConfigHydrated;

  return {
    ...cloudAndAuth,
    enabledProviders,
    disabledProviders,
    selectedDisabledL1Provider,
    isDirty: autoSave.isDirty,
    enabled,
    setEnabled,
    autoReview,
    setAutoReview,
    mode,
    setMode,
    synthesizerEnabled,
    setSynthesizerEnabled,
    synthesizerEngineId,
    setSynthesizerEngineId,
    diffFontSize,
    setDiffFontSize,
    shortcuts,
    setShortcuts,
    recordingAction,
    setRecordingAction,
    workspaceDirs: workspaceDirsState.workspaceDirs,
    setWorkspaceDirs: workspaceDirsState.setWorkspaceDirs,
    newWorkspaceDir: workspaceDirsState.newWorkspaceDir,
    setNewWorkspaceDir: workspaceDirsState.setNewWorkspaceDir,
    pickingDir: workspaceDirsState.pickingDir,
    dirPickNotice: workspaceDirsState.dirPickNotice,
    builtinEngines,
    localCliEngines,
    synthesizableEngines,
    planner,
    funnelL0Enabled,
    setPlanner,
    setFunnelL0Enabled,
    funnelL1Enabled,
    setFunnelL1Enabled,
    funnelL1ProviderId,
    setFunnelL1ProviderId,
    funnelL1Model,
    setFunnelL1Model,
    funnelCustomPrompt,
    setFunnelCustomPrompt,
    funnelCategories,
    customPrompt: customPromptState.customPrompt,
    customPromptDraft: customPromptState.customPromptDraft,
    setCustomPromptDraft: customPromptState.setCustomPromptDraft,
    customPromptEditing: customPromptState.customPromptEditing,
    customPromptSaving: customPromptState.customPromptSaving,
    customPromptNotice: customPromptState.customPromptNotice,
    setCustomPromptNotice: customPromptState.setCustomPromptNotice,
    handleStartEditCustomPrompt: customPromptState.handleStartEditCustomPrompt,
    handleResetDefaultCustomPrompt: customPromptState.handleResetDefaultCustomPrompt,
    handleCancelEditCustomPrompt: customPromptState.handleCancelEditCustomPrompt,
    handleSaveCustomPrompt: customPromptState.handleSaveCustomPrompt,
    l1TriageOptions,
    selectedL1Option,
    showLocalCliForm: localCliState.showLocalCliForm,
    setShowLocalCliForm: localCliState.setShowLocalCliForm,
    localCliForm: localCliState.localCliForm,
    setLocalCliForm: localCliState.setLocalCliForm,
    localCliFormError: localCliState.localCliFormError,
    setLocalCliFormError: localCliState.setLocalCliFormError,
    saving: autoSave.saving,
    autoSaveStatus: autoSave.autoSaveStatus,
    saveError: autoSave.saveError,
    setSaveError: autoSave.setSaveError,
    handleRetrySave: autoSave.handleRetrySave,
    shortcutConflicts,
    allShortcutsDefault,
    toggleEngineEnabled,
    toggleEngineProxy,
    toggleFunnelCategory,
    handleOpenAddLocalCliForm: localCliState.handleOpenAddLocalCliForm,
    handleSelectLocalCliPreset: localCliState.handleSelectLocalCliPreset,
    handleEditLocalCliEngine: localCliState.handleEditLocalCliEngine,
    handleDeleteLocalCliEngine: localCliState.handleDeleteLocalCliEngine,
    handleSubmitLocalCliForm: localCliState.handleSubmitLocalCliForm,
    handleAddWorkspaceDir: workspaceDirsState.handleAddWorkspaceDir,
    handlePickWorkspaceDir: workspaceDirsState.handlePickWorkspaceDir,
  };
}
