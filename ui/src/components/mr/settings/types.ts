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
  ResolvedEngineSummary,
} from "../../../types";
import { resolveShortcuts } from "../shortcuts";

export type MrAutoSaveStatus = "idle" | "pending" | "saving" | "saved" | "error";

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

export const DEFAULT_MR_CUSTOM_PROMPT = `请以资深工程师视角严格审阅本次代码变更，遵循以下原则：

1. 聚焦真实风险，控制审阅噪声
   - 重点排查逻辑缺陷、边界条件、类型安全、并发竞态、状态与生命周期、资源泄漏、异常恢复、性能劣化、安全漏洞及兼容性问题。
   - 仅报告本次变更引入、放大或重新暴露的问题。
   - 忽略纯风格、命名、格式化、个人偏好及无实质收益的重构建议。

2. 严格按实际风险分级，避免虚高
   - P0 (high)：崩溃、数据损坏、严重并发问题、持续资源泄漏、严重安全漏洞、核心流程阻断或重大兼容性破坏。
   - P1 (medium)：特定条件下的功能缺陷、异常恢复不当、状态不同步、明显性能劣化或行为回归。
   - P2 (low)：影响有限但有明确修复价值的真实缺陷。

3. 证据优先，主动反向验证
   - 以 diff 为起点，必要时查阅上下游调用链、接口契约及相关实现，确认触发路径和实际影响。
   - 主动检查是否已有校验、兜底或框架机制避免该问题，排除误报。
   - 不凭空臆测，不将证据不足的猜测降级为 P2。重要但无法确认的风险单独列为待确认事项，注明假设前提。

4. 结论简洁，修复可执行
   - 按风险从高到低输出，每条包含风险等级、文件及行号、触发条件、根因与影响、最小可行的修复建议。
   - 合并同一根因的重复问题，不复述 diff，不凑数量，允许零发现。
   - 使用中文，简洁直击要害。`;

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

function serializeComparableEngines(
  engines: ReadonlyArray<Pick<
    ResolvedEngineSummary,
    "id" | "name" | "kind" | "enabled" | "cli" | "cliPreset" | "command" | "args" | "model" | "useProxy"
  >>,
  providers: readonly ApiProviderStatus[],
): MrReviewEngineConfig[] {
  const providerIdSet = new Set(providers.map((p) => p.id));
  return engines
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
            useProxy: e.useProxy !== false,
          },
    );
}

export function isMrSettingsValid(params: {
  diffFontSize: number;
  engines: DraftEngineRow[];
}): boolean {
  if (
    typeof params.diffFontSize !== "number" ||
    !Number.isFinite(params.diffFontSize) ||
    params.diffFontSize < MIN_DIFF_FONT_SIZE ||
    params.diffFontSize > MAX_DIFF_FONT_SIZE
  ) {
    return false;
  }
  for (const engine of params.engines) {
    if (engine.kind === "local-cli") {
      if (!engine.id.trim() || !(engine.command ?? "").trim()) {
        return false;
      }
    }
  }
  return true;
}

export interface PlannerDraft {
  enabled: boolean;
  providerId: string;
  model: string;
  prompt: string;
}

export function plannerDraft(funnel?: MrFunnelConfig, defaultPrompt = ""): PlannerDraft {
  return {
    enabled: Boolean(funnel?.planner_enabled),
    providerId: funnel?.planner_provider_id ?? "",
    model: funnel?.planner_model ?? "",
    prompt: funnel?.planner_custom_prompt?.trim() ? funnel.planner_custom_prompt : defaultPrompt,
  };
}

