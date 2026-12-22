import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import { saveMrConfig } from "../../../api";
import type {
  ApiProviderStatus,
  MrCollaborationMode,
  MrConfigResponse,
  MrShortcutsConfig,
  TranslateFn,
} from "../../../types";
import {
  buildMrSettingsPayload,
  isMrSettingsDirty,
  isMrSettingsValid,
  type PlannerDraft,
  type DraftEngineRow,
  type FunnelNoiseCategory,
  type MrAutoSaveStatus,
} from "./types";
import type { CustomPromptNotice } from "./useMrCustomPromptDraft";

const AUTO_SAVE_DISCRETE_DELAY_MS = 150;
const AUTO_SAVE_TEXT_DELAY_MS = 600;

export interface MrSettingsSnapshot {
  token: string;
  hydrated: boolean;
  configData: MrConfigResponse | null;
  enabled: boolean;
  autoReview: boolean;
  mode: MrCollaborationMode;
  synthesizerEnabled: boolean;
  synthesizerEngineId: string;
  diffFontSize: number;
  shortcuts: MrShortcutsConfig;
  workspaceDirs: string[];
  engines: DraftEngineRow[];
  synthesizableEngines: DraftEngineRow[];
  providers: ApiProviderStatus[];
  planner: PlannerDraft;
  funnelL0Enabled: boolean;
  funnelL1Enabled: boolean;
  funnelL1ProviderId: string;
  funnelL1Model: string;
  funnelCustomPrompt: string;
  funnelCategories: FunnelNoiseCategory[];
  customPrompt: string;
  customPromptDraft: string;
  customPromptEditing: boolean;
}

function toDirtyCheckInput(
  snap: MrSettingsSnapshot,
  customPromptOverride?: string,
): Parameters<typeof isMrSettingsDirty>[0] {
  return {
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
    planner: snap.planner,
    funnelL0Enabled: snap.funnelL0Enabled,
    funnelL1Enabled: snap.funnelL1Enabled,
    funnelL1ProviderId: snap.funnelL1ProviderId,
    funnelL1Model: snap.funnelL1Model,
    funnelCustomPrompt: snap.funnelCustomPrompt,
    funnelCategories: snap.funnelCategories,
    customPrompt: customPromptOverride ?? snap.customPrompt,
    customPromptDraft: snap.customPromptDraft,
    customPromptEditing: false,
    configData: snap.configData,
  };
}

function toPayloadInput(
  snap: MrSettingsSnapshot,
  customPromptOverride?: string,
): Parameters<typeof buildMrSettingsPayload>[0] {
  return {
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
    planner: snap.planner,
    funnelL0Enabled: snap.funnelL0Enabled,
    funnelL1Enabled: snap.funnelL1Enabled,
    funnelL1ProviderId: snap.funnelL1ProviderId,
    funnelL1Model: snap.funnelL1Model,
    funnelCustomPrompt: snap.funnelCustomPrompt,
    funnelCategories: snap.funnelCategories,
    customPrompt: customPromptOverride ?? snap.customPrompt,
    configData: snap.configData,
  };
}

export interface UseMrAutoSaveOptions extends MrSettingsSnapshot {
  t: TranslateFn;
  mountedRef: { current: boolean };
  skipNextConfigHydrateRef: { current: boolean };
  pendingCustomPromptOverrideRef: { current: string | null };
  setCustomPrompt: (val: string) => void;
  setCustomPromptDraft: (val: string) => void;
  setCustomPromptEditing: (val: boolean) => void;
  setCustomPromptNotice: (notice: CustomPromptNotice) => void;
  setSynthesizerEngineId: (id: string) => void;
  setEngines: (updater: (prev: DraftEngineRow[]) => DraftEngineRow[]) => void;
  onConfigUpdated: (next: MrConfigResponse) => void;
  onConfigSaved?: () => void;
}

