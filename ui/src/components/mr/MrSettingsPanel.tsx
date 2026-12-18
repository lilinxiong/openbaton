/** @jsxImportSource preact */
import { useCallback, useEffect, useMemo, useRef, useState } from "preact/hooks";
import {
  acceptGlobalThirdPartyDisclaimer,
  clearMrAuth,
  clearNativeHostCookies,
  fetchMrConfig,
  fetchPlugins,
  fetchProviders,
  isNativeAuthBridgeAvailable,
  openNativeHostLogin,
  pickDirectory,
  saveMrAuthCookies,
  saveMrAuthToken,
  saveMrConfig,
  updateCodeRabbitPluginConfig,
  updateMrCloudWhitelist,
  updateProviderMrAccess,
} from "../../api";
import { formatFetchedAt } from "../../i18n";
import type {
  ApiProviderStatus,
  CodeRabbitPluginStatus,
  HostAuthSessionSummary,
  LocalCliPresetMeta,
  MrCollaborationMode,
  MrConfig,
  MrConfigResponse,
  MrFunnelConfig,
  MrLocalCliPreset,
  MrPlatform,
  MrReviewEngineConfig,
  MrReviewEngineKind,
  MrShortcutAction,
  MrShortcutsConfig,
  MrTriageCategory,
  ResolvedEngineSummary,
  TranslateFn,
  UpdateCodeRabbitAddHostRequest,
} from "../../types";
import { normalizeProvidersCollection } from "../ProvidersView";
import { HostWhitelistSection } from "./HostWhitelistSection";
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
  onOpenProviders?: () => void;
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
  model?: string;
  useProxy?: boolean;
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

type FunnelNoiseCategory = Exclude<MrTriageCategory, "real_code">;

const FUNNEL_NOISE_CATEGORIES: readonly FunnelNoiseCategory[] = [
  "doc_only",
  "rename_or_move",
  "generated_or_noise",
];

