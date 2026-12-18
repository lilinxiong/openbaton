/** @jsxImportSource preact */
import { useEffect, useMemo, useState } from "preact/hooks";
import {
  clearMrAuth,
  clearNativeHostCookies,
  isNativeAuthBridgeAvailable,
  openNativeHostLogin,
  saveMrAuthCookies,
  saveMrAuthToken,
  saveMrConfig,
} from "../../api";
import type {
  ApiEnginePresetMeta,
  HostAuthSessionSummary,
  LocalCliPresetMeta,
  MrApiEnginePreset,
  MrApiEngineProtocol,
  MrCollaborationMode,
  MrConfig,
  MrConfigResponse,
  MrLocalCliPreset,
  MrPlatform,
  MrReviewEngineConfig,
  MrReviewEngineKind,
  MrShortcutAction,
  MrShortcutsConfig,
  ResolvedEngineSummary,
  TranslateFn,
} from "../../types";
import {
  DEFAULT_MR_SHORTCUTS,
  eventToShortcutString,
  formatShortcutLabel,
  MR_SHORTCUT_ACTIONS,
  normalizeShortcutString,
  resolveShortcuts,
} from "./shortcuts";

export interface MrSettingsPanelProps {
  token: string;
  configData: MrConfigResponse | null;
  t: TranslateFn;
  onConfigUpdated: (next: MrConfigResponse) => void;
  onConfigSaved?: () => void;
  onOpenPlugins?: () => void;
}

interface DraftEngineRow {
  id: string;
  name: string;
  kind: MrReviewEngineKind;
  enabled: boolean;
  cli?: string;
  cliPreset?: MrLocalCliPreset;
  command?: string;
  args?: string[];
  protocol?: MrApiEngineProtocol;
  preset?: MrApiEnginePreset;
  baseUrl?: string;
  model?: string;
  useProxy?: boolean;
  // Read-only metadata from ResolvedEngineSummary
  hasApiKey: boolean;
  maskedApiKey: string;
  batonReviewModels: string[];
  fallbackModels: string[];
  cliAvailable: boolean;
  available: boolean;
  unavailableReason?: string;
}

interface LocalCliFormState {
  editingId: string | null;
  id: string;
  name: string;
  cliPreset: MrLocalCliPreset;
  command: string;
  argsText: string;
  model: string;
  useProxy: boolean;
}

interface ApiEngineFormState {
  editingId: string | null;
  id: string;
  name: string;
  preset: MrApiEnginePreset;
  protocol: MrApiEngineProtocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  useProxy: boolean;
}

const PRESET_ORDER: readonly MrApiEnginePreset[] = [
  "deepseek",
  "kimi",
  "gemini",
  "openai",
  "anthropic",
  "custom",
];

const LOCAL_CLI_PRESET_ORDER: readonly MrLocalCliPreset[] = ["gemini-api", "custom"];

const DEFAULT_GEMINI_MODELS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
] as const;

const MIN_DIFF_FONT_SIZE = 11;
const MAX_DIFF_FONT_SIZE = 22;
const DEFAULT_DIFF_FONT_SIZE = 13;

function clampDiffFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_DIFF_FONT_SIZE;
  }
  return Math.min(MAX_DIFF_FONT_SIZE, Math.max(MIN_DIFF_FONT_SIZE, Math.round(value)));
}

function splitCliArgs(raw: string): string[] {
  const out: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < raw.length) {
        current += raw[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        out.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) {
    out.push(current);
  }
  return out;
}

function joinCliArgs(args?: readonly string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg))
    .join(" ");
}

function makeInitialLocalCliForm(
  presets: Record<MrLocalCliPreset, LocalCliPresetMeta> | undefined,
  cliPreset: MrLocalCliPreset = "gemini-api",
): LocalCliFormState {
  const meta = presets?.[cliPreset];
  return {
    editingId: null,
    id: cliPreset === "gemini-api" ? "gemini-api" : "local-cli",
    name: meta?.label ?? (cliPreset === "gemini-api" ? "Gemini API CLI" : "Custom CLI / Skill"),
    cliPreset,
    command: meta?.command ?? (cliPreset === "gemini-api" ? "gemini-api" : ""),
    argsText: "",
    model: meta?.defaultModel ?? (cliPreset === "gemini-api" ? "gemini-4-hydrogen" : ""),
    useProxy: true,
  };
}

function makeInitialForm(
  presets: Record<MrApiEnginePreset, ApiEnginePresetMeta> | undefined,
  preset: MrApiEnginePreset = "deepseek",
): ApiEngineFormState {
  const meta = presets?.[preset];
  return {
    editingId: null,
    id: preset === "custom" ? "" : preset,
    name: meta?.label ?? "DeepSeek",
    preset,
    protocol: meta?.protocol ?? "openai-compatible",
    baseUrl: meta?.baseUrl ?? "https://api.deepseek.com/v1",
    model: meta?.defaultModel ?? "deepseek-chat",
    apiKey: "",
    useProxy: false,
  };
}

function deriveLoginInfo(
  rawUrlOrHost: string,
  platformChoice: MrPlatform,
): { host: string; url: string; platform: MrPlatform } | null {
  const trimmed = rawUrlOrHost.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.host.toLowerCase();
      if (!host) return null;
      const detectedPlatform: MrPlatform =
        host === "github.com" || host.endsWith(".github.com")
          ? "github"
          : trimmed.includes("/pull/")
            ? "github"
            : platformChoice;
      const loginPath = detectedPlatform === "gitlab" ? "/users/sign_in" : "/login";
      const url =
        parsed.pathname && parsed.pathname !== "/" ? trimmed : `${parsed.origin}${loginPath}`;
      return { host, url, platform: detectedPlatform };
    } catch {
      return null;
    }
  }
  try {
    const parsed = new URL(`https://${trimmed}`);
    const cleanHost = parsed.host.toLowerCase();
    if (!cleanHost) return null;
    const detectedPlatform: MrPlatform =
      cleanHost === "github.com" || cleanHost.endsWith(".github.com")
        ? "github"
        : trimmed.includes("/pull/")
          ? "github"
          : platformChoice;
    const loginPath = detectedPlatform === "gitlab" ? "/users/sign_in" : "/login";
    return {
      host: cleanHost,
      url: `https://${cleanHost}${loginPath}`,
      platform: detectedPlatform,
    };
  } catch {
    return null;
  }
}

