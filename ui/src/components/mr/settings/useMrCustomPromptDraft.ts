import { useCallback, useState } from "preact/hooks";
import type { MrConfigResponse, TranslateFn } from "../../../types";
import { DEFAULT_MR_CUSTOM_PROMPT } from "./types";

export type CustomPromptNotice = {
  type: "success" | "error";
  text: string;
} | null;

export interface UseMrCustomPromptDraftOptions {
  configData: MrConfigResponse | null;
  t: TranslateFn;
  mountedRef: { current: boolean };
  pendingCustomPromptOverrideRef: { current: string | null };
  isDirtyRef: { current: boolean };
  runUnifiedSaveRef: {
    current: (options?: { customPromptOverride?: string }) => Promise<boolean>;
  };
}

export function useMrCustomPromptDraft({
  configData,
  t,
  mountedRef,
  pendingCustomPromptOverrideRef,
  isDirtyRef,
  runUnifiedSaveRef,
}: UseMrCustomPromptDraftOptions) {
  const [customPrompt, setCustomPrompt] = useState<string>(DEFAULT_MR_CUSTOM_PROMPT);
  const [customPromptDraft, setCustomPromptDraft] = useState<string>(DEFAULT_MR_CUSTOM_PROMPT);
  const [customPromptEditing, setCustomPromptEditing] = useState<boolean>(false);
  const [customPromptSaving, setCustomPromptSaving] = useState<boolean>(false);
  const [customPromptNotice, setCustomPromptNotice] = useState<CustomPromptNotice>(null);

  const hydrateCustomPrompt = useCallback((rawPrompt: string | undefined) => {
    const hydratedPrompt = rawPrompt === undefined ? DEFAULT_MR_CUSTOM_PROMPT : rawPrompt;
    setCustomPrompt(hydratedPrompt);
    setCustomPromptDraft(hydratedPrompt);
    setCustomPromptEditing(false);
    setCustomPromptNotice(null);
  }, []);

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

  const handleSaveCustomPrompt = async () => {
    if (customPromptSaving || !configData) return;
    const savedPrompt =
      configData.config.custom_prompt === undefined
        ? DEFAULT_MR_CUSTOM_PROMPT
        : configData.config.custom_prompt;
    if (customPromptDraft === savedPrompt && !isDirtyRef.current) {
      setCustomPrompt(savedPrompt);
      setCustomPromptDraft(savedPrompt);
      setCustomPromptEditing(false);
      setCustomPromptNotice({ type: "success", text: t("mrPromptSaved") });
      return;
    }
    setCustomPromptSaving(true);
    setCustomPromptNotice(null);
    try {
      await runUnifiedSaveRef.current({ customPromptOverride: customPromptDraft });
    } finally {
      if (mountedRef.current) {
        setCustomPromptSaving(false);
      }
    }
  };

  return {
    customPrompt,
    setCustomPrompt,
    customPromptDraft,
    setCustomPromptDraft,
    customPromptEditing,
    setCustomPromptEditing,
    customPromptSaving,
    customPromptNotice,
    setCustomPromptNotice,
    hydrateCustomPrompt,
    handleStartEditCustomPrompt,
    handleResetDefaultCustomPrompt,
    handleCancelEditCustomPrompt,
    handleSaveCustomPrompt,
  };
}