const DEFAULT_FUNNEL_CATEGORIES: FunnelNoiseCategory[] = [
  "doc_only",
  "rename_or_move",
  "generated_or_noise",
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
  onOpenProviders,
}: MrSettingsPanelProps) {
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

  // 3-Layer Funnel Pipeline state
  const [funnelL0Enabled, setFunnelL0Enabled] = useState<boolean>(true);
  const [funnelL1Enabled, setFunnelL1Enabled] = useState<boolean>(false);
  const [funnelL1ProviderId, setFunnelL1ProviderId] = useState<string>("");
  const [funnelL1Model, setFunnelL1Model] = useState<string>("");
  const [funnelCategories, setFunnelCategories] = useState<FunnelNoiseCategory[]>(
    DEFAULT_FUNNEL_CATEGORIES,
  );

  // CodeRabbit Plugin + Global API Providers + Unified Cloud Guardrails state
  const [codeRabbit, setCodeRabbit] = useState<CodeRabbitPluginStatus | null>(null);
  const [crBusy, setCrBusy] = useState<boolean>(false);
  const [providers, setProviders] = useState<ApiProviderStatus[]>([]);
  const [providerBusyIds, setProviderBusyIds] = useState<Record<string, boolean>>({});
  const [globalDisclaimerAcceptedAt, setGlobalDisclaimerAcceptedAt] = useState<string>(
    () => configData?.thirdPartyDisclaimerAcceptedAt ?? "",
  );
  const [globalDisclaimerChecked, setGlobalDisclaimerChecked] = useState<boolean>(false);
  const [globalDisclaimerBusy, setGlobalDisclaimerBusy] = useState<boolean>(false);
  const [cloudAllowedHosts, setCloudAllowedHosts] = useState<string[]>(
    () => [...(configData?.cloudAllowedHosts ?? [])],
  );
  const [cloudWhitelistBusy, setCloudWhitelistBusy] = useState<boolean>(false);
  const [cloudNotice, setCloudNotice] = useState<{ type: "success" | "error"; text: string } | null>(
    null,
  );

  // Add/Edit Local CLI engine form
  const [showLocalCliForm, setShowLocalCliForm] = useState<boolean>(false);
  const [localCliForm, setLocalCliForm] = useState<LocalCliFormState>(() =>
    makeInitialLocalCliForm(configData?.localCliPresets),
  );
  const [localCliFormError, setLocalCliFormError] = useState<string | null>(null);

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

  const refreshCloudAccessState = useCallback(async () => {
    try {
      const [pluginsRes, providersRes] = await Promise.all([
        fetchPlugins(token).catch(() => null),
        fetchProviders(token).catch(() => null),
      ]);
      if (pluginsRes?.plugins?.coderabbit) {
        setCodeRabbit(pluginsRes.plugins.coderabbit);
      }
      if (providersRes) {
        setProviders(normalizeProvidersCollection(providersRes.providers));
      }
      const resolvedDisclaimer =
        pluginsRes?.thirdPartyDisclaimerAcceptedAt ||
        providersRes?.thirdPartyDisclaimerAcceptedAt ||
        pluginsRes?.plugins?.coderabbit?.config?.disclaimer_accepted_at ||
        "";
      if (resolvedDisclaimer) {
        setGlobalDisclaimerAcceptedAt(resolvedDisclaimer);
      }
    } catch {
      // ignore background load errors
    }
  }, [token]);

  useEffect(() => {
    void refreshCloudAccessState();
  }, [refreshCloudAccessState]);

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
    setFunnelCategories(
      funnel?.filter_categories && funnel.filter_categories.length > 0
        ? [...funnel.filter_categories]
        : [...DEFAULT_FUNNEL_CATEGORIES],
    );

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
    setSessions([...(configData.authSessions ?? [])]);
    setCloudAllowedHosts([...(configData.cloudAllowedHosts ?? [])]);
    if (configData.thirdPartyDisclaimerAcceptedAt) {
      setGlobalDisclaimerAcceptedAt(configData.thirdPartyDisclaimerAcceptedAt);
    }
  }, [configData]);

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

  // L1 Triage selector options: configured Global Providers + Local/Builtin engines
  const l1TriageOptions = useMemo(() => {
    const opts: Array<{
      id: string;
      label: string;
      resolvedModel: string;
      isProvider: boolean;
    }> = [];
    for (const p of providers) {
      const resolved = p.triage_models?.[0] || "";
      opts.push({
        id: p.id,
        label: `${p.name} (${p.protocol})`,
        resolvedModel: resolved,
        isProvider: true,
      });
    }
    for (const e of builtinEngines) {
      const resolved = e.batonReviewModels[0] || e.fallbackModels[0] || e.model || "";
      opts.push({
        id: e.id,
        label: `${e.name} (${e.cli || e.id})`,
        resolvedModel: resolved,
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

  /* ---------- Unified Cloud Guardrails & CodeRabbit / Global Provider Toggles ---------- */

  const handleAcceptGlobalDisclaimer = async () => {
    if (globalDisclaimerBusy || !globalDisclaimerChecked) return;
    setGlobalDisclaimerBusy(true);
    setCloudNotice(null);
    try {
      const res = await acceptGlobalThirdPartyDisclaimer(token);
      const ts = res.thirdPartyDisclaimerAcceptedAt;
      setGlobalDisclaimerAcceptedAt(ts);
      setGlobalDisclaimerChecked(false);
      setCodeRabbit((prev) =>
        prev
          ? {
              ...prev,
              config: {
                ...prev.config,
                disclaimer_accepted_at: prev.config.disclaimer_accepted_at || ts,
              },
            }
          : prev,
      );
      setProviders((prev) =>
        prev.map((p) => ({
          ...p,
          disclaimer_accepted_at: p.disclaimer_accepted_at || ts,
        })),
      );
      await syncMrConfigFromServer();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setGlobalDisclaimerBusy(false);
    }
  };

  const handleCloudWhitelistAddHost = async (payload: UpdateCodeRabbitAddHostRequest) => {
    setCloudWhitelistBusy(true);
    setCloudNotice(null);
    try {
      const res = await updateMrCloudWhitelist(token, {
        acceptDisclaimer: true,
        addHost: payload,
      });
      const nextHosts = [...(res.cloudAllowedHosts ?? [])];
      setCloudAllowedHosts(nextHosts);
      if (res.thirdPartyDisclaimerAcceptedAt) {
        setGlobalDisclaimerAcceptedAt(res.thirdPartyDisclaimerAcceptedAt);
      }
      skipNextConfigHydrateRef.current = true;
      onConfigUpdated(res);
      await refreshCloudAccessState();
    } finally {
      setCloudWhitelistBusy(false);
    }
  };

  const handleCloudWhitelistRemoveHost = async (host: string) => {
    if (cloudWhitelistBusy) return;
    setCloudWhitelistBusy(true);
    setCloudNotice(null);
    try {
      const res = await updateMrCloudWhitelist(token, { removeHost: host });
      const nextHosts = [...(res.cloudAllowedHosts ?? [])];
      setCloudAllowedHosts(nextHosts);
      skipNextConfigHydrateRef.current = true;
      onConfigUpdated(res);
      await refreshCloudAccessState();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCloudWhitelistBusy(false);
    }
  };

  const handleCodeRabbitToggle = async (nextEnabled: boolean) => {
    if (crBusy) return;
    setCrBusy(true);
    setCloudNotice(null);
    try {
      const res = await updateCodeRabbitPluginConfig(token, {
        enabled: nextEnabled,
        ...(nextEnabled &&
        !codeRabbit?.config.disclaimer_accepted_at &&
        (hasGlobalDisclaimer || globalDisclaimerChecked)
          ? { acceptDisclaimer: true }
          : {}),
      });
      setCodeRabbit(res.plugin);
      if (res.plugin.config.disclaimer_accepted_at) {
        setGlobalDisclaimerAcceptedAt((prev) => prev || res.plugin.config.disclaimer_accepted_at || "");
      }
      await syncMrConfigFromServer();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setCrBusy(false);
    }
  };

  const updateProviderLocal = (updated: ApiProviderStatus) => {
    setProviders((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
  };

  const handleProviderToggleMr = async (provider: ApiProviderStatus, nextEnabled: boolean) => {
    if (providerBusyIds[provider.id]) return;
    setProviderBusyIds((prev) => ({ ...prev, [provider.id]: true }));
    setCloudNotice(null);
    try {
      const res = await updateProviderMrAccess(token, provider.id, {
        mrEnabled: nextEnabled,
        ...(nextEnabled &&
        !provider.disclaimer_accepted_at &&
        (hasGlobalDisclaimer || globalDisclaimerChecked)
          ? { acceptDisclaimer: true }
          : {}),
      });
      updateProviderLocal(res.provider);
      if (res.provider.disclaimer_accepted_at) {
        setGlobalDisclaimerAcceptedAt((prev) => prev || res.provider.disclaimer_accepted_at || "");
      }
      await syncMrConfigFromServer();
    } catch (err) {
      setCloudNotice({
        type: "error",
        text: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setProviderBusyIds((prev) => ({ ...prev, [provider.id]: false }));
    }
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
      if (res.cancelled) {
        return;
      }
      if (res.ok && res.path) {
        const chosen = res.path.trim();
        if (chosen) {
          setWorkspaceDirs((prev) => (prev.includes(chosen) ? prev : [...prev, chosen]));
        }
        return;
      }
      setDirPickNotice(
        res.supported === false
          ? t("mrPickDirUnsupported")
          : res.error || t("mrPickDirFailed"),
      );
    } catch (err) {
      setDirPickNotice(err instanceof Error ? err.message : t("mrPickDirFailed"));
    } finally {
      setPickingDir(false);
    }
  };

  const handleSaveSettings = async () => {
    setSaving(true);
    setSaveNotice(null);
    try {
      const providerIdSet = new Set(providers.map((p) => p.id));
      const serializedEngines: MrReviewEngineConfig[] = engines
        .filter(
          (e) =>
            e.kind !== "plugin" &&
            !e.id.startsWith("provider:") &&
            !(e.kind === "api-key" && providerIdSet.has(e.id)),
        )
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
            : {
                id: e.id,
                name: e.name,
                kind: "local-cli",
                enabled: e.enabled,
                ...(e.cliPreset ? { cliPreset: e.cliPreset } : {}),
                ...(e.command ? { command: e.command } : {}),
                ...(e.args?.length ? { args: e.args } : {}),
                ...(e.model ? { model: e.model } : {}),
                ...(typeof e.useProxy === "boolean" ? { useProxy: e.useProxy } : {}),
              },
        );

      const safeSynthesizerId = synthesizableEngines.some(
        (e) => e.id === synthesizerEngineId,
      )
        ? synthesizerEngineId
        : synthesizableEngines[0]?.id || "codex";

      const funnelPayload: MrFunnelConfig = {
        l0_enabled: funnelL0Enabled,
        l1_enabled: funnelL1Enabled,
        ...(funnelL1ProviderId ? { l1_provider_id: funnelL1ProviderId } : {}),
        ...(funnelL1Model.trim() ? { l1_model: funnelL1Model.trim() } : {}),
        filter_categories: funnelCategories,
      };

      const mrPayload: MrConfig = {
        enabled,
        auto_review: autoReview,
        mode,
        synthesizer_enabled: synthesizerEnabled,
        synthesizer_engine_id: safeSynthesizerId,
        max_concurrency: configData?.config.max_concurrency ?? 2,
        timeout_sec: configData?.config.timeout_sec ?? 90,
        diff_font_size: clampDiffFontSize(diffFontSize),
        ...(configData?.config.view_prefs ? { view_prefs: configData.config.view_prefs } : {}),
        shortcuts: resolveShortcuts(shortcuts),
        workspace_dirs: workspaceDirs,
        engines: serializedEngines,
        funnel: funnelPayload,
      };

      const updated = await saveMrConfig(token, { mr: mrPayload });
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

  const codeRabbitInstalled = Boolean(codeRabbit?.installed);
  const effectiveDisclaimerAcceptedAt =
    globalDisclaimerAcceptedAt ||
    configData?.thirdPartyDisclaimerAcceptedAt ||
    codeRabbit?.config.disclaimer_accepted_at ||
    providers.find((p) => p.disclaimer_accepted_at)?.disclaimer_accepted_at ||
    "";
  const hasGlobalDisclaimer = Boolean(effectiveDisclaimerAcceptedAt);
  const canToggleCodeRabbit =
    codeRabbitInstalled && (hasGlobalDisclaimer || globalDisclaimerChecked);

  return (
    <div class="mr-settings-scroll">
      <div class="content-container mr-settings-container">
        {/* General Settings */}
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
          </div>
        </div>

        {/* Three-Layer Review Funnel Pipeline */}
        <div class="card" id="mr-funnel-pipeline-card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrFunnelSection")}</h3>
              <div class="card-subtitle">{t("mrFunnelHint")}</div>
            </div>
          </div>

          <div class="pref-rows">
            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrFunnelL0Label")}</div>
                <div class="field-hint">{t("mrFunnelL0Hint")}</div>
              </div>
              <label class="toggle">
                <input
                  id="toggle-funnel-l0"
                  type="checkbox"
                  checked={funnelL0Enabled}
                  onChange={(e) =>
                    setFunnelL0Enabled((e.currentTarget as HTMLInputElement).checked)
                  }
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{funnelL0Enabled ? t("enabled") : t("disabled")}</span>
              </label>
            </div>

            <div class="mr-funnel-l1-subsettings">
              <div class="pref-row">
                <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                  <div class="pref-row-label">{t("mrFunnelL1Label")}</div>
                  <div class="field-hint">{t("mrFunnelL1Hint")}</div>
                </div>
                <label class="toggle">
                  <input
                    id="toggle-funnel-l1"
                    type="checkbox"
                    checked={funnelL1Enabled}
                    onChange={(e) =>
                      setFunnelL1Enabled((e.currentTarget as HTMLInputElement).checked)
                    }
                  />
                  <span class="toggle-track"><span class="toggle-thumb" /></span>
                  <span>{funnelL1Enabled ? t("enabled") : t("disabled")}</span>
                </label>
              </div>

              {funnelL1Enabled && (
                <>
                  <div class="pref-row">
                    <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                      <label class="pref-row-label" htmlFor="select-funnel-l1-provider">
                        {t("mrFunnelL1ProviderLabel")}
                      </label>
                      <div class="field-hint">
                        {selectedL1Option?.resolvedModel
                          ? t("mrFunnelL1ResolvedModel", { model: selectedL1Option.resolvedModel })
                          : selectedL1Option
                            ? t("mrFunnelL1NoTriageModel")
                            : t("mrFunnelL1AutoOption")}
                      </div>
                    </div>
                    <select
                      id="select-funnel-l1-provider"
                      class="select mr-settings-select"
                      value={funnelL1ProviderId}
                      onChange={(e) =>
                        setFunnelL1ProviderId((e.currentTarget as HTMLSelectElement).value)
                      }
                    >
                      <option value="">{t("mrFunnelL1AutoOption")}</option>
                      {l1TriageOptions.map((opt) => (
                        <option key={opt.id} value={opt.id}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div class="pref-row">
                    <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                      <label class="pref-row-label" htmlFor="input-funnel-l1-model">
                        {t("mrFunnelL1ModelOverrideLabel")}
                      </label>
                    </div>
                    <input
                      id="input-funnel-l1-model"
                      type="text"
                      class="input mono mr-settings-select"
                      value={funnelL1Model}
                      placeholder={
                        selectedL1Option?.resolvedModel
                          ? t("mrFunnelL1ModelOverridePlaceholder", {
                              model: selectedL1Option.resolvedModel,
                            })
                          : "mimo-v2-flash / deepseek-chat"
                      }
                      onInput={(e) =>
                        setFunnelL1Model((e.currentTarget as HTMLInputElement).value)
                      }
                    />
                  </div>

                  {selectedL1Option && !selectedL1Option.resolvedModel && !funnelL1Model.trim() && (
                    <div class="notice warning mr-l1-triage-warn">
                      <span>{t("mrFunnelL1NoTriageModel")}</span>
                      {selectedL1Option.isProvider && onOpenProviders && (
                        <button
                          type="button"
                          class="btn btn-sm"
                          onClick={onOpenProviders}
                        >
                          {t("mrGlobalProvidersManageBtn")}
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            <div class="pref-row">
              <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                <div class="pref-row-label">{t("mrFunnelCategoriesLabel")}</div>
              </div>
              <div class="mr-funnel-category-chips">
                {FUNNEL_NOISE_CATEGORIES.map((cat) => {
                  const checked = funnelCategories.includes(cat);
                  return (
                    <label key={cat} class={`mr-chip mr-funnel-cat-check ${checked ? "active" : ""}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleFunnelCategory(cat)}
                      />
                      <span>{t(`mrFunnelCat_${cat}`)}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        {/* L2 Deep CR Engine Pool & Cloud Outbound Whitelist */}
        <div class="card" id="mr-engines-pool-card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("mrEnginesSection")}</h3>
            </div>
          </div>

          <div class="pref-rows" style={{ marginBottom: "14px" }}>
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

          {cloudNotice && (
            <div class={`notice ${cloudNotice.type}`} style={{ marginBottom: "12px" }}>
              <span>{cloudNotice.text}</span>
              <button type="button" class="btn btn-sm" onClick={() => setCloudNotice(null)}>
                {t("dismiss")}
              </button>
            </div>
          )}

          {/* Cloud Services & Unified Outbound Git Host Whitelist */}
          <div class="mr-engine-group-title">{t("mrL2CloudSectionTitle")}</div>
          <div class="field-hint" style={{ marginBottom: "10px" }}>
            {t("mrL2CloudSectionHint")}
          </div>

          {/* Global One-Time Third-Party Cloud Disclaimer */}
          <div
            class={`plugin-disclaimer-card${hasGlobalDisclaimer ? " is-accepted" : ""}`}
            id="mr-global-disclaimer-card"
            style={{ marginBottom: "12px" }}
          >
            {hasGlobalDisclaimer ? (
              <div class="plugin-disclaimer-compact-row">
                <span class="plugin-disclaimer-compact-text" id="mr-global-disclaimer-accepted-badge">
                  {t("mrUnifiedDisclaimerAccepted", {
                    time:
                      formatFetchedAt(effectiveDisclaimerAcceptedAt, "zh-CN") ||
                      effectiveDisclaimerAcceptedAt,
                  })}
                </span>
              </div>
            ) : (
              <>
                <div class="plugin-disclaimer-header">
                  <span class="dot warn" aria-hidden="true" />
                  <h4 class="plugin-section-title">{t("mrUnifiedDisclaimerLabel")}</h4>
                </div>
                <div class="field-hint">{t("mrUnifiedDisclaimerRequired")}</div>
                <div class="plugin-disclaimer-ack-row">
                  <label class="plugin-confirm-checkbox-row" htmlFor="chk-mr-global-disclaimer">
                    <input
                      id="chk-mr-global-disclaimer"
                      type="checkbox"
                      checked={globalDisclaimerChecked}
                      disabled={globalDisclaimerBusy}
                      onChange={(e) =>
                        setGlobalDisclaimerChecked((e.currentTarget as HTMLInputElement).checked)
                      }
                    />
                    <span>{t("mrProviderDisclaimerQuickAccept")}</span>
                  </label>
                  <button
                    type="button"
                    class="btn btn-sm btn-primary"
                    id="btn-mr-accept-global-disclaimer"
                    disabled={!globalDisclaimerChecked || globalDisclaimerBusy}
                    onClick={() => void handleAcceptGlobalDisclaimer()}
                  >
                    {t("mrUnifiedDisclaimerAcceptBtn")}
                  </button>
                </div>
              </>
            )}
          </div>

          {/* ONE Unified Cloud Git Host Whitelist */}
          <HostWhitelistSection
            idPrefix="mr-cloud"
            serviceName={t("mrUnifiedDisclaimerLabel")}
            title={t("mrUnifiedWhitelistTitle")}
            allowedHosts={cloudAllowedHosts}
            disclaimerPoints={[
              t("providerDisclaimerP1"),
              t("providerDisclaimerP2"),
              t("providerDisclaimerP3"),
              t("pluginDisclaimerP4"),
            ]}
            saving={cloudWhitelistBusy}
            t={t}
            onAddHost={handleCloudWhitelistAddHost}
            onRemoveHost={handleCloudWhitelistRemoveHost}
          />

          {/* L2 Cloud Engines: Single-Row Toggle Cards */}
          <div class="mr-engine-group-header" style={{ marginTop: "14px" }}>
            <div class="mr-engine-group-title">{t("mrL2EnginesSectionTitle")}</div>
            <div class="mr-engine-card-actions">
              {onOpenPlugins && (
                <button
                  type="button"
                  class="btn btn-sm"
                  id="btn-mr-open-plugins"
                  onClick={onOpenPlugins}
                >
                  {t("mrCodeRabbitManageBtn")}
                </button>
              )}
              {onOpenProviders && (
                <button
                  type="button"
                  class="btn btn-sm"
                  id="btn-mr-open-providers"
                  onClick={onOpenProviders}
                >
                  {t("mrGlobalProvidersManageBtn")}
                </button>
              )}
            </div>
          </div>

          <div class="mr-engine-cards">
            {/* CodeRabbit Review Single-Row Toggle Card */}
            <div class="mr-engine-card" id="mr-coderabbit-access-card">
              <div class="mr-engine-card-top">
                <div class="mr-engine-card-info">
                  <strong>{t("mrCodeRabbitCardTitle")}</strong>
                  <span class="badge mono">coderabbit</span>
                  <span class={`badge ${codeRabbitInstalled ? "enabled" : "warn"}`}>
                    {codeRabbitInstalled
                      ? t("pluginInstalledBadge")
                      : t("pluginNotInstalledBadge")}
                  </span>
                  {codeRabbitInstalled && (
                    <span
                      class={`badge ${codeRabbit?.auth?.authenticated ? "enabled" : "warn"}`}
                    >
                      {codeRabbit?.auth?.authenticated
                        ? t("pluginAuthAuthenticated")
                        : t("pluginAuthNotLoggedIn")}
                    </span>
                  )}
                </div>
                <label
                  class={`toggle ${!canToggleCodeRabbit ? "is-disabled" : ""}`}
                  title={
                    !codeRabbitInstalled
                      ? t("mrCodeRabbitNeedInstallHint")
                      : !hasGlobalDisclaimer
                        ? t("mrCodeRabbitNeedDisclaimer")
                        : undefined
                  }
                >
                  <input
                    id="toggle-mr-coderabbit-enabled"
                    type="checkbox"
                    checked={Boolean(codeRabbit?.config.enabled)}
                    disabled={!canToggleCodeRabbit || crBusy}
                    onChange={(e) =>
                      void handleCodeRabbitToggle((e.currentTarget as HTMLInputElement).checked)
                    }
                  />
                  <span class="toggle-track"><span class="toggle-thumb" /></span>
                </label>
              </div>
            </div>

            {/* Global API Providers Single-Row Toggle Cards */}
            {providers.length === 0 ? (
              <div class="field-hint" style={{ padding: "6px 0" }}>
                {t("mrGlobalProvidersEmpty")}
              </div>
            ) : (
              providers.map((provider) => {
                const busy = Boolean(providerBusyIds[provider.id]);
                const reviewModel = provider.review_models?.[0] || provider.models?.[0];
                const triageModel = provider.triage_models?.[0];
                const canToggle =
                  provider.hasApiKey && (hasGlobalDisclaimer || globalDisclaimerChecked);

                return (
                  <div
                    key={provider.id}
                    class="mr-engine-card"
                    id={`mr-provider-card-${provider.id}`}
                  >
                    <div class="mr-engine-card-top">
                      <div class="mr-engine-card-info">
                        <strong>{provider.name}</strong>
                        <span class="badge mono">{provider.id}</span>
                        <span class="badge">{provider.protocol}</span>
                        {reviewModel && (
                          <span class="badge mono">
                            {t("mrProviderReviewModelBadge", { model: reviewModel })}
                          </span>
                        )}
                        {triageModel && (
                          <span class="badge mono">
                            {t("mrProviderTriageModelBadge", { model: triageModel })}
                          </span>
                        )}
                        <span class={`badge ${provider.hasApiKey ? "enabled" : "warn"}`}>
                          {provider.hasApiKey
                            ? t("providerApiKeyConfiguredHint", {
                                hint: provider.apiKeyHint || "••••",
                              })
                            : t("providerApiKeyNotSet")}
                        </span>
                      </div>
                      <label
                        class={`toggle ${!canToggle ? "is-disabled" : ""}`}
                        title={
                          !provider.hasApiKey
                            ? t("mrProviderNeedKeyHint")
                            : !hasGlobalDisclaimer
                              ? t("mrProviderNeedDisclaimer")
                              : undefined
                        }
                      >
                        <input
                          id={`toggle-mr-provider-${provider.id}`}
                          type="checkbox"
                          checked={Boolean(provider.mr_enabled)}
                          disabled={!canToggle || busy}
                          onChange={(e) =>
                            void handleProviderToggleMr(
                              provider,
                              (e.currentTarget as HTMLInputElement).checked,
                            )
                          }
                        />
                        <span class="toggle-track"><span class="toggle-thumb" /></span>
                      </label>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Built-in Local Agents */}
          <div class="mr-engine-group-title" style={{ marginTop: "16px" }}>
            {t("mrBuiltinClisTitle")}
          </div>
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

          {/* Local CLI / Skill Engines */}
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

        {/* Local Workspace Directories */}
        <div class="card">
          <div class="card-header">
            <h3 class="card-title">{t("mrExecutionSection")}</h3>
          </div>
          <div class="form-grid">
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
                <button
                  type="button"
                  id="btn-mr-pick-workspace-dir"
                  class="btn"
                  disabled={pickingDir}
                  onClick={() => void handlePickWorkspaceDir()}
                >
                  {pickingDir && <span class="mr-mini-spinner" aria-hidden="true" />}
                  <span>{pickingDir ? t("mrPickingDirBtn") : t("mrPickDirBtn")}</span>
                </button>
              </div>
              {dirPickNotice && (
                <div class="notice warning" style={{ marginTop: "8px" }}>
                  <span>{dirPickNotice}</span>
                </div>
              )}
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