export function MrSettingsPanel({
  token,
  configData,
  t,
  onConfigUpdated,
  onConfigSaved,
  onOpenPlugins,
}: MrSettingsPanelProps) {
  const [enabled, setEnabled] = useState<boolean>(false);
  const [autoReview, setAutoReview] = useState<boolean>(true);
  const [mode, setMode] = useState<MrCollaborationMode>("cross_review");
  const [synthesizerEnabled, setSynthesizerEnabled] = useState<boolean>(true);
  const [synthesizerEngineId, setSynthesizerEngineId] = useState<string>("codex");
  const [maxConcurrency, setMaxConcurrency] = useState<string>("2");
  const [timeoutSec, setTimeoutSec] = useState<string>("90");
  const [diffFontSize, setDiffFontSize] = useState<number>(DEFAULT_DIFF_FONT_SIZE);
  const [shortcuts, setShortcuts] = useState<MrShortcutsConfig>(() => ({
    ...DEFAULT_MR_SHORTCUTS,
  }));
  const [recordingAction, setRecordingAction] = useState<MrShortcutAction | null>(null);
  const [workspaceDirs, setWorkspaceDirs] = useState<string[]>([]);
  const [newWorkspaceDir, setNewWorkspaceDir] = useState<string>("");
  const [engines, setEngines] = useState<DraftEngineRow[]>([]);

  // In-memory only API key mutations; never stored in localStorage.
  const [pendingApiKeys, setPendingApiKeys] = useState<Record<string, string | null>>({});

  // Add/Edit Local CLI engine form
  const [showLocalCliForm, setShowLocalCliForm] = useState<boolean>(false);
  const [localCliForm, setLocalCliForm] = useState<LocalCliFormState>(() =>
    makeInitialLocalCliForm(configData?.localCliPresets),
  );
  const [localCliFormError, setLocalCliFormError] = useState<string | null>(null);

  // Add/Edit API engine form
  const [showApiForm, setShowApiForm] = useState<boolean>(false);
  const [apiForm, setApiForm] = useState<ApiEngineFormState>(() =>
    makeInitialForm(configData?.presets),
  );
  const [formError, setFormError] = useState<string | null>(null);

  // Auth sessions & login inputs
  const [sessions, setSessions] = useState<HostAuthSessionSummary[]>([]);
  const [authInput, setAuthInput] = useState<string>("");
  const [authPlatform, setAuthPlatform] = useState<MrPlatform>("gitlab");
  const [authTokenValue, setAuthTokenValue] = useState<string>("");
  const [authBusy, setAuthBusy] = useState<boolean>(false);
  const [authNotice, setAuthNotice] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );

  // Save state
  const [saving, setSaving] = useState<boolean>(false);
  const [saveNotice, setSaveNotice] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );

  const hasNativeBridge = useMemo(() => isNativeAuthBridgeAvailable(), []);

  useEffect(() => {
    if (!configData) return;
    const cfg = configData.config;
    setEnabled(cfg.enabled);
    setAutoReview(cfg.auto_review);
    setMode(cfg.mode);
    setSynthesizerEnabled(cfg.synthesizer_enabled);
    setSynthesizerEngineId(cfg.synthesizer_engine_id || "codex");
    setMaxConcurrency(String(cfg.max_concurrency ?? 2));
    setTimeoutSec(String(cfg.timeout_sec ?? 90));
    setDiffFontSize(clampDiffFontSize(cfg.diff_font_size));
    setShortcuts(resolveShortcuts(cfg.shortcuts));
    setRecordingAction(null);
    setWorkspaceDirs([...(cfg.workspace_dirs ?? [])]);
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
        protocol: e.protocol,
        preset: e.preset,
        baseUrl: e.baseUrl,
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
    setSessions([...(configData.authSessions ?? [])]);
    setPendingApiKeys({});
  }, [configData]);

  const builtinEngines = useMemo(
    () => engines.filter((e) => e.kind === "builtin-cli"),
    [engines],
  );

  useEffect(() => {
    if (!recordingAction) return;
    const onRecordKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecordingAction(null);
        return;
      }
      const captured = eventToShortcutString(e);
      if (!captured) return;
      setShortcuts((prev) => ({
        ...prev,
        [recordingAction]: captured,
      }));
      setRecordingAction(null);
    };
    window.addEventListener("keydown", onRecordKeyDown, true);
    return () => window.removeEventListener("keydown", onRecordKeyDown, true);
  }, [recordingAction]);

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
  const localCliEngines = useMemo(
    () => engines.filter((e) => e.kind === "local-cli"),
    [engines],
  );
  const apiEngines = useMemo(() => engines.filter((e) => e.kind === "api-key"), [engines]);
  const pluginEngines = useMemo(() => engines.filter((e) => e.kind === "plugin"), [engines]);
  const synthesizableEngines = useMemo(
    () => engines.filter((e) => e.kind !== "plugin"),
    [engines],
  );

  const toggleEngineEnabled = (engineId: string, nextVal: boolean) => {
    setEngines((prev) =>
      prev.map((e) => (e.id === engineId ? { ...e, enabled: nextVal } : e)),
    );
  };

  const toggleEngineProxy = (engineId: string, nextVal: boolean) => {
    setEngines((prev) =>
      prev.map((e) => (e.id === engineId ? { ...e, useProxy: nextVal } : e)),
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
    setShowApiForm(false);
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
    setShowApiForm(false);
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
    const cleanCommand =
      localCliForm.command.trim() || (isGemini ? "gemini-api" : "");
    const cleanModel =
      localCliForm.model.trim() || (isGemini ? "gemini-4-hydrogen" : "");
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

  const handleOpenAddForm = () => {
    setFormError(null);
    const base = makeInitialForm(configData?.presets, "deepseek");
    // Ensure unique id if deepseek already exists
    if (engines.some((e) => e.id === base.id)) {
      base.id = `${base.preset}-${engines.filter((e) => e.kind === "api-key").length + 1}`;
    }
    setApiForm(base);
    setShowLocalCliForm(false);
    setShowApiForm(true);
  };

  const handleSelectPreset = (preset: MrApiEnginePreset) => {
    const meta = configData?.presets?.[preset];
    setFormError(null);
    setApiForm((prev) => {
      const nextId =
        prev.editingId !== null
          ? prev.id
          : preset === "custom"
            ? prev.id.startsWith("custom")
              ? prev.id
              : `custom-${apiEngines.length + 1}`
            : engines.some((e) => e.id === preset)
              ? `${preset}-${apiEngines.length + 1}`
              : preset;
      return {
        ...prev,
        id: nextId,
        name: meta?.label ?? preset,
        preset,
        protocol: meta?.protocol ?? "openai-compatible",
        baseUrl: meta?.baseUrl ?? "",
        model: meta?.defaultModel ?? "",
      };
    });
  };

  const handleEditApiEngine = (engine: DraftEngineRow) => {
    setFormError(null);
    setApiForm({
      editingId: engine.id,
      id: engine.id,
      name: engine.name,
      preset: engine.preset ?? "custom",
      protocol: engine.protocol ?? "openai-compatible",
      baseUrl: engine.baseUrl ?? "",
      model: engine.model ?? "",
      apiKey: pendingApiKeys[engine.id] ?? "",
      useProxy: Boolean(engine.useProxy),
    });
    setShowApiForm(true);
  };

  const handleDeleteApiEngine = (engineId: string) => {
    setEngines((prev) => prev.filter((e) => e.id !== engineId));
    setPendingApiKeys((prev) => ({ ...prev, [engineId]: null }));
    if (synthesizerEngineId === engineId) {
      setSynthesizerEngineId("codex");
    }
  };

  const handleSubmitApiForm = () => {
    const cleanId = apiForm.id.trim();
    const cleanName = apiForm.name.trim() || cleanId;
    const cleanUrl = apiForm.baseUrl.trim();
    const cleanModel = apiForm.model.trim();
    const cleanKey = apiForm.apiKey.trim();

    if (!cleanId || !cleanUrl || !cleanModel) {
      setFormError(t("mrSettingsInvalidEngine"));
      return;
    }

    if (apiForm.editingId === null && engines.some((e) => e.id === cleanId)) {
      setFormError(`Duplicate engine ID "${cleanId}"`);
      return;
    }

    if (apiForm.editingId !== null) {
      setEngines((prev) =>
        prev.map((e) =>
          e.id === apiForm.editingId
            ? {
                ...e,
                name: cleanName,
                preset: apiForm.preset,
                protocol: apiForm.protocol,
                baseUrl: cleanUrl,
                model: cleanModel,
                useProxy: apiForm.useProxy,
                hasApiKey: Boolean(cleanKey) || e.hasApiKey,
              }
            : e,
        ),
      );
      if (cleanKey) {
        setPendingApiKeys((prev) => ({ ...prev, [apiForm.editingId!]: cleanKey }));
      }
    } else {
      const nextEngine: DraftEngineRow = {
        id: cleanId,
        name: cleanName,
        kind: "api-key",
        enabled: true,
        protocol: apiForm.protocol,
        preset: apiForm.preset,
        baseUrl: cleanUrl,
        model: cleanModel,
        useProxy: apiForm.useProxy,
        hasApiKey: Boolean(cleanKey),
        maskedApiKey: cleanKey ? "••••" : "",
        batonReviewModels: [],
        fallbackModels: [],
        cliAvailable: false,
        available: Boolean(cleanKey),
      };
      setEngines((prev) => [...prev, nextEngine]);
      if (cleanKey) {
        setPendingApiKeys((prev) => ({ ...prev, [cleanId]: cleanKey }));
      }
    }

    setShowApiForm(false);
    setFormError(null);
  };

  const handleAddWorkspaceDir = () => {
    const trimmed = newWorkspaceDir.trim();
    if (!trimmed) return;
    if (!workspaceDirs.includes(trimmed)) {
      setWorkspaceDirs((prev) => [...prev, trimmed]);
    }
    setNewWorkspaceDir("");
  };

  const handleSaveSettings = async () => {
    const parsedConcurrency = Number(maxConcurrency);
    const parsedTimeout = Number(timeoutSec);
    if (
      !Number.isInteger(parsedConcurrency) ||
      parsedConcurrency < 1 ||
      !Number.isInteger(parsedTimeout) ||
      parsedTimeout < 1
    ) {
      setSaveNotice({ type: "error", text: t("mrSettingsInvalidNumber") });
      return;
    }

    setSaving(true);
    setSaveNotice(null);
    try {
      const serializedEngines: MrReviewEngineConfig[] = engines
        .filter((e) => e.kind !== "plugin")
        .map((e) =>
          e.kind === "builtin-cli"
            ? {
                id: e.id,
                name: e.name,
                kind: "builtin-cli",
                enabled: e.enabled,
                ...(e.cli ? { cli: e.cli } : {}),
                ...(e.model ? { model: e.model } : {}),
              }
            : e.kind === "local-cli"
              ? {
                  id: e.id,
                  name: e.name,
                  kind: "local-cli",
                  enabled: e.enabled,
                  ...(e.cliPreset ? { cliPreset: e.cliPreset } : {}),
                  ...(e.command ? { command: e.command } : {}),
                  ...(e.args?.length ? { args: e.args } : {}),
                  ...(e.model ? { model: e.model } : {}),
                  ...(typeof e.useProxy === "boolean" ? { useProxy: e.useProxy } : {}),
                }
              : {
                  id: e.id,
                  name: e.name,
                  kind: "api-key",
                  enabled: e.enabled,
                  ...(e.protocol ? { protocol: e.protocol } : {}),
                  ...(e.preset ? { preset: e.preset } : {}),
                  ...(e.baseUrl ? { baseUrl: e.baseUrl } : {}),
                  ...(e.model ? { model: e.model } : {}),
                  ...(typeof e.useProxy === "boolean" ? { useProxy: e.useProxy } : {}),
                },
        );

      const safeSynthesizerId = synthesizableEngines.some(
        (e) => e.id === synthesizerEngineId,
      )
        ? synthesizerEngineId
        : synthesizableEngines[0]?.id || "codex";

      const mrPayload: MrConfig = {
        enabled,
        auto_review: autoReview,
        mode,
        synthesizer_enabled: synthesizerEnabled,
        synthesizer_engine_id: safeSynthesizerId,
        max_concurrency: parsedConcurrency,
        timeout_sec: parsedTimeout,
        diff_font_size: clampDiffFontSize(diffFontSize),
        ...(configData?.config.view_prefs ? { view_prefs: configData.config.view_prefs } : {}),
        shortcuts: resolveShortcuts(shortcuts),
        workspace_dirs: workspaceDirs,
        engines: serializedEngines,
      };

      const hasKeyMutations = Object.keys(pendingApiKeys).length > 0;
      const updated = await saveMrConfig(token, {
        mr: mrPayload,
        ...(hasKeyMutations ? { engineApiKeys: pendingApiKeys } : {}),
      });
      onConfigUpdated(updated);
      onConfigSaved?.();
      setPendingApiKeys({});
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

  const handleOpenNativeLogin = async () => {
    const info = deriveLoginInfo(authInput, authPlatform);
    if (!info) return;
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      const result = await openNativeHostLogin({
        url: info.url,
        host: info.host,
        platform: info.platform,
      });
      if (result.cancelled) {
        setAuthNotice({
          type: "error",
          text: t("mrAuthCancelledNotice", { host: info.host }),
        });
        return;
      }
      if (result.error) {
        setAuthNotice({
          type: "error",
          text: t("mrAuthFailedNotice", { host: info.host, err: result.error }),
        });
        return;
      }
      const res = await saveMrAuthCookies(token, {
        host: result.host || info.host,
        platform: info.platform,
        cookies: result.cookies ?? [],
      });
      setSessions(res.sessions);
      if (configData) {
        onConfigUpdated({ ...configData, authSessions: res.sessions });
      }
      setAuthInput("");
      setAuthNotice({ type: "success", text: `${info.host} ✓` });
    } catch (err) {
      setAuthNotice({
        type: "error",
        text: t("mrAuthFailedNotice", {
          host: info.host,
          err: err instanceof Error ? err.message : String(err),
        }),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSaveManualToken = async () => {
    const info = deriveLoginInfo(authInput, authPlatform);
    const tok = authTokenValue.trim();
    if (!info || !tok) return;
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      const res = await saveMrAuthToken(token, { host: info.host, token: tok });
      setSessions(res.sessions);
      if (configData) {
        onConfigUpdated({ ...configData, authSessions: res.sessions });
      }
      setAuthTokenValue("");
      setAuthNotice({ type: "success", text: `${info.host} ✓` });
    } catch (err) {
      setAuthNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  const handleClearSession = async (host: string) => {
    setAuthBusy(true);
    setAuthNotice(null);
    try {
      const res = await clearMrAuth(token, host);
      await clearNativeHostCookies(host);
      setSessions(res.sessions);
      if (configData) {
        onConfigUpdated({ ...configData, authSessions: res.sessions });
      }
    } catch (err) {
      setAuthNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setAuthBusy(false);
    }
  };

  return (
    <div class="mr-settings-scroll">
      <div class="content-container mr-settings-container">
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">{t("mrSettingsTitle")}</h2>
              <div class="card-subtitle">{t("mrSettingsSubtitle")}</div>
            </div>
            <button
              type="button"
              class="btn btn-primary"
              disabled={saving || !configData}
              onClick={() => void handleSaveSettings()}
            >
              {saving ? t("mrSavingSettingsBtn") : t("mrSaveSettingsBtn")}
            </button>
          </div>

          {saveNotice && (
            <div class={`notice ${saveNotice.type}`} style={{ marginBottom: "14px" }}>
              <span>{saveNotice.text}</span>
              <button type="button" class="btn btn-sm" onClick={() => setSaveNotice(null)}>
                {t("dismiss")}
              </button>
            </div>
          )}

          <div class="pref-rows">
            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrMasterEnabledLabel")}</div>
                <div class="field-hint">{t("mrMasterEnabledHint")}</div>
              </div>
              <label class="toggle">
                <input
                  type="checkbox"
                  checked={enabled}
                  onChange={(e) => setEnabled((e.currentTarget as HTMLInputElement).checked)}
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{enabled ? t("enabled") : t("disabled")}</span>
              </label>
            </div>

            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrAutoReviewLabel")}</div>
                <div class="field-hint">{t("mrAutoReviewHint")}</div>
              </div>
              <label class="toggle">
                <input
                  type="checkbox"
                  checked={autoReview}
                  onChange={(e) => setAutoReview((e.currentTarget as HTMLInputElement).checked)}
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{autoReview ? t("enabled") : t("disabled")}</span>
              </label>
            </div>

            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrModeLabel")}</div>
                <div class="field-hint">{t("mrModeHint")}</div>
              </div>
              <select
                class="select mr-settings-select"
                value={mode}
                onChange={(e) =>
                  setMode((e.currentTarget as HTMLSelectElement).value as MrCollaborationMode)
                }
              >
                <option value="cross_review">{t("mrModeCrossReview")}</option>
                <option value="load_balance">{t("mrModeLoadBalance")}</option>
              </select>
            </div>
          </div>
        </div>

        {/* Code Display / Diff Font Size */}
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrCodeDisplaySection")}</h3>
              <div class="card-subtitle">{t("mrCodeDisplayHint")}</div>
            </div>
          </div>
          <div class="pref-rows">
            <div class="pref-row">
              <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                <label class="pref-row-label" for="mr-diff-font-size-slider">
                  {t("mrDiffFontSizeLabel")}
                </label>
              </div>
              <div class="mr-font-size-controls">
                <input
                  id="mr-diff-font-size-slider"
                  type="range"
                  min={MIN_DIFF_FONT_SIZE}
                  max={MAX_DIFF_FONT_SIZE}
                  step={1}
                  class="mr-font-size-slider"
                  value={diffFontSize}
                  onInput={(e) =>
                    setDiffFontSize(
                      clampDiffFontSize(Number((e.currentTarget as HTMLInputElement).value)),
                    )
                  }
                />
                <span class="badge mono mr-font-size-badge">{diffFontSize}px</span>
                <button
                  type="button"
                  class="btn btn-sm"
                  disabled={diffFontSize === DEFAULT_DIFF_FONT_SIZE}
                  onClick={() => setDiffFontSize(DEFAULT_DIFF_FONT_SIZE)}
                >
                  {t("mrDiffFontSizeReset")}
                </button>
              </div>
            </div>
          </div>
          <div class="mr-font-preview-wrap">
            <div class="mr-font-preview-label">{t("mrDiffFontSizePreview")}</div>
            <div class="mr-font-preview-box mono" style={{ fontSize: `${diffFontSize}px` }}>
              <div class="mr-font-preview-line">
                <span class="mr-font-preview-ln">14</span>
                <span class="mr-font-preview-code">{"  const timeoutMs = config.timeoutSec * 1000;"}</span>
              </div>
              <div class="mr-font-preview-line is-del">
                <span class="mr-font-preview-ln">15</span>
                <span class="mr-font-preview-code">{"- return fetchWithRetry(url, timeoutMs);"}</span>
              </div>
              <div class="mr-font-preview-line is-add">
                <span class="mr-font-preview-ln">15</span>
                <span class="mr-font-preview-code">{"+ return fetchWithRetry(url, Math.max(timeoutMs, 5000));"}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Keyboard Shortcuts */}
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrShortcutsSection")}</h3>
              <div class="card-subtitle">{t("mrShortcutsHint")}</div>
            </div>
            <button
              type="button"
              class="btn btn-sm"
              disabled={allShortcutsDefault}
              onClick={() => {
                setShortcuts({ ...DEFAULT_MR_SHORTCUTS });
                setRecordingAction(null);
              }}
            >
              {t("mrShortcutsResetAll")}
            </button>
          </div>

          <div class="mr-shortcuts-list">
            {MR_SHORTCUT_ACTIONS.map((action) => {
              const currentBinding = shortcuts[action];
              const isRecording = recordingAction === action;
              const isModified =
                normalizeShortcutString(currentBinding) !==
                normalizeShortcutString(DEFAULT_MR_SHORTCUTS[action]);
              const conflicts = shortcutConflicts.get(action);
              const displayLabel = formatShortcutLabel(currentBinding);

              return (
                <div
                  key={action}
                  class={`mr-shortcut-row ${conflicts ? "has-conflict" : ""}`}
                >
                  <div class="mr-shortcut-info">
                    <span class="mr-shortcut-label">{t(`mrShortcutAction_${action}`)}</span>
                    {conflicts && (
                      <span class="mr-shortcut-conflict">
                        ⚠{" "}
                        {t("mrShortcutsConflict", {
                          actions: conflicts
                            .map((a) => t(`mrShortcutAction_${a}`))
                            .join(", "),
                        })}
                      </span>
                    )}
                  </div>
                  <div class="mr-shortcut-controls">
                    <button
                      type="button"
                      class={`btn btn-sm mr-shortcut-record-btn ${
                        isRecording ? "is-recording" : !displayLabel ? "is-unassigned" : ""
                      }`}
                      onClick={() =>
                        setRecordingAction((curr) => (curr === action ? null : action))
                      }
                      onBlur={() =>
                        setRecordingAction((curr) => (curr === action ? null : curr))
                      }
                    >
                      {isRecording
                        ? t("mrShortcutsRecording")
                        : displayLabel || t("mrShortcutsUnassigned")}
                    </button>
                    {currentBinding !== "" && !isRecording && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() =>
                          setShortcuts((prev) => ({
                            ...prev,
                            [action]: "",
                          }))
                        }
                      >
                        {t("mrShortcutsClearRow")}
                      </button>
                    )}
                    {isModified && (
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => {
                          setShortcuts((prev) => ({
                            ...prev,
                            [action]: DEFAULT_MR_SHORTCUTS[action],
                          }));
                          if (isRecording) setRecordingAction(null);
                        }}
                      >
                        {t("mrShortcutsResetRow")}
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* Final Synthesizer */}
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrSynthesizerSection")}</h3>
              <div class="card-subtitle">{t("mrSynthesizerHint")}</div>
            </div>
          </div>
          <div class="pref-rows">
            <div class="pref-row">
              <span class="pref-row-label">{t("mrSynthesizerEnabledLabel")}</span>
              <label class="toggle">
                <input
                  type="checkbox"
                  checked={synthesizerEnabled}
                  onChange={(e) =>
                    setSynthesizerEnabled((e.currentTarget as HTMLInputElement).checked)
                  }
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{synthesizerEnabled ? t("enabled") : t("disabled")}</span>
              </label>
            </div>
            <div class="pref-row">
              <label class="pref-row-label" for="mr-synthesizer-select">
                {t("mrSynthesizerEngineLabel")}
              </label>
              <select
                id="mr-synthesizer-select"
                class="select mr-settings-select"
                value={synthesizerEngineId}
                disabled={!synthesizerEnabled}
                onChange={(e) =>
                  setSynthesizerEngineId((e.currentTarget as HTMLSelectElement).value)
                }
              >
                {synthesizableEngines.map((eng) => (
                  <option key={eng.id} value={eng.id}>
                    {eng.name} ({eng.id})
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>

        {/* Multi-Engine Pool */}
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrEnginesSection")}</h3>
            </div>
          </div>

          {pluginEngines.length > 0 && (
            <div class="mr-plugin-notice-row" id="mr-plugin-engines-notice">
              <div class="mr-plugin-notice-info">
                <div class="mr-engine-group-title" style={{ marginBottom: 0 }}>
                  {t("mrPluginEnginesTitle")}
                </div>
                <div class="field-hint">{t("mrPluginEnginesHint")}</div>
                <div class="mr-plugin-notice-chips">
                  {pluginEngines.map((eng) => (
                    <span key={eng.id} class="mr-engine-card-info">
                      <strong>{eng.name}</strong>
                      <span class="badge mono">{eng.id}</span>
                      <span class={`badge ${eng.enabled && eng.available ? "enabled" : "warn"}`}>
                        {eng.enabled && eng.available
                          ? t("mrPluginEngineActive")
                          : t("mrPluginEngineInactive")}
                      </span>
                      {eng.unavailableReason && (
                        <span class="field-hint">{eng.unavailableReason}</span>
                      )}
                    </span>
                  ))}
                </div>
              </div>
              {onOpenPlugins && (
                <button
                  type="button"
                  class="btn btn-sm"
                  id="btn-mr-open-plugins"
                  onClick={onOpenPlugins}
                >
                  {t("mrPluginEnginesManageBtn")}
                </button>
              )}
            </div>
          )}

          <div class="mr-engine-group-title">{t("mrBuiltinClisTitle")}</div>
          <div class="mr-engine-cards">
            {builtinEngines.map((eng) => {
              const models =
                eng.batonReviewModels.length > 0 ? eng.batonReviewModels : eng.fallbackModels;
              return (
                <div key={eng.id} class="mr-engine-card">
                  <div class="mr-engine-card-top">
                    <div class="mr-engine-card-info">
                      <strong>{eng.name}</strong>
                      <span class="badge mono">{eng.cli || eng.id}</span>
                      <span class={`badge ${eng.cliAvailable ? "enabled" : "warn"}`}>
                        {eng.cliAvailable ? t("mrCliAvailable") : t("mrCliUnavailable")}
                      </span>
                    </div>
                    <label class="toggle">
                      <input
                        type="checkbox"
                        checked={eng.enabled}
                        onChange={(e) =>
                          toggleEngineEnabled(eng.id, (e.currentTarget as HTMLInputElement).checked)
                        }
                      />
                      <span class="toggle-track"><span class="toggle-thumb" /></span>
                    </label>
                  </div>
                  <div class="mr-engine-card-meta">
                    {models.length > 0 ? (
                      <span class="field-hint">
                        {t("mrBatonReviewModels", { models: models.join(", ") })}
                      </span>
                    ) : (
                      <span class="field-hint">{t("mrBatonNoModels")}</span>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div class="mr-engine-group-header">
            <div class="mr-engine-group-title">{t("mrLocalClisTitle")}</div>
            <button
              type="button"
              class="btn btn-sm btn-primary"
              onClick={handleOpenAddLocalCliForm}
            >
              {t("mrAddLocalCliBtn")}
            </button>
          </div>

          {localCliEngines.length === 0 && !showLocalCliForm && (
            <div class="field-hint" style={{ padding: "6px 0" }}>
              {t("mrNoLocalClis")}
            </div>
          )}

          <div class="mr-engine-cards">
            {localCliEngines.map((eng) => {
              const presetTag =
                eng.cliPreset === "gemini-api"
                  ? "gemini-api"
                  : eng.cliPreset === "custom"
                    ? "custom"
                    : undefined;
              const cmdLine = [eng.command ?? "", ...(eng.args ?? [])].filter(Boolean).join(" ");
              return (
                <div key={eng.id} class="mr-engine-card">
                  <div class="mr-engine-card-top">
                    <div class="mr-engine-card-info">
                      <strong>{eng.name}</strong>
                      <span class="badge mono">{eng.id}</span>
                      {presetTag && <span class="badge">{presetTag}</span>}
                      {eng.model && <span class="badge mono">{eng.model}</span>}
                      <span class={`badge ${eng.cliAvailable ? "enabled" : "warn"}`}>
                        {eng.cliAvailable ? t("mrCliAvailable") : t("mrCliUnavailable")}
                      </span>
                    </div>
                    <div class="mr-engine-card-actions">
                      <label class="toggle" title={t("mrLocalCliUseProxyLabel")}>
                        <input
                          type="checkbox"
                          checked={eng.useProxy !== false}
                          onChange={(e) =>
                            toggleEngineProxy(
                              eng.id,
                              (e.currentTarget as HTMLInputElement).checked,
                            )
                          }
                        />
                        <span class="toggle-track"><span class="toggle-thumb" /></span>
                        <span class="field-hint">Proxy</span>
                      </label>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => handleEditLocalCliEngine(eng)}
                      >
                        {t("mrEditEngineBtn")}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        onClick={() => handleDeleteLocalCliEngine(eng.id)}
                      >
                        {t("mrDeleteEngineBtn")}
                      </button>
                      <label class="toggle">
                        <input
                          type="checkbox"
                          checked={eng.enabled}
                          onChange={(e) =>
                            toggleEngineEnabled(
                              eng.id,
                              (e.currentTarget as HTMLInputElement).checked,
                            )
                          }
                        />
                        <span class="toggle-track"><span class="toggle-thumb" /></span>
                      </label>
                    </div>
                  </div>
                  {cmdLine && (
                    <div class="mr-engine-card-meta mono field-hint">{cmdLine}</div>
                  )}
                </div>
              );
            })}
          </div>

          {showLocalCliForm && (
            <div class="mr-api-form-box">
              <div class="field-label" style={{ marginBottom: "8px" }}>
                {t("mrPresetLabel")}
              </div>
              <div class="mr-preset-pills">
                {LOCAL_CLI_PRESET_ORDER.map((presetKey) => (
                  <button
                    key={presetKey}
                    type="button"
                    class={`mr-chip ${localCliForm.cliPreset === presetKey ? "active" : ""}`}
                    onClick={() => handleSelectLocalCliPreset(presetKey)}
                  >
                    {presetKey === "gemini-api"
                      ? t("mrLocalCliPresetGemini")
                      : t("mrLocalCliPresetCustom")}
                  </button>
                ))}
              </div>

              <div class="field-hint" style={{ marginTop: "8px" }}>
                {localCliForm.cliPreset === "gemini-api"
                  ? t("mrLocalCliPresetHintGemini")
                  : t("mrLocalCliPresetHintCustom")}
              </div>

              {localCliForm.cliPreset === "gemini-api" && (
                <div class="field-hint" style={{ marginTop: "4px" }}>
                  <span
                    class={`badge ${
                      configData?.localCliPresets?.["gemini-api"]?.detectedAvailable
                        ? "enabled"
                        : "warn"
                    }`}
                  >
                    {configData?.localCliPresets?.["gemini-api"]?.detectedAvailable
                      ? t("mrLocalCliDetected")
                      : t("mrLocalCliNotDetected")}
                  </span>
                </div>
              )}

              {localCliFormError && (
                <div class="notice error" style={{ margin: "10px 0" }}>
                  {localCliFormError}
                </div>
              )}

              <div class="form-grid" style={{ marginTop: "12px" }}>
                <div class="field">
                  <label class="field-label">{t("mrEngineIdLabel")}</label>
                  <input
                    type="text"
                    class="input mono"
                    value={localCliForm.id}
                    disabled={localCliForm.editingId !== null}
                    onInput={(e) =>
                      setLocalCliForm((p) => ({
                        ...p,
                        id: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                <div class="field">
                  <label class="field-label">{t("mrEngineNameLabel")}</label>
                  <input
                    type="text"
                    class="input"
                    value={localCliForm.name}
                    onInput={(e) =>
                      setLocalCliForm((p) => ({
                        ...p,
                        name: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                <div class="field full">
                  <label class="field-label">{t("mrLocalCliCommandLabel")}</label>
                  <input
                    type="text"
                    class="input mono"
                    value={localCliForm.command}
                    placeholder={t("mrLocalCliCommandPlaceholder")}
                    onInput={(e) =>
                      setLocalCliForm((p) => ({
                        ...p,
                        command: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                {localCliForm.cliPreset !== "gemini-api" && (
                  <div class="field full">
                    <label class="field-label">{t("mrLocalCliArgsLabel")}</label>
                    <input
                      type="text"
                      class="input mono"
                      value={localCliForm.argsText}
                      placeholder={t("mrLocalCliArgsPlaceholder")}
                      onInput={(e) =>
                        setLocalCliForm((p) => ({
                          ...p,
                          argsText: (e.currentTarget as HTMLInputElement).value,
                        }))
                      }
                    />
                  </div>
                )}
                <div class="field full">
                  <label class="field-label">
                    {localCliForm.cliPreset === "gemini-api"
                      ? t("mrEngineModelLabel")
                      : t("mrLocalCliModelOptionalLabel")}
                  </label>
                  {localCliForm.cliPreset === "gemini-api" && (
                    <div class="mr-preset-pills" style={{ marginBottom: "6px" }}>
                      {(
                        configData?.localCliPresets?.["gemini-api"]?.suggestedModels ??
                        DEFAULT_GEMINI_MODELS
                      ).map((modelOpt) => (
                        <button
                          key={modelOpt}
                          type="button"
                          class={`mr-chip ${localCliForm.model === modelOpt ? "active" : ""}`}
                          onClick={() =>
                            setLocalCliForm((p) => ({ ...p, model: modelOpt }))
                          }
                        >
                          {modelOpt}
                        </button>
                      ))}
                    </div>
                  )}
                  <input
                    type="text"
                    class="input mono"
                    value={localCliForm.model}
                    placeholder={t("mrLocalCliModelPlaceholder")}
                    onInput={(e) =>
                      setLocalCliForm((p) => ({
                        ...p,
                        model: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
              </div>

              <div class="mr-api-form-footer">
                <label class="toggle">
                  <input
                    type="checkbox"
                    checked={localCliForm.useProxy}
                    onChange={(e) =>
                      setLocalCliForm((p) => ({
                        ...p,
                        useProxy: (e.currentTarget as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span class="toggle-track"><span class="toggle-thumb" /></span>
                  <span>{t("mrLocalCliUseProxyLabel")}</span>
                </label>

                <div class="mr-api-form-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      setShowLocalCliForm(false);
                      setLocalCliFormError(null);
                    }}
                  >
                    {t("mrCancelBtn")}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    onClick={handleSubmitLocalCliForm}
                  >
                    {localCliForm.editingId !== null
                      ? t("mrUpdateEngineBtn")
                      : t("mrConfirmAddEngineBtn")}
                  </button>
                </div>
              </div>
            </div>
          )}

          <div class="mr-engine-group-header">
            <div class="mr-engine-group-title">{t("mrApiEnginesTitle")}</div>
            <button type="button" class="btn btn-sm btn-primary" onClick={handleOpenAddForm}>
              {t("mrAddApiEngineBtn")}
            </button>
          </div>

          {apiEngines.length === 0 && !showApiForm && (
            <div class="field-hint" style={{ padding: "6px 0" }}>
              {t("mrNoApiEngines")}
            </div>
          )}

          <div class="mr-engine-cards">
            {apiEngines.map((eng) => {
              const hasPendingKey = typeof pendingApiKeys[eng.id] === "string";
              const keyConfigured = hasPendingKey || eng.hasApiKey;
              return (
                <div key={eng.id} class="mr-engine-card">
                  <div class="mr-engine-card-top">
                    <div class="mr-engine-card-info">
                      <strong>{eng.name}</strong>
                      <span class="badge mono">{eng.id}</span>
                      {eng.protocol && <span class="badge">{eng.protocol}</span>}
                      {eng.model && <span class="badge mono">{eng.model}</span>}
                      <span class={`badge ${keyConfigured ? "enabled" : "warn"}`}>
                        {keyConfigured
                          ? t("mrEngineMaskedKey", {
                              masked: hasPendingKey ? "•••• (pending save)" : eng.maskedApiKey,
                            })
                          : t("mrEngineMissingKey")}
                      </span>
                    </div>
                    <div class="mr-engine-card-actions">
                      <label class="toggle" title={t("mrEngineUseProxyLabel")}>
                        <input
                          type="checkbox"
                          checked={Boolean(eng.useProxy)}
                          onChange={(e) =>
                            toggleEngineProxy(
                              eng.id,
                              (e.currentTarget as HTMLInputElement).checked,
                            )
                          }
                        />
                        <span class="toggle-track"><span class="toggle-thumb" /></span>
                        <span class="field-hint">Proxy</span>
                      </label>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() => handleEditApiEngine(eng)}
                      >
                        {t("mrEditEngineBtn")}
                      </button>
                      <button
                        type="button"
                        class="btn btn-sm btn-danger"
                        onClick={() => handleDeleteApiEngine(eng.id)}
                      >
                        {t("mrDeleteEngineBtn")}
                      </button>
                      <label class="toggle">
                        <input
                          type="checkbox"
                          checked={eng.enabled}
                          onChange={(e) =>
                            toggleEngineEnabled(
                              eng.id,
                              (e.currentTarget as HTMLInputElement).checked,
                            )
                          }
                        />
                        <span class="toggle-track"><span class="toggle-thumb" /></span>
                      </label>
                    </div>
                  </div>
                  {eng.baseUrl && (
                    <div class="mr-engine-card-meta mono field-hint">{eng.baseUrl}</div>
                  )}
                </div>
              );
            })}
          </div>

          {showApiForm && (
            <div class="mr-api-form-box">
              <div class="field-label" style={{ marginBottom: "8px" }}>
                {t("mrPresetLabel")}
              </div>
              <div class="mr-preset-pills">
                {PRESET_ORDER.map((presetKey) => {
                  const meta = configData?.presets?.[presetKey];
                  return (
                    <button
                      key={presetKey}
                      type="button"
                      class={`mr-chip ${apiForm.preset === presetKey ? "active" : ""}`}
                      onClick={() => handleSelectPreset(presetKey)}
                    >
                      {meta?.label ?? presetKey}
                    </button>
                  );
                })}
              </div>

              {formError && (
                <div class="notice error" style={{ margin: "10px 0" }}>
                  {formError}
                </div>
              )}

              <div class="form-grid" style={{ marginTop: "12px" }}>
                <div class="field">
                  <label class="field-label">{t("mrEngineIdLabel")}</label>
                  <input
                    type="text"
                    class="input mono"
                    value={apiForm.id}
                    disabled={apiForm.editingId !== null}
                    onInput={(e) =>
                      setApiForm((p) => ({ ...p, id: (e.currentTarget as HTMLInputElement).value }))
                    }
                  />
                </div>
                <div class="field">
                  <label class="field-label">{t("mrEngineNameLabel")}</label>
                  <input
                    type="text"
                    class="input"
                    value={apiForm.name}
                    onInput={(e) =>
                      setApiForm((p) => ({
                        ...p,
                        name: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                <div class="field">
                  <label class="field-label">{t("mrEngineProtocolLabel")}</label>
                  <select
                    class="select"
                    value={apiForm.protocol}
                    onChange={(e) =>
                      setApiForm((p) => ({
                        ...p,
                        protocol: (e.currentTarget as HTMLSelectElement)
                          .value as MrApiEngineProtocol,
                      }))
                    }
                  >
                    <option value="openai-compatible">openai-compatible</option>
                    <option value="gemini">gemini</option>
                    <option value="anthropic">anthropic</option>
                  </select>
                </div>
                <div class="field">
                  <label class="field-label">{t("mrEngineModelLabel")}</label>
                  <input
                    type="text"
                    class="input mono"
                    value={apiForm.model}
                    onInput={(e) =>
                      setApiForm((p) => ({
                        ...p,
                        model: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                <div class="field full">
                  <label class="field-label">{t("mrEngineBaseUrlLabel")}</label>
                  <input
                    type="url"
                    class="input mono"
                    value={apiForm.baseUrl}
                    onInput={(e) =>
                      setApiForm((p) => ({
                        ...p,
                        baseUrl: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
                <div class="field full">
                  <label class="field-label">{t("mrEngineApiKeyLabel")}</label>
                  <input
                    type="password"
                    autocomplete="off"
                    class="input mono"
                    value={apiForm.apiKey}
                    placeholder={
                      apiForm.editingId !== null
                        ? t("mrEngineApiKeyKeepPlaceholder")
                        : t("mrEngineApiKeyPlaceholder")
                    }
                    onInput={(e) =>
                      setApiForm((p) => ({
                        ...p,
                        apiKey: (e.currentTarget as HTMLInputElement).value,
                      }))
                    }
                  />
                </div>
              </div>

              <div class="mr-api-form-footer">
                <label class="toggle">
                  <input
                    type="checkbox"
                    checked={apiForm.useProxy}
                    onChange={(e) =>
                      setApiForm((p) => ({
                        ...p,
                        useProxy: (e.currentTarget as HTMLInputElement).checked,
                      }))
                    }
                  />
                  <span class="toggle-track"><span class="toggle-thumb" /></span>
                  <span>{t("mrEngineUseProxyLabel")}</span>
                </label>

                <div class="mr-api-form-actions">
                  <button
                    type="button"
                    class="btn btn-sm"
                    onClick={() => {
                      setShowApiForm(false);
                      setFormError(null);
                    }}
                  >
                    {t("mrCancelBtn")}
                  </button>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    onClick={handleSubmitApiForm}
                  >
                    {apiForm.editingId !== null
                      ? t("mrUpdateEngineBtn")
                      : t("mrConfirmAddEngineBtn")}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Concurrency & Workspace Dirs */}
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">{t("mrExecutionSection")}</h3>
          </div>
          <div class="form-grid">
            <div class="field">
              <label class="field-label">{t("mrMaxConcurrencyLabel")}</label>
              <input
                type="number"
                min="1"
                max="16"
                class="input"
                value={maxConcurrency}
                onInput={(e) => setMaxConcurrency((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div class="field">
              <label class="field-label">{t("mrTimeoutSecLabel")}</label>
              <input
                type="number"
                min="5"
                max="600"
                class="input"
                value={timeoutSec}
                onInput={(e) => setTimeoutSec((e.currentTarget as HTMLInputElement).value)}
              />
            </div>
            <div class="field full">
              <label class="field-label">{t("mrWorkspaceDirsLabel")}</label>
              <div class="field-hint">{t("mrWorkspaceDirsHint")}</div>
              <div class="mr-inline-add-row">
                <input
                  type="text"
                  class="input mono"
                  value={newWorkspaceDir}
                  placeholder={t("mrWorkspaceDirPlaceholder")}
                  onInput={(e) => setNewWorkspaceDir((e.currentTarget as HTMLInputElement).value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddWorkspaceDir();
                    }
                  }}
                />
                <button type="button" class="btn" onClick={handleAddWorkspaceDir}>
                  {t("mrAddDirBtn")}
                </button>
              </div>
              {workspaceDirs.length > 0 && (
                <div class="mr-dir-list">
                  {workspaceDirs.map((dir) => (
                    <div key={dir} class="mr-dir-item">
                      <span class="mono">{dir}</span>
                      <button
                        type="button"
                        class="btn btn-sm"
                        onClick={() =>
                          setWorkspaceDirs((prev) => prev.filter((d) => d !== dir))
                        }
                      >
                        {t("mrRemoveDirBtn")}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Browser Login Sessions */}
        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrAuthSessionsSection")}</h3>
              <div class="card-subtitle">{t("mrAuthSessionsHint")}</div>
            </div>
          </div>

          {authNotice && (
            <div class={`notice ${authNotice.type}`} style={{ marginBottom: "12px" }}>
              <span>{authNotice.text}</span>
              <button type="button" class="btn btn-sm" onClick={() => setAuthNotice(null)}>
                {t("dismiss")}
              </button>
            </div>
          )}

          {sessions.length === 0 ? (
            <div class="field-hint" style={{ marginBottom: "12px" }}>
              {t("mrAuthNone")}
            </div>
          ) : (
            <div class="mr-session-list">
              {sessions.map((s) => (
                <div key={s.host} class="mr-session-row">
                  <div class="mr-session-info">
                    <strong class="mono">{s.host}</strong>
                    {s.platform && <span class="badge">{s.platform}</span>}
                    {s.hasCookies && (
                      <span class="badge enabled">
                        {t("mrAuthCookiesBadge", { count: s.cookieCount })}
                      </span>
                    )}
                    {s.hasToken && <span class="badge custom">{t("mrAuthTokenBadge")}</span>}
                  </div>
                  <button
                    type="button"
                    class="btn btn-sm btn-danger"
                    disabled={authBusy}
                    onClick={() => void handleClearSession(s.host)}
                  >
                    {t("mrClearAuthBtn")}
                  </button>
                </div>
              ))}
            </div>
          )}

          <div class="mr-auth-connect-box">
            <div class="mr-inline-add-row">
              <select
                class="select mr-auth-platform-select"
                value={authPlatform}
                onChange={(e) =>
                  setAuthPlatform((e.currentTarget as HTMLSelectElement).value as MrPlatform)
                }
              >
                <option value="gitlab">GitLab</option>
                <option value="github">GitHub</option>
              </select>
              <input
                type="text"
                class="input mono"
                value={authInput}
                placeholder={
                  hasNativeBridge ? t("mrAuthUrlPlaceholder") : t("mrAuthHostPlaceholder")
                }
                onInput={(e) => setAuthInput((e.currentTarget as HTMLInputElement).value)}
              />
              {hasNativeBridge && (
                <button
                  type="button"
                  class="btn btn-primary"
                  disabled={authBusy || !authInput.trim()}
                  onClick={() => void handleOpenNativeLogin()}
                >
                  {t("mrOpenNativeLoginBtn")}
                </button>
              )}
            </div>

            <div class="mr-inline-add-row" style={{ marginTop: "8px" }}>
              <input
                type="password"
                autocomplete="off"
                class="input mono"
                value={authTokenValue}
                placeholder={t("mrAuthTokenInputPlaceholder")}
                onInput={(e) => setAuthTokenValue((e.currentTarget as HTMLInputElement).value)}
              />
              <button
                type="button"
                class="btn btn-primary"
                disabled={authBusy || !authInput.trim() || !authTokenValue.trim()}
                onClick={() => void handleSaveManualToken()}
              >
                {t("mrSaveTokenBtn")}
              </button>
            </div>
          </div>
        </div>

        <div class="mr-settings-bottom-save">
          <button
            type="button"
            class="btn btn-primary"
            disabled={saving || !configData}
            onClick={() => void handleSaveSettings()}
          >
            {saving ? t("mrSavingSettingsBtn") : t("mrSaveSettingsBtn")}
          </button>
        </div>
      </div>
    </div>
  );
}
