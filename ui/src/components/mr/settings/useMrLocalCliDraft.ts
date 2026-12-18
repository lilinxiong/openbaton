import { useState } from "preact/hooks";
import type { MrConfigResponse, MrLocalCliPreset, TranslateFn } from "../../../types";
import {
  joinCliArgs,
  makeInitialLocalCliForm,
  splitCliArgs,
  type DraftEngineRow,
  type LocalCliFormState,
} from "./types";

export interface UseMrLocalCliDraftOptions {
  configData: MrConfigResponse | null;
  engines: DraftEngineRow[];
  localCliEngines: DraftEngineRow[];
  setEngines: (updater: (prev: DraftEngineRow[]) => DraftEngineRow[]) => void;
  synthesizerEngineId: string;
  setSynthesizerEngineId: (id: string) => void;
  t: TranslateFn;
}

export function useMrLocalCliDraft({
  configData,
  engines,
  localCliEngines,
  setEngines,
  synthesizerEngineId,
  setSynthesizerEngineId,
  t,
}: UseMrLocalCliDraftOptions) {
  const [showLocalCliForm, setShowLocalCliForm] = useState<boolean>(false);
  const [localCliForm, setLocalCliForm] = useState<LocalCliFormState>(() =>
    makeInitialLocalCliForm(configData?.localCliPresets),
  );
  const [localCliFormError, setLocalCliFormError] = useState<string | null>(null);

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

  return {
    showLocalCliForm,
    setShowLocalCliForm,
    localCliForm,
    setLocalCliForm,
    localCliFormError,
    setLocalCliFormError,
    handleOpenAddLocalCliForm,
    handleSelectLocalCliPreset,
    handleEditLocalCliEngine,
    handleDeleteLocalCliEngine,
    handleSubmitLocalCliForm,
  };
}
