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
  isMrSettingsValid,
  joinCliArgs,
  makeInitialLocalCliForm,
  splitCliArgs,
  type DraftEngineRow,
  type FunnelNoiseCategory,
  type LocalCliFormState,
  type MrAutoSaveStatus,
} from "./types";

const AUTO_SAVE_DISCRETE_DELAY_MS = 150;
const AUTO_SAVE_TEXT_DELAY_MS = 600;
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
  const [autoSaveStatus, setAutoSaveStatus] = useState<MrAutoSaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);

  const skipNextConfigHydrateRef = useRef(false);
  const justHydratedRef = useRef(false);
  const mountedRef = useRef(true);
  const debounceTimerRef = useRef<number | null>(null);
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null);
  const queuedSaveRef = useRef(false);
  const pendingCustomPromptOverrideRef = useRef<string | null>(null);
  const editVersionRef = useRef(0);
  const lastFlushedVersionRef = useRef(-1);
  const autoSaveStatusRef = useRef<MrAutoSaveStatus>("idle");
  autoSaveStatusRef.current = autoSaveStatus;
  const prevContinuousRef = useRef<{
    funnelL1Model: string;
    funnelCustomPrompt: string;
    diffFontSize: number;
  } | null>(null);
  const prevEditableSignatureRef = useRef<string | null>(null);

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
    const nextFunnelL1Model = funnel?.l1_model ?? "";
    const nextFunnelCustomPrompt = funnel?.custom_prompt ?? "";
    const nextDiffFontSize = clampDiffFontSize(cfg.diff_font_size);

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
    prevContinuousRef.current = {
      funnelL1Model: nextFunnelL1Model,
      funnelCustomPrompt: nextFunnelCustomPrompt,
      diffFontSize: nextDiffFontSize,
    };
    prevEditableSignatureRef.current = null;
    justHydratedRef.current = true;
    setAutoSaveStatus("idle");
    setSaveError(null);
    setHydrated(true);
  }, [configData, hydrateCloudAndSessionsFromConfig]);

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
      const isSelectedLegacy = p.id === funnelL1ProviderId;
      if (isDisabled && !isSelectedLegacy) {
        continue;
      }
      const hasTriageModel = (p.triage_models?.length ?? 0) > 0;
      if (!hasTriageModel && !isSelectedLegacy) {
        continue;
      }
      opts.push({
        id: p.id,
        label: isDisabled
          ? `${p.name} (${p.protocol}) · ${t("providerDisabledBadge")}`
          : `${p.name} (${p.protocol})`,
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
  }, [providers, funnelL1ProviderId, builtinEngines, localCliEngines, t]);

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
    if (pendingCustomPromptOverrideRef.current !== null && !customPromptSaving) {
      pendingCustomPromptOverrideRef.current = null;
    }
    setCustomPromptDraft(customPrompt);
    setCustomPromptEditing(false);
    setCustomPromptNotice(null);
  };

  const snapshotRef = useRef({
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
    customPrompt,
    customPromptDraft,
    customPromptEditing,
  });
  snapshotRef.current = {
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
    customPrompt,
    customPromptDraft,
    customPromptEditing,
  };

  const runUnifiedSave = useCallback(
    async (options?: { customPromptOverride?: string }): Promise<boolean> => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      if (options?.customPromptOverride !== undefined) {
        pendingCustomPromptOverrideRef.current = options.customPromptOverride;
      }

      if (inFlightSaveRef.current) {
        queuedSaveRef.current = true;
        return inFlightSaveRef.current;
      }

      const execute = async (): Promise<boolean> => {
        let lastSuccess = true;
        while (true) {
          queuedSaveRef.current = false;
          const snap = snapshotRef.current;
          if (!snap.hydrated || !snap.configData) {
            break;
          }
          if (!isMrSettingsValid({ diffFontSize: snap.diffFontSize, engines: snap.engines })) {
            break;
          }

          const hasPromptOverride = pendingCustomPromptOverrideRef.current !== null;
          const effectiveCustomPrompt = hasPromptOverride
            ? pendingCustomPromptOverrideRef.current!
            : snap.customPrompt;

          const dirtyNow = isMrSettingsDirty({
            enabled: snap.enabled,
            autoReview: snap.autoReview,
            mode: snap.mode,
            synthesizerEnabled: snap.synthesizerEnabled,
            synthesizerEngineId: snap.synthesizerEngineId,
            diffFontSize: snap.diffFontSize,
            shortcuts: snap.shortcuts,
            workspaceDirs: snap.workspaceDirs,
            engines: snap.engines,
            providers: snap.providers,
            funnelL0Enabled: snap.funnelL0Enabled,
            funnelL1Enabled: snap.funnelL1Enabled,
            funnelL1ProviderId: snap.funnelL1ProviderId,
            funnelL1Model: snap.funnelL1Model,
            funnelCustomPrompt: snap.funnelCustomPrompt,
            funnelCategories: snap.funnelCategories,
            customPrompt: effectiveCustomPrompt,
            customPromptDraft: snap.customPromptDraft,
            customPromptEditing: false,
            configData: snap.configData,
          });

          if (!dirtyNow && !hasPromptOverride) {
            if (mountedRef.current) {
              setSaving(false);
              if (autoSaveStatusRef.current !== "saved") {
                setAutoSaveStatus("idle");
              }
              setSaveError(null);
            }
            break;
          }

          const sentVersion = editVersionRef.current;
          const sentPromptOverride = pendingCustomPromptOverrideRef.current;
          lastFlushedVersionRef.current = sentVersion;

          if (mountedRef.current) {
            setSaving(true);
            setAutoSaveStatus("saving");
            setSaveError(null);
          }

          try {
            const mrPayload = buildMrSettingsPayload({
              enabled: snap.enabled,
              autoReview: snap.autoReview,
              mode: snap.mode,
              synthesizerEnabled: snap.synthesizerEnabled,
              synthesizerEngineId: snap.synthesizerEngineId,
              diffFontSize: snap.diffFontSize,
              shortcuts: snap.shortcuts,
              workspaceDirs: snap.workspaceDirs,
              engines: snap.engines,
              synthesizableEngines: snap.synthesizableEngines,
              providers: snap.providers,
              funnelL0Enabled: snap.funnelL0Enabled,
              funnelL1Enabled: snap.funnelL1Enabled,
              funnelL1ProviderId: snap.funnelL1ProviderId,
              funnelL1Model: snap.funnelL1Model,
              funnelCustomPrompt: snap.funnelCustomPrompt,
              funnelCategories: snap.funnelCategories,
              customPrompt: effectiveCustomPrompt,
              configData: snap.configData,
            });

            const updated = await saveMrConfig(snap.token, { mr: mrPayload });
            if (
              hasPromptOverride &&
              pendingCustomPromptOverrideRef.current === sentPromptOverride
            ) {
              pendingCustomPromptOverrideRef.current = null;
            }

            const persistedPrompt =
              updated.config.custom_prompt === undefined
                ? effectiveCustomPrompt
                : updated.config.custom_prompt;

            snapshotRef.current = {
              ...snapshotRef.current,
              configData: updated,
              ...(hasPromptOverride
                ? {
                    customPrompt: persistedPrompt,
                    customPromptDraft: persistedPrompt,
                    customPromptEditing: false,
                  }
                : {
                    customPrompt: persistedPrompt,
                  }),
            };

            if (mountedRef.current) {
              if (hasPromptOverride) {
                setCustomPrompt(persistedPrompt);
                setCustomPromptDraft(persistedPrompt);
                setCustomPromptEditing(false);
                setCustomPromptNotice({ type: "success", text: t("mrPromptSaved") });
              } else if (persistedPrompt !== snap.customPrompt) {
                setCustomPrompt(persistedPrompt);
              }
              if (editVersionRef.current === sentVersion) {
                const normalizedSynthId = updated.config.synthesizer_engine_id || "codex";
                if (normalizedSynthId !== snap.synthesizerEngineId) {
                  setSynthesizerEngineId(normalizedSynthId);
                }
                const serverById = new Map(updated.engines.map((e) => [e.id, e]));
                setEngines((prev) => {
                  let changed = false;
                  const next = prev.map((row) => {
                    const srv = serverById.get(row.id);
                    if (!srv) return row;
                    if (
                      row.cliAvailable === srv.cliAvailable &&
                      row.available === srv.available &&
                      row.unavailableReason === srv.unavailableReason
                    ) {
                      return row;
                    }
                    changed = true;
                    return {
                      ...row,
                      cliAvailable: srv.cliAvailable,
                      available: srv.available,
                      unavailableReason: srv.unavailableReason,
                    };
                  });
                  return changed ? next : prev;
                });
              }
            }

            skipNextConfigHydrateRef.current = true;
            onConfigUpdated(updated);
            onConfigSaved?.();
            lastSuccess = true;

            if (queuedSaveRef.current || pendingCustomPromptOverrideRef.current !== null) {
              continue;
            }

            if (mountedRef.current) {
              const latest = snapshotRef.current;
              const stillDirtyAfterSave = isMrSettingsDirty({
                enabled: latest.enabled,
                autoReview: latest.autoReview,
                mode: latest.mode,
                synthesizerEnabled: latest.synthesizerEnabled,
                synthesizerEngineId: latest.synthesizerEngineId,
                diffFontSize: latest.diffFontSize,
                shortcuts: latest.shortcuts,
                workspaceDirs: latest.workspaceDirs,
                engines: latest.engines,
                providers: latest.providers,
                funnelL0Enabled: latest.funnelL0Enabled,
                funnelL1Enabled: latest.funnelL1Enabled,
                funnelL1ProviderId: latest.funnelL1ProviderId,
                funnelL1Model: latest.funnelL1Model,
                funnelCustomPrompt: latest.funnelCustomPrompt,
                funnelCategories: latest.funnelCategories,
                customPrompt: latest.customPrompt,
                customPromptDraft: latest.customPromptDraft,
                customPromptEditing: false,
                configData: updated,
              });
              setSaving(false);
              setAutoSaveStatus(stillDirtyAfterSave ? "pending" : "saved");
              setSaveError(null);
            }
            break;
          } catch (err) {
            const errMsg = err instanceof Error ? err.message : String(err);
            lastSuccess = false;
            if (mountedRef.current) {
              setSaving(false);
              setAutoSaveStatus("error");
              setSaveError(errMsg);
              if (hasPromptOverride) {
                setCustomPromptNotice({
                  type: "error",
                  text: t("mrPromptSaveFailed", { err: errMsg }),
                });
              }
            }
            break;
          }
        }
        return lastSuccess;
      };

      const promise = execute().finally(() => {
        if (inFlightSaveRef.current === promise) {
          inFlightSaveRef.current = null;
        }
      });
      inFlightSaveRef.current = promise;
      return promise;
    },
    [onConfigSaved, onConfigUpdated, t],
  );

  const handleSaveCustomPrompt = async () => {
    if (customPromptSaving || !configData) return;
    const savedPrompt =
      configData.config.custom_prompt === undefined
        ? DEFAULT_MR_CUSTOM_PROMPT
        : configData.config.custom_prompt;
    if (customPromptDraft === savedPrompt && !isDirty) {
      setCustomPrompt(savedPrompt);
      setCustomPromptDraft(savedPrompt);
      setCustomPromptEditing(false);
      setCustomPromptNotice({ type: "success", text: t("mrPromptSaved") });
      return;
    }
    setCustomPromptSaving(true);
    setCustomPromptNotice(null);
    try {
      await runUnifiedSave({ customPromptOverride: customPromptDraft });
    } finally {
      if (mountedRef.current) {
        setCustomPromptSaving(false);
      }
    }
  };

  const handleRetrySave = () => {
    void runUnifiedSave();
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
        includeCustomPromptDraft: false,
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

  const editableSignature = useMemo(
    () =>
      JSON.stringify({
        enabled,
        autoReview,
        mode,
        synthesizerEnabled,
        synthesizerEngineId,
        diffFontSize,
        shortcuts,
        workspaceDirs,
        engines: engines.map((e) => ({
          id: e.id,
          name: e.name,
          kind: e.kind,
          enabled: e.enabled,
          cli: e.cli,
          cliPreset: e.cliPreset,
          command: e.command,
          args: e.args,
          model: e.model,
          useProxy: e.useProxy,
        })),
        funnelL0Enabled,
        funnelL1Enabled,
        funnelL1ProviderId,
        funnelL1Model,
        funnelCustomPrompt,
        funnelCategories,
        customPrompt,
      }),
    [
      enabled,
      autoReview,
      mode,
      synthesizerEnabled,
      synthesizerEngineId,
      diffFontSize,
      shortcuts,
      workspaceDirs,
      engines,
      funnelL0Enabled,
      funnelL1Enabled,
      funnelL1ProviderId,
      funnelL1Model,
      funnelCustomPrompt,
      funnelCategories,
      customPrompt,
    ],
  );

  useEffect(() => {
    if (!hydrated || !configData) return;

    if (justHydratedRef.current) {
      justHydratedRef.current = false;
      prevEditableSignatureRef.current = editableSignature;
      prevContinuousRef.current = { funnelL1Model, funnelCustomPrompt, diffFontSize };
      return;
    }

    const editableChanged =
      prevEditableSignatureRef.current !== null &&
      prevEditableSignatureRef.current !== editableSignature;
    prevEditableSignatureRef.current = editableSignature;

    if (!isDirty) {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      if (
        !inFlightSaveRef.current &&
        (autoSaveStatusRef.current === "pending" || autoSaveStatusRef.current === "error")
      ) {
        setAutoSaveStatus("idle");
        setSaveError(null);
      }
      prevContinuousRef.current = { funnelL1Model, funnelCustomPrompt, diffFontSize };
      return;
    }

    if (!isMrSettingsValid({ diffFontSize, engines })) {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      return;
    }

    if (!editableChanged && debounceTimerRef.current !== null) {
      return;
    }

    if (editableChanged) {
      editVersionRef.current += 1;
    }

    const prevCont = prevContinuousRef.current;
    const isContinuousEdit =
      prevCont !== null &&
      (prevCont.funnelL1Model !== funnelL1Model ||
        prevCont.funnelCustomPrompt !== funnelCustomPrompt ||
        prevCont.diffFontSize !== diffFontSize);
    prevContinuousRef.current = { funnelL1Model, funnelCustomPrompt, diffFontSize };

    const delayMs = isContinuousEdit ? AUTO_SAVE_TEXT_DELAY_MS : AUTO_SAVE_DISCRETE_DELAY_MS;
    if (!inFlightSaveRef.current) {
      setAutoSaveStatus("pending");
      setSaveError(null);
    }

    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      void runUnifiedSave();
    }, delayMs);
  }, [
    hydrated,
    configData,
    isDirty,
    editableSignature,
    diffFontSize,
    engines,
    funnelL1Model,
    funnelCustomPrompt,
    runUnifiedSave,
  ]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      const snap = snapshotRef.current;
      if (!snap.hydrated || !snap.configData) return;
      if (!isMrSettingsValid({ diffFontSize: snap.diffFontSize, engines: snap.engines })) return;
      const dirtyNow = isMrSettingsDirty({
        enabled: snap.enabled,
        autoReview: snap.autoReview,
        mode: snap.mode,
        synthesizerEnabled: snap.synthesizerEnabled,
        synthesizerEngineId: snap.synthesizerEngineId,
        diffFontSize: snap.diffFontSize,
        shortcuts: snap.shortcuts,
        workspaceDirs: snap.workspaceDirs,
        engines: snap.engines,
        providers: snap.providers,
        funnelL0Enabled: snap.funnelL0Enabled,
        funnelL1Enabled: snap.funnelL1Enabled,
        funnelL1ProviderId: snap.funnelL1ProviderId,
        funnelL1Model: snap.funnelL1Model,
        funnelCustomPrompt: snap.funnelCustomPrompt,
        funnelCategories: snap.funnelCategories,
        customPrompt: snap.customPrompt,
        customPromptDraft: snap.customPromptDraft,
        customPromptEditing: false,
        configData: snap.configData,
      });
      if (!dirtyNow || lastFlushedVersionRef.current === editVersionRef.current) return;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      lastFlushedVersionRef.current = editVersionRef.current;
      const mrPayload = buildMrSettingsPayload({
        enabled: snap.enabled,
        autoReview: snap.autoReview,
        mode: snap.mode,
        synthesizerEnabled: snap.synthesizerEnabled,
        synthesizerEngineId: snap.synthesizerEngineId,
        diffFontSize: snap.diffFontSize,
        shortcuts: snap.shortcuts,
        workspaceDirs: snap.workspaceDirs,
        engines: snap.engines,
        synthesizableEngines: snap.synthesizableEngines,
        providers: snap.providers,
        funnelL0Enabled: snap.funnelL0Enabled,
        funnelL1Enabled: snap.funnelL1Enabled,
        funnelL1ProviderId: snap.funnelL1ProviderId,
        funnelL1Model: snap.funnelL1Model,
        funnelCustomPrompt: snap.funnelCustomPrompt,
        funnelCategories: snap.funnelCategories,
        customPrompt: snap.customPrompt,
        configData: snap.configData,
      });
      try {
        void fetch("/api/mr/config", {
          method: "PUT",
          headers: {
            "Content-Type": "application/json",
            ...(snap.token ? { "X-Baton-Token": snap.token } : {}),
          },
          body: JSON.stringify({ mr: mrPayload }),
          keepalive: true,
        });
      } catch {
        // ignore unload flush errors
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const hadPendingTimer = debounceTimerRef.current !== null;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      const snap = snapshotRef.current;
      if (!snap.hydrated || !snap.configData) return;
      if (!isMrSettingsValid({ diffFontSize: snap.diffFontSize, engines: snap.engines })) return;
      const dirtyNow = isMrSettingsDirty({
        enabled: snap.enabled,
        autoReview: snap.autoReview,
        mode: snap.mode,
        synthesizerEnabled: snap.synthesizerEnabled,
        synthesizerEngineId: snap.synthesizerEngineId,
        diffFontSize: snap.diffFontSize,
        shortcuts: snap.shortcuts,
        workspaceDirs: snap.workspaceDirs,
        engines: snap.engines,
        providers: snap.providers,
        funnelL0Enabled: snap.funnelL0Enabled,
        funnelL1Enabled: snap.funnelL1Enabled,
        funnelL1ProviderId: snap.funnelL1ProviderId,
        funnelL1Model: snap.funnelL1Model,
        funnelCustomPrompt: snap.funnelCustomPrompt,
        funnelCategories: snap.funnelCategories,
        customPrompt: snap.customPrompt,
        customPromptDraft: snap.customPromptDraft,
        customPromptEditing: false,
        configData: snap.configData,
      });
      if ((hadPendingTimer || dirtyNow) && lastFlushedVersionRef.current !== editVersionRef.current) {
        void runUnifiedSave();
      }
    };
  }, [runUnifiedSave]);

  return {
    ...cloudAndAuth,
    enabledProviders,
    disabledProviders,
    selectedDisabledL1Provider,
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
    autoSaveStatus,
    saveError,
    setSaveError,
    handleRetrySave,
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
  };
}
