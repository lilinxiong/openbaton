import type {
  ApiProviderStatus,
  LocalCliPresetMeta,
  MrCollaborationMode,
  MrConfig,
  MrConfigResponse,
  MrFunnelConfig,
  MrLocalCliPreset,
  MrPlatform,
  MrReviewEngineConfig,
  MrReviewEngineKind,
  MrShortcutsConfig,
  MrTriageCategory,
} from "../../../types";
import { resolveShortcuts } from "../shortcuts";

export interface DraftEngineRow {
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

export interface LocalCliFormState {
  editingId: string | null;
  id: string;
  name: string;
  cliPreset: MrLocalCliPreset;
  command: string;
  argsText: string;
  model: string;
  useProxy: boolean;
}

export type FunnelNoiseCategory = Exclude<MrTriageCategory, "real_code">;

export const FUNNEL_NOISE_CATEGORIES: readonly FunnelNoiseCategory[] = [
  "doc_only",
  "rename_or_move",
  "generated_or_noise",
];

export const DEFAULT_FUNNEL_CATEGORIES: FunnelNoiseCategory[] = [
  "doc_only",
  "rename_or_move",
  "generated_or_noise",
];

export const LOCAL_CLI_PRESET_ORDER: readonly MrLocalCliPreset[] = ["gemini-api", "custom"];

export const DEFAULT_GEMINI_MODELS = [
  "gemini-4-hydrogen",
  "gemini-4-neon",
  "gemini-4-carbon",
  "gemini-3.5-flash-lite",
] as const;

export const MIN_DIFF_FONT_SIZE = 11;
export const MAX_DIFF_FONT_SIZE = 22;
export const DEFAULT_DIFF_FONT_SIZE = 13;

export function clampDiffFontSize(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_DIFF_FONT_SIZE;
  }
  return Math.min(MAX_DIFF_FONT_SIZE, Math.max(MIN_DIFF_FONT_SIZE, Math.round(value)));
}

export function splitCliArgs(raw: string): string[] {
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

export function joinCliArgs(args?: readonly string[]): string {
  if (!args || args.length === 0) return "";
  return args
    .map((arg) => (/\s/.test(arg) ? `"${arg.replaceAll('"', '\\"')}"` : arg))
    .join(" ");
}

export function makeInitialLocalCliForm(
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

export function deriveLoginInfo(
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

export function buildMrSettingsPayload(params: {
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
  funnelL0Enabled: boolean;
  funnelL1Enabled: boolean;
  funnelL1ProviderId: string;
  funnelL1Model: string;
  funnelCategories: FunnelNoiseCategory[];
  configData: MrConfigResponse | null;
}): MrConfig {
  const providerIdSet = new Set(params.providers.map((p) => p.id));
  const serializedEngines: MrReviewEngineConfig[] = params.engines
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

  const safeSynthesizerId = params.synthesizableEngines.some(
    (e) => e.id === params.synthesizerEngineId,
  )
    ? params.synthesizerEngineId
    : params.synthesizableEngines[0]?.id || "codex";

  const funnelPayload: MrFunnelConfig = {
    l0_enabled: params.funnelL0Enabled,
    l1_enabled: params.funnelL1Enabled,
    ...(params.funnelL1ProviderId ? { l1_provider_id: params.funnelL1ProviderId } : {}),
    ...(params.funnelL1Model.trim() ? { l1_model: params.funnelL1Model.trim() } : {}),
    filter_categories: params.funnelCategories,
  };

  return {
    enabled: params.enabled,
    auto_review: params.autoReview,
    mode: params.mode,
    synthesizer_enabled: params.synthesizerEnabled,
    synthesizer_engine_id: safeSynthesizerId,
    max_concurrency: params.configData?.config.max_concurrency ?? 2,
    timeout_sec: params.configData?.config.timeout_sec ?? 90,
    diff_font_size: clampDiffFontSize(params.diffFontSize),
    ...(params.configData?.config.view_prefs
      ? { view_prefs: params.configData.config.view_prefs }
      : {}),
    shortcuts: resolveShortcuts(params.shortcuts),
    workspace_dirs: params.workspaceDirs,
    engines: serializedEngines,
    funnel: funnelPayload,
  };
}