export function useMrAutoSave(options: UseMrAutoSaveOptions) {
  const {
    t,
    mountedRef,
    skipNextConfigHydrateRef,
    pendingCustomPromptOverrideRef,
    setCustomPrompt,
    setCustomPromptDraft,
    setCustomPromptEditing,
    setCustomPromptNotice,
    setSynthesizerEngineId,
    setEngines,
    onConfigUpdated,
    onConfigSaved,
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
    providers,
    planner,
    funnelL0Enabled,
    funnelL1Enabled,
    funnelL1ProviderId,
    funnelL1Model,
    funnelCustomPrompt,
    funnelCategories,
    customPrompt,
    customPromptDraft,
    customPromptEditing,
  } = options;

  const [saving, setSaving] = useState<boolean>(false);
  const [autoSaveStatus, setAutoSaveStatus] = useState<MrAutoSaveStatus>("idle");
  const [saveError, setSaveError] = useState<string | null>(null);

  const justHydratedRef = useRef(false);
  const debounceTimerRef = useRef<number | null>(null);
  const inFlightSaveRef = useRef<Promise<boolean> | null>(null);
  const queuedSaveRef = useRef(false);
  const editVersionRef = useRef(0);
  const lastFlushedVersionRef = useRef(-1);
  const autoSaveStatusRef = useRef<MrAutoSaveStatus>("idle");
  autoSaveStatusRef.current = autoSaveStatus;
  const prevContinuousRef = useRef<{
    planner: PlannerDraft;
    funnelL1Model: string;
    funnelCustomPrompt: string;
    diffFontSize: number;
  } | null>(null);
  const prevEditableSignatureRef = useRef<string | null>(null);

  const snapshotRef = useRef<MrSettingsSnapshot>({
    token: options.token,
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
    synthesizableEngines: options.synthesizableEngines,
    providers,
    planner,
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
    token: options.token,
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
    synthesizableEngines: options.synthesizableEngines,
    providers,
    planner,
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

  const markConfigHydrated = useCallback(
    (continuous: { planner: PlannerDraft; funnelL1Model: string; funnelCustomPrompt: string; diffFontSize: number }) => {
      prevContinuousRef.current = continuous;
      prevEditableSignatureRef.current = null;
      justHydratedRef.current = true;
      setAutoSaveStatus("idle");
      setSaveError(null);
    },
    [],
  );

  const runUnifiedSave = useCallback(
    async (saveOptions?: { customPromptOverride?: string }): Promise<boolean> => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }

      if (saveOptions?.customPromptOverride !== undefined) {
        pendingCustomPromptOverrideRef.current = saveOptions.customPromptOverride;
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

          const dirtyNow = isMrSettingsDirty(toDirtyCheckInput(snap, effectiveCustomPrompt));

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
            const mrPayload = buildMrSettingsPayload(toPayloadInput(snap, effectiveCustomPrompt));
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
              const stillDirtyAfterSave = isMrSettingsDirty(
                toDirtyCheckInput({ ...latest, configData: updated }),
              );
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
    [
      mountedRef,
      onConfigSaved,
      onConfigUpdated,
      pendingCustomPromptOverrideRef,
      setCustomPrompt,
      setCustomPromptDraft,
      setCustomPromptEditing,
      setCustomPromptNotice,
      setEngines,
      setSynthesizerEngineId,
      skipNextConfigHydrateRef,
      t,
    ],
  );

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
        planner,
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
      planner,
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
        planner,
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
      planner,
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
      prevContinuousRef.current = { planner, funnelL1Model, funnelCustomPrompt, diffFontSize };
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
      prevContinuousRef.current = { planner, funnelL1Model, funnelCustomPrompt, diffFontSize };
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
      (prevCont.planner.model !== planner.model ||
        prevCont.planner.prompt !== planner.prompt ||
        prevCont.funnelL1Model !== funnelL1Model ||
        prevCont.funnelCustomPrompt !== funnelCustomPrompt ||
        prevCont.diffFontSize !== diffFontSize);
    prevContinuousRef.current = { planner, funnelL1Model, funnelCustomPrompt, diffFontSize };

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
    planner,
    runUnifiedSave,
  ]);

  useEffect(() => {
    const handleBeforeUnload = () => {
      const snap = snapshotRef.current;
      if (!snap.hydrated || !snap.configData) return;
      if (!isMrSettingsValid({ diffFontSize: snap.diffFontSize, engines: snap.engines })) return;
      const dirtyNow = isMrSettingsDirty(toDirtyCheckInput(snap));
      if (!dirtyNow || lastFlushedVersionRef.current === editVersionRef.current) return;
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      lastFlushedVersionRef.current = editVersionRef.current;
      const mrPayload = buildMrSettingsPayload(toPayloadInput(snap));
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
      const dirtyNow = isMrSettingsDirty(toDirtyCheckInput(snap));
      if ((hadPendingTimer || dirtyNow) && lastFlushedVersionRef.current !== editVersionRef.current) {
        void runUnifiedSave();
      }
    };
  }, [mountedRef, runUnifiedSave]);

  return {
    isDirty,
    saving,
    autoSaveStatus,
    saveError,
    setSaveError,
    markConfigHydrated,
    runUnifiedSave,
    handleRetrySave,
  };
}