export function isMrSettingsDirty(params: {
  enabled: boolean;
  autoReview: boolean;
  mode: MrCollaborationMode;
  synthesizerEnabled: boolean;
  synthesizerEngineId: string;
  diffFontSize: number;
  shortcuts: MrShortcutsConfig;
  workspaceDirs: string[];
  engines: DraftEngineRow[];
  providers: ApiProviderStatus[];
  planner?: PlannerDraft;
  funnelL0Enabled: boolean;
  funnelL1Enabled: boolean;
  funnelL1ProviderId: string;
  funnelL1Model: string;
  funnelCustomPrompt: string;
  funnelCategories: FunnelNoiseCategory[];
  customPrompt: string;
  customPromptDraft: string;
  customPromptEditing: boolean;
  includeCustomPromptDraft?: boolean;
  configData: MrConfigResponse | null;
}): boolean {
  if (!params.configData) return false;
  const cfg = params.configData.config;
  const funnel = cfg.funnel;
  const savedCategories = Array.isArray(funnel?.filter_categories)
    ? funnel.filter_categories
    : DEFAULT_FUNNEL_CATEGORIES;
  const savedCustomPrompt =
    cfg.custom_prompt === undefined ? DEFAULT_MR_CUSTOM_PROMPT : cfg.custom_prompt;

  if (params.enabled !== cfg.enabled) return true;
  if (params.autoReview !== cfg.auto_review) return true;
  if (params.mode !== cfg.mode) return true;
  if (params.synthesizerEnabled !== cfg.synthesizer_enabled) return true;
  if (params.synthesizerEngineId !== (cfg.synthesizer_engine_id || "codex")) return true;
  if (clampDiffFontSize(params.diffFontSize) !== clampDiffFontSize(cfg.diff_font_size)) return true;
  if (
    JSON.stringify(resolveShortcuts(params.shortcuts)) !==
    JSON.stringify(resolveShortcuts(cfg.shortcuts))
  ) {
    return true;
  }
  if (JSON.stringify(params.workspaceDirs) !== JSON.stringify(cfg.workspace_dirs ?? [])) {
    return true;
  }
  const defaultPrompt = params.configData.defaultPlannerPrompt ?? "";
  const savedPlanner = plannerDraft(funnel, defaultPrompt);
  const planner = params.planner;
  if (planner && (planner.enabled !== savedPlanner.enabled ||
      planner.providerId !== savedPlanner.providerId ||
      planner.model.trim() !== savedPlanner.model.trim() ||
      (planner.prompt.trim() || defaultPrompt.trim()) !== savedPlanner.prompt.trim())) return true;
  if (params.funnelL0Enabled !== (funnel?.l0_enabled !== false)) return true;
  if (params.funnelL1Enabled !== Boolean(funnel?.l1_enabled)) return true;
  if (params.funnelL1ProviderId !== (funnel?.l1_provider_id ?? "")) return true;
  if (params.funnelL1Model.trim() !== (funnel?.l1_model ?? "").trim()) return true;
  if (params.funnelCustomPrompt.trim() !== (funnel?.custom_prompt ?? "").trim()) return true;
  if (JSON.stringify(params.funnelCategories) !== JSON.stringify(savedCategories)) return true;
  if (params.customPrompt !== savedCustomPrompt) return true;
  if (
    params.includeCustomPromptDraft &&
    params.customPromptEditing &&
    params.customPromptDraft !== params.customPrompt
  ) {
    return true;
  }

  if (
    JSON.stringify(serializeComparableEngines(params.engines, params.providers)) !==
    JSON.stringify(serializeComparableEngines(params.configData.engines, params.providers))
  ) {
    return true;
  }

  return false;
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
  planner?: PlannerDraft;
  funnelL0Enabled: boolean;
  funnelL1Enabled: boolean;
  funnelL1ProviderId: string;
  funnelL1Model: string;
  funnelCustomPrompt: string;
  funnelCategories: FunnelNoiseCategory[];
  customPrompt: string;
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
    ...(params.planner && {
      planner_enabled: params.planner.enabled,
      ...(params.planner.providerId && { planner_provider_id: params.planner.providerId }),
      ...(params.planner.model.trim() && { planner_model: params.planner.model.trim() }),
      ...(params.planner.prompt.trim() && params.planner.prompt.trim() !== params.configData?.defaultPlannerPrompt?.trim() && {
        planner_custom_prompt: params.planner.prompt.trim(),
      }),
    }),
    l0_enabled: params.funnelL0Enabled,
    l1_enabled: params.funnelL1Enabled,
    ...(params.funnelL1ProviderId ? { l1_provider_id: params.funnelL1ProviderId } : {}),
    ...(params.funnelL1Model.trim() ? { l1_model: params.funnelL1Model.trim() } : {}),
    ...(params.funnelCustomPrompt.trim()
      ? { custom_prompt: params.funnelCustomPrompt.trim() }
      : {}),
    filter_categories: params.funnelCategories,
  };

  return {
    enabled: params.enabled,
    auto_review: params.autoReview,
    mode: params.mode,
    synthesizer_enabled: params.synthesizerEnabled,
    synthesizer_engine_id: safeSynthesizerId,
    timeout_sec: params.configData?.config.timeout_sec ?? 90,
    diff_font_size: clampDiffFontSize(params.diffFontSize),
    ...(params.configData?.config.view_prefs
      ? { view_prefs: params.configData.config.view_prefs }
      : {}),
    shortcuts: resolveShortcuts(params.shortcuts),
    workspace_dirs: params.workspaceDirs,
    engines: serializedEngines,
    funnel: funnelPayload,
    ...(params.configData?.config.custom_prompt !== undefined ||
    params.customPrompt !== DEFAULT_MR_CUSTOM_PROMPT
      ? { custom_prompt: params.customPrompt }
      : {}),
  };
}
