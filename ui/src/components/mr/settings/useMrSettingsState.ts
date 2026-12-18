import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { fetchMrConfig, pickDirectory, saveMrConfig } from "../../../api";
import type {
  MrCollaborationMode,
  MrConfigResponse,
  MrLocalCliPreset,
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
  buildMrSettingsPayload,
  clampDiffFontSize,
  DEFAULT_DIFF_FONT_SIZE,
  DEFAULT_FUNNEL_CATEGORIES,
  DEFAULT_MR_CUSTOM_PROMPT,
  isMrSettingsDirty,
  joinCliArgs,
  makeInitialLocalCliForm,
  splitCliArgs,
  type DraftEngineRow,
  type FunnelNoiseCategory,
  type LocalCliFormState,
} from "./types";
import { useMrCloudAndAuth } from "./useMrCloudAndAuth";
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
  const [workspaceDirs, setWorkspaceDirs] = useState<string[]>([]);
  const [newWorkspaceDir, setNewWorkspaceDir] = useState<string>("");
  const [pickingDir, setPickingDir] = useState<boolean>(false);
  const [dirPickNotice, setDirPickNotice] = useState<string | null>(null);
  const [engines, setEngines] = useState<DraftEngineRow[]>([]);

  const [funnelL0Enabled, setFunnelL0Enabled] = useState<boolean>(true);
  const [funnelL1Enabled, setFunnelL1Enabled] = useState<boolean>(false);
  const [funnelL1ProviderId, setFunnelL1ProviderId] = useState<string>("");
  const [funnelL1Model, setFunnelL1Model] = useState<string>("");
  const [funnelCustomPrompt, setFunnelCustomPrompt] = useState<string>("");
  const [funnelCategories, setFunnelCategories] = useState<FunnelNoiseCategory[]>(
    DEFAULT_FUNNEL_CATEGORIES,
  );
  const [hydrated, setHydrated] = useState<boolean>(false);

  const [customPrompt, setCustomPrompt] = useState<string>(DEFAULT_MR_CUSTOM_PROMPT);
  const [customPromptDraft, setCustomPromptDraft] = useState<string>(DEFAULT_MR_CUSTOM_PROMPT);
  const [customPromptEditing, setCustomPromptEditing] = useState<boolean>(false);
  const [customPromptSaving, setCustomPromptSaving] = useState<boolean>(false);
  const [customPromptNotice, setCustomPromptNotice] = useState<{
    type: "success" | "error";
    text: string;
  } | null>(null);

  const [showLocalCliForm, setShowLocalCliForm] = useState<boolean>(false);
  const [localCliForm, setLocalCliForm] = useState<LocalCliFormState>(() =>
    makeInitialLocalCliForm(configData?.localCliPresets),
  );
  const [localCliFormError, setLocalCliFormError] = useState<string | null>(null);

  const [saving, setSaving] = useState<boolean>(false);
  const [saveNotice, setSaveNotice] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );

  const skipNextConfigHydrateRef = useRef(false);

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
    setDiffFontSize(clampDiffFontSize(cfg.diff_font_size));
    setShortcuts(resolveShortcuts(cfg.shortcuts));
    setRecordingAction(null);
    setWorkspaceDirs([...(cfg.workspace_dirs ?? [])]);

    const funnel = cfg.funnel;
    setFunnelL0Enabled(funnel?.l0_enabled !== false);
    setFunnelL1Enabled(Boolean(funnel?.l1_enabled));
    setFunnelL1ProviderId(funnel?.l1_provider_id ?? "");
    setFunnelL1Model(funnel?.l1_model ?? "");
    setFunnelCustomPrompt(funnel?.custom_prompt ?? "");
    setFunnelCategories(
      funnel?.filter_categories && funnel.filter_categories.length > 0
        ? [...funnel.filter_categories]
        : [...DEFAULT_FUNNEL_CATEGORIES],
    );

    const hydratedPrompt =
      cfg.custom_prompt === undefined ? DEFAULT_MR_CUSTOM_PROMPT : cfg.custom_prompt;
    setCustomPrompt(hydratedPrompt);
    setCustomPromptDraft(hydratedPrompt);
    setCustomPromptEditing(false);
    setCustomPromptNotice(null);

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
    setHydrated(true);
  }, [configData, hydrateCloudAndSessionsFromConfig]);

  const builtinEngines = useMemo(
    () => engines.filter((e) => e.kind === "builtin-cli"),
    [engines],
  );
  const localCliEngines = useMemo(
    () => engines.filter((e) => e.kind === "local-cli"),
    [engines],
  );
  const synthesizableEngines = useMemo(
    () => engines.filter((e) => e.kind !== "plugin"),
    [engines],
  );

  const l1TriageOptions = useMemo<L1TriageOption[]>(() => {
    const opts: L1TriageOption[] = [];
    for (const p of providers) {
      opts.push({
        id: p.id,
        label: `${p.name} (${p.protocol})`,
        resolvedModel: p.triage_models?.[0] || "",
        isProvider: true,
      });
    }
    for (const e of builtinEngines) {
      opts.push({
        id: e.id,
        label: `${e.name} (${e.cli || e.id})`,
        resolvedModel: e.batonReviewModels[0] || e.fallbackModels[0] || e.model || "",
        isProvider: false,
      });
    }
    for (const e of localCliEngines) {
      opts.push({
        id: e.id,
        label: `${e.name} (CLI)`,
        resolvedModel: e.model || "",
        isProvider: false,
      });
    }
    return opts;
  }, [providers, builtinEngines, localCliEngines]);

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

  const nextUniqueEngineId = (base: string, existingCount: number): string => {
    if (!engines.some((e) => e.id === base)) return base;
    let idx = existingCount + 1;
    while (engines.some((e) => e.id === `${base}-${idx}`)) {
      idx += 1;
    }
    return `${base}-${idx}`;
  };

  const handleOpenAddLocalCliForm = () => {
    setLocalCliFormError(null);
    const base = makeInitialLocalCliForm(configData?.localCliPresets, "gemini-api");
    base.id = nextUniqueEngineId("gemini-api", localCliEngines.length);
    setLocalCliForm(base);
    setShowLocalCliForm(true);
  };

  const handleSelectLocalCliPreset = (cliPreset: MrLocalCliPreset) => {
    const meta = configData?.localCliPresets?.[cliPreset];
    setLocalCliFormError(null);
    setLocalCliForm((prev) => {
      const baseId = cliPreset === "gemini-api" ? "gemini-api" : "local-cli";
      const nextId =
        prev.editingId !== null ? prev.id : nextUniqueEngineId(baseId, localCliEngines.length);
      return {
        ...prev,
        id: nextId,
        name:
          meta?.label ?? (cliPreset === "gemini-api" ? "Gemini API CLI" : "Custom CLI / Skill"),
        cliPreset,
        command: meta?.command ?? (cliPreset === "gemini-api" ? "gemini-api" : ""),
        argsText: cliPreset === "gemini-api" ? "" : prev.argsText,
        model: meta?.defaultModel ?? (cliPreset === "gemini-api" ? "gemini-4-hydrogen" : ""),
      };
    });
  };

  const handleEditLocalCliEngine = (engine: DraftEngineRow) => {
    setLocalCliFormError(null);
    setLocalCliForm({
      editingId: engine.id,
      id: engine.id,
      name: engine.name,
      cliPreset: engine.cliPreset ?? (engine.command === "gemini-api" ? "gemini-api" : "custom"),
      command: engine.command ?? "",
      argsText: joinCliArgs(engine.args),
      model: engine.model ?? "",
      useProxy: engine.useProxy !== false,
    });
    setShowLocalCliForm(true);
  };

  const handleDeleteLocalCliEngine = (engineId: string) => {
    setEngines((prev) => prev.filter((e) => e.id !== engineId));
    if (synthesizerEngineId === engineId) {
      setSynthesizerEngineId("codex");
    }
  };

  const handleSubmitLocalCliForm = () => {
    const cleanId = localCliForm.id.trim();
    const cleanName = localCliForm.name.trim() || cleanId;
    const isGemini = localCliForm.cliPreset === "gemini-api";
    const cleanCommand = localCliForm.command.trim() || (isGemini ? "gemini-api" : "");
    const cleanModel = localCliForm.model.trim() || (isGemini ? "gemini-4-hydrogen" : "");
    const parsedArgs = isGemini ? [] : splitCliArgs(localCliForm.argsText);

    if (!cleanId || !cleanCommand) {
      setLocalCliFormError(t("mrLocalCliInvalid"));
      return;
    }

    if (localCliForm.editingId === null && engines.some((e) => e.id === cleanId)) {
      setLocalCliFormError(`Duplicate engine ID "${cleanId}"`);
      return;
    }

    const geminiDetected =
      configData?.localCliPresets?.["gemini-api"]?.detectedAvailable ?? false;

    if (localCliForm.editingId !== null) {
      setEngines((prev) =>
        prev.map((e) =>
          e.id === localCliForm.editingId
            ? {
                ...e,
                name: cleanName,
                cliPreset: localCliForm.cliPreset,
                command: cleanCommand,
                args: parsedArgs.length > 0 ? parsedArgs : undefined,
                model: cleanModel || undefined,
                useProxy: localCliForm.useProxy,
                cliAvailable:
                  isGemini && cleanCommand === "gemini-api" ? geminiDetected : e.cliAvailable,
                available: e.enabled,
              }
            : e,
        ),
      );
    } else {
      const nextEngine: DraftEngineRow = {
        id: cleanId,
        name: cleanName,
        kind: "local-cli",
        enabled: true,
        cliPreset: localCliForm.cliPreset,
        command: cleanCommand,
        ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
        ...(cleanModel ? { model: cleanModel } : {}),
        useProxy: localCliForm.useProxy,
        hasApiKey: false,
        maskedApiKey: "",
        batonReviewModels: [],
        fallbackModels: [],
        cliAvailable: isGemini && cleanCommand === "gemini-api" ? geminiDetected : false,
        available: true,
      };
      setEngines((prev) => [...prev, nextEngine]);
    }

    setShowLocalCliForm(false);
    setLocalCliFormError(null);
  };

  const handleAddWorkspaceDir = () => {
    const trimmed = newWorkspaceDir.trim();
    if (!trimmed) return;
    if (!workspaceDirs.includes(trimmed)) {
      setWorkspaceDirs((prev) => [...prev, trimmed]);
    }
    setNewWorkspaceDir("");
    setDirPickNotice(null);
  };

  const handlePickWorkspaceDir = async () => {
    if (pickingDir) return;
    setPickingDir(true);
    setDirPickNotice(null);
    try {
      const res = await pickDirectory(token, { prompt: t("mrPickDirPrompt") });
      if (res.cancelled) return;
      if (res.ok && res.path) {
        const chosen = res.path.trim();
        if (chosen) {
          setWorkspaceDirs((prev) => (prev.includes(chosen) ? prev : [...prev, chosen]));
        }
        return;
      }
      setDirPickNotice(
        res.supported === false ? t("mrPickDirUnsupported") : res.error || t("mrPickDirFailed"),
      );
    } catch (err) {
      setDirPickNotice(err instanceof Error ? err.message : t("mrPickDirFailed"));
    } finally {
      setPickingDir(false);
    }
  };

  const handleStartEditCustomPrompt = () => {
    setCustomPromptDraft(customPrompt);
    setCustomPromptEditing(true);
    setCustomPromptNotice(null);
  };

  const handleResetDefaultCustomPrompt = () => {
    setCustomPromptDraft(DEFAULT_MR_CUSTOM_PROMPT);
  };

  const handleCancelEditCustomPrompt = () => {
    setCustomPromptDraft(customPrompt);
    setCustomPromptEditing(false);
    setCustomPromptNotice(null);
  };

  const handleSaveCustomPrompt = async () => {
    if (customPromptSaving || !configData) return;
    setCustomPromptSaving(true);
    setCustomPromptNotice(null);
    try {
      const updated = await saveMrConfig(token, {
        mr: { custom_prompt: customPromptDraft },
      });
      const persistedPrompt =
        updated.config.custom_prompt === undefined
          ? customPromptDraft
          : updated.config.custom_prompt;
      setCustomPrompt(persistedPrompt);
      setCustomPromptDraft(persistedPrompt);
      setCustomPromptEditing(false);
      skipNextConfigHydrateRef.current = true;
      onConfigUpdated(updated);
      onConfigSaved?.();
      setCustomPromptNotice({ type: "success", text: t("mrPromptSaved") });
    } catch (err) {
      setCustomPromptNotice({
        type: "error",
        text: t("mrPromptSaveFailed", {
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setCustomPromptSaving(false);
    }
  };

  const handleSaveSettings = async () => {
    setSaving(true);
    setSaveNotice(null);
    const effectiveCustomPrompt = customPromptEditing ? customPromptDraft : customPrompt;
    try {
      const mrPayload = buildMrSettingsPayload({
        enabled,
        autoReview,
        mode,
        synthesizerEnabled,
        synthesizerEngineId,
        diffFontSize,
        shortcuts,
        workspaceDirs,
        engines,
        synthesizableEngines,
        providers,
        funnelL0Enabled,
        funnelL1Enabled,
        funnelL1ProviderId,
        funnelL1Model,
        funnelCustomPrompt,
        funnelCategories,
        customPrompt: effectiveCustomPrompt,
        configData,
      });

      const updated = await saveMrConfig(token, { mr: mrPayload });
      setCustomPrompt(effectiveCustomPrompt);
      setCustomPromptDraft(effectiveCustomPrompt);
      setCustomPromptEditing(false);
      setCustomPromptNotice(null);
      onConfigUpdated(updated);
      onConfigSaved?.();
      setSaveNotice({ type: "success", text: t("mrSettingsSaved") });
    } catch (err) {
      setSaveNotice({
        type: "error",
        text: t("mrSettingsSaveFailed", {
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setSaving(false);
    }
  };

  const isDirty = useMemo(
    () =>
      hydrated &&
      isMrSettingsDirty({
        enabled,
        autoReview,
        mode,
        synthesizerEnabled,
        synthesizerEngineId,
        diffFontSize,
        shortcuts,
        workspaceDirs,
        engines,
        providers,
        funnelL0Enabled,
        funnelL1Enabled,
        funnelL1ProviderId,
        funnelL1Model,
        funnelCustomPrompt,
        funnelCategories,
        customPrompt,
        customPromptDraft,
        customPromptEditing,
        configData,
      }),
    [
      hydrated,
      enabled,
      autoReview,
      mode,
      synthesizerEnabled,
      synthesizerEngineId,
      diffFontSize,
      shortcuts,
      workspaceDirs,
      engines,
      providers,
      funnelL0Enabled,
      funnelL1Enabled,
      funnelL1ProviderId,
      funnelL1Model,
      funnelCustomPrompt,
      funnelCategories,
      customPrompt,
      customPromptDraft,
      customPromptEditing,
      configData,
    ],
  );

  return {
    ...cloudAndAuth,
    isDirty,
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
    workspaceDirs,
    setWorkspaceDirs,
    newWorkspaceDir,
    setNewWorkspaceDir,
    pickingDir,
    dirPickNotice,
    builtinEngines,
    localCliEngines,
    synthesizableEngines,
    funnelL0Enabled,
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
    customPrompt,
    customPromptDraft,
    setCustomPromptDraft,
    customPromptEditing,
    customPromptSaving,
    customPromptNotice,
    setCustomPromptNotice,
    handleStartEditCustomPrompt,
    handleResetDefaultCustomPrompt,
    handleCancelEditCustomPrompt,
    handleSaveCustomPrompt,
    l1TriageOptions,
    selectedL1Option,
    showLocalCliForm,
    setShowLocalCliForm,
    localCliForm,
    setLocalCliForm,
    localCliFormError,
    setLocalCliFormError,
    saving,
    saveNotice,
    setSaveNotice,
    shortcutConflicts,
    allShortcutsDefault,
    toggleEngineEnabled,
    toggleEngineProxy,
    toggleFunnelCategory,
    handleOpenAddLocalCliForm,
    handleSelectLocalCliPreset,
    handleEditLocalCliEngine,
    handleDeleteLocalCliEngine,
    handleSubmitLocalCliForm,
    handleAddWorkspaceDir,
    handlePickWorkspaceDir,
    handleSaveSettings,
  };
}
