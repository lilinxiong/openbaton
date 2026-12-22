import * as v from "valibot";
import { isRecord } from "../../types.js";
import {
  compactObject,
  enumSchema,
  FORBIDDEN_CLI_KEYS,
  nullableField,
  nullableTrimmedStringSchema,
  optionalTrimmedString,
  parseWith,
  positiveIntSchema,
  stringList,
  tableSchema,
  validateEnum,
} from "./shared.js";
import {
  DEFAULT_MR_DIFF_FONT_SIZE,
  DEFAULT_MR_MAX_CONCURRENCY,
  DEFAULT_MR_SHORTCUTS,
  DEFAULT_MR_SYNTHESIZER_ENGINE_ID,
  DEFAULT_MR_TIMEOUT_SEC,
  MAX_MR_DIFF_FONT_SIZE,
  MIN_MR_DIFF_FONT_SIZE,
  MR_API_PRESETS,
  MR_API_PROTOCOLS,
  MR_COLLABORATION_MODES,
  MR_DIFF_MODES,
  MR_ENGINE_KINDS,
  MR_FUNNEL_FILTER_CATEGORIES,
  MR_LOCAL_CLI_PRESETS,
  MR_SHORTCUT_ACTIONS,
  MR_TREE_VIEW_MODES,
  type MrCollaborationMode,
  type MrConfig,
  type MrFunnelConfig,
  type MrReviewEngineConfig,
  type MrReviewEngineKind,
  type MrShortcutAction,
  type MrShortcutsConfig,
  type MrViewPrefs,
} from "./types.js";

const mrShortcutEntries = Object.fromEntries(
  MR_SHORTCUT_ACTIONS.map((action) => [
    action,
    v.optional(
      v.pipe(
        v.nullish(v.string(`mr.shortcuts.${action} must be a string`), DEFAULT_MR_SHORTCUTS[action]),
        v.transform((val) => val.trim()),
      ),
      DEFAULT_MR_SHORTCUTS[action],
    ),
  ]),
) as unknown as { [K in MrShortcutAction]: v.GenericSchema<unknown, string> };

const mrShortcutsSchema = v.pipe(
  tableSchema("Invalid mr.shortcuts: expected table"),
  v.object(mrShortcutEntries),
);

const diffFontSizeSchema = v.pipe(
  v.number("mr.diff_font_size must be a finite number"),
  v.finite("mr.diff_font_size must be a finite number"),
  v.transform((value) =>
    Math.min(MAX_MR_DIFF_FONT_SIZE, Math.max(MIN_MR_DIFF_FONT_SIZE, Math.round(value))),
  ),
);

const SIDEBAR_WIDTH_ERROR = "mr.view_prefs.sidebar_width must be a positive finite number";
const MR_VIEW_PREF_BOOL_FIELDS = [
  "wrap_lines",
  "unread_only",
  "hide_pure_move",
  "sort_by_churn",
  "main_sidebar_collapsed",
  "show_none_findings",
] as const;

const mrViewPrefsBoolEntries = Object.fromEntries(
  MR_VIEW_PREF_BOOL_FIELDS.map((field) => [
    field,
    nullableField(v.boolean(`mr.view_prefs.${field} must be a boolean`)),
  ]),
) as unknown as Record<
  (typeof MR_VIEW_PREF_BOOL_FIELDS)[number],
  v.GenericSchema<unknown, boolean | undefined>
>;

const mrViewPrefsSchema = v.pipe(
  tableSchema("Invalid mr.view_prefs: expected table"),
  v.object({
    diff_mode: nullableField(enumSchema(MR_DIFF_MODES, "mr.view_prefs.diff_mode")),
    view_mode: nullableField(enumSchema(MR_TREE_VIEW_MODES, "mr.view_prefs.view_mode")),
    ...mrViewPrefsBoolEntries,
    sidebar_width: nullableField(
      v.pipe(
        v.number(SIDEBAR_WIDTH_ERROR),
        v.finite(SIDEBAR_WIDTH_ERROR),
        v.check((value) => value > 0, SIDEBAR_WIDTH_ERROR),
        v.transform((value) => Math.min(800, Math.max(120, Math.round(value)))),
      ),
    ),
  }),
  v.transform((out): MrViewPrefs | undefined => compactObject(out)),
);

const mrFunnelSchema = v.pipe(
  tableSchema("Invalid mr.funnel config: expected table"),
  v.object({
    l0_enabled: v.optional(v.boolean("mr.funnel.l0_enabled must be a boolean"), true),
    l1_enabled: v.optional(v.boolean("mr.funnel.l1_enabled must be a boolean"), false),
    l1_provider_id: nullableTrimmedStringSchema("mr.funnel.l1_provider_id must be a string"),
    l1_model: nullableTrimmedStringSchema("mr.funnel.l1_model must be a string"),
    custom_prompt: nullableTrimmedStringSchema("mr.funnel.custom_prompt must be a string"),
    planner_enabled: v.optional(v.boolean("mr.funnel.planner_enabled must be a boolean")),
    planner_provider_id: nullableTrimmedStringSchema("mr.funnel.planner_provider_id must be a string"),
    planner_model: nullableTrimmedStringSchema("mr.funnel.planner_model must be a string"),
    planner_custom_prompt: nullableTrimmedStringSchema("mr.funnel.planner_custom_prompt must be a string"),
    filter_categories: v.optional(
      v.pipe(
        v.nullable(
          v.array(
            enumSchema(MR_FUNNEL_FILTER_CATEGORIES, "mr.funnel.filter_categories"),
            "Invalid mr.funnel.filter_categories: expected array",
          ),
        ),
        v.transform((items) =>
          items === null ? [...MR_FUNNEL_FILTER_CATEGORIES] : [...new Set(items)],
        ),
      ),
      () => [...MR_FUNNEL_FILTER_CATEGORIES],
    ),
  }),
  v.transform((out): MrFunnelConfig => ({
    l0_enabled: out.l0_enabled,
    l1_enabled: out.l1_enabled,
    ...(out.l1_provider_id ? { l1_provider_id: out.l1_provider_id } : {}),
    ...(out.l1_model ? { l1_model: out.l1_model } : {}),
    ...(out.planner_enabled !== undefined ? { planner_enabled: out.planner_enabled } : {}),
    ...(out.planner_provider_id ? { planner_provider_id: out.planner_provider_id } : {}),
    ...(out.planner_model ? { planner_model: out.planner_model } : {}),
    ...(out.planner_custom_prompt ? { planner_custom_prompt: out.planner_custom_prompt } : {}),
    filter_categories: [...out.filter_categories],
    ...(out.custom_prompt ? { custom_prompt: out.custom_prompt } : {}),
  })),
);

const mrConfigBaseSchema = v.pipe(
  tableSchema("Invalid mr config: expected table"),
  v.object({
    enabled: v.optional(v.boolean("mr.enabled must be a boolean"), false),
    auto_review: v.optional(v.boolean("mr.auto_review must be a boolean"), true),
    synthesizer_enabled: v.optional(v.boolean("mr.synthesizer_enabled must be a boolean"), true),
    mode: v.optional(
      v.pipe(
        v.nullable(enumSchema(MR_COLLABORATION_MODES, "mr.mode")),
        v.transform((val): MrCollaborationMode => val ?? "cross_review"),
      ),
      "cross_review",
    ),
    synthesizer_engine_id: v.optional(v.unknown()),
    max_concurrency: v.optional(positiveIntSchema("mr.max_concurrency"), DEFAULT_MR_MAX_CONCURRENCY),
    timeout_sec: v.optional(positiveIntSchema("mr.timeout_sec"), DEFAULT_MR_TIMEOUT_SEC),
    diff_font_size: v.optional(v.unknown()),
    shortcuts: v.optional(v.unknown()),
    view_prefs: v.optional(v.unknown()),
    workspace_dirs: v.optional(v.unknown()),
    engines: v.optional(
      v.array(v.unknown(), "Invalid mr.engines: expected array"),
      () => [],
    ),
    funnel: v.optional(v.unknown()),
    custom_prompt: nullableField(v.string("mr.custom_prompt must be a string")),
  }),
);

/** Build a fresh default three-layer MR funnel configuration. */
export function defaultMrFunnelConfig(): MrFunnelConfig {
  return {
    l0_enabled: true,
    l1_enabled: false,
    filter_categories: [...MR_FUNNEL_FILTER_CATEGORIES],
  };
}

/** Normalize `[mr.shortcuts]` table with defaults for omitted bindings. */
export function normalizeMrShortcuts(raw: unknown): MrShortcutsConfig {
  if (raw === undefined || raw === null) {
    return { ...DEFAULT_MR_SHORTCUTS };
  }
  return parseWith(mrShortcutsSchema, raw);
}

/** Normalize and clamp `mr.diff_font_size` into `[MIN_MR_DIFF_FONT_SIZE, MAX_MR_DIFF_FONT_SIZE]`. */
export function normalizeMrDiffFontSize(value: unknown): number {
  if (value === undefined || value === null) {
    return DEFAULT_MR_DIFF_FONT_SIZE;
  }
  return parseWith(diffFontSizeSchema, value);
}

/** Normalize `[mr.view_prefs]` table, returning undefined when no preferences are set. */
export function normalizeMrViewPrefs(raw: unknown): MrViewPrefs | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  return parseWith(mrViewPrefsSchema, raw);
}

/** Build a fresh default `[mr]` configuration. */
export function defaultMrConfig(): MrConfig {
  return {
    enabled: false,
    auto_review: true,
    mode: "cross_review",
    synthesizer_enabled: true,
    synthesizer_engine_id: DEFAULT_MR_SYNTHESIZER_ENGINE_ID,
    max_concurrency: DEFAULT_MR_MAX_CONCURRENCY,
    timeout_sec: DEFAULT_MR_TIMEOUT_SEC,
    diff_font_size: DEFAULT_MR_DIFF_FONT_SIZE,
    shortcuts: { ...DEFAULT_MR_SHORTCUTS },
    workspace_dirs: [],
    engines: [],
  };
}

function normalizeMrEngine(raw: unknown, index: number): MrReviewEngineConfig {
  if (!isRecord(raw)) {
    throw new Error(`Invalid mr.engines[${index}]: expected table`);
  }
  const id = optionalTrimmedString(raw.id);
  if (!id || FORBIDDEN_CLI_KEYS.has(id)) {
    throw new Error(`Invalid mr.engines[${index}].id: expected non-empty string`);
  }
  const name = optionalTrimmedString(raw.name) ?? id;
  const cli = optionalTrimmedString(raw.cli);
  const rawCliPreset = raw.cliPreset ?? raw.cli_preset;
  const cliPreset =
    rawCliPreset !== undefined && rawCliPreset !== null && rawCliPreset !== ""
      ? validateEnum(rawCliPreset, MR_LOCAL_CLI_PRESETS, `mr.engines[${index}].cliPreset`)
      : undefined;
  const command = optionalTrimmedString(raw.command);

  let args: string[] | undefined;
  if (raw.args !== undefined && raw.args !== null) {
    const argsMsg = `Invalid mr.engines[${index}].args: expected array of strings`;
    const cleaned = parseWith(
      v.pipe(
        v.array(v.string(argsMsg), argsMsg),
        v.transform((items) => items.map((item) => item.trim()).filter(Boolean)),
      ),
      raw.args,
    );
    if (cleaned.length > 0) {
      args = cleaned;
    }
  }

  const kind: MrReviewEngineKind =
    raw.kind === undefined || raw.kind === null
      ? cli
        ? "builtin-cli"
        : cliPreset || command
          ? "local-cli"
          : "api-key"
      : validateEnum(raw.kind, MR_ENGINE_KINDS, `mr.engines[${index}].kind`);
  const enabled = raw.enabled === true;
  const protocol =
    raw.protocol !== undefined && raw.protocol !== null && raw.protocol !== ""
      ? validateEnum(raw.protocol, MR_API_PROTOCOLS, `mr.engines[${index}].protocol`)
      : undefined;
  const preset =
    raw.preset !== undefined && raw.preset !== null && raw.preset !== ""
      ? validateEnum(raw.preset, MR_API_PRESETS, `mr.engines[${index}].preset`)
      : undefined;
  const baseUrl = optionalTrimmedString(raw.baseUrl ?? raw.base_url);
  const model = optionalTrimmedString(raw.model);
  const useProxy = parseWith(
    v.optional(v.boolean(`mr.engines[${index}].useProxy must be a boolean`)),
    raw.useProxy ?? raw.use_proxy,
  );

  return {
    id,
    name,
    kind,
    enabled,
    ...(cli ? { cli } : {}),
    ...(cliPreset ? { cliPreset } : {}),
    ...(command ? { command } : {}),
    ...(args?.length ? { args } : {}),
    ...(protocol ? { protocol } : {}),
    ...(preset ? { preset } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    ...(typeof useProxy === "boolean" ? { useProxy } : {}),
  };
}

/** Normalize and validate `[mr]` configuration and `[[mr.engines]]`. */
export function normalizeMrConfig(raw: unknown): MrConfig {
  const base = parseWith(mrConfigBaseSchema, raw);
  const synthesizer_engine_id =
    optionalTrimmedString(base.synthesizer_engine_id) ??
    DEFAULT_MR_SYNTHESIZER_ENGINE_ID;
  const diff_font_size = normalizeMrDiffFontSize(base.diff_font_size);
  const shortcuts = normalizeMrShortcuts(base.shortcuts);
  const view_prefs = normalizeMrViewPrefs(base.view_prefs);
  const workspace_dirs = stringList(base.workspace_dirs);

  const engines: MrReviewEngineConfig[] = [];
  const seenIds = new Set<string>();
  for (const [index, entry] of base.engines.entries()) {
    const engine = normalizeMrEngine(entry, index);
    if (seenIds.has(engine.id)) {
      throw new Error(`Duplicate mr.engines id "${engine.id}"`);
    }
    seenIds.add(engine.id);
    engines.push(engine);
  }

  const funnel =
    base.funnel !== undefined && base.funnel !== null
      ? normalizeMrFunnelConfig(base.funnel)
      : undefined;

  return {
    enabled: base.enabled,
    auto_review: base.auto_review,
    mode: base.mode,
    synthesizer_enabled: base.synthesizer_enabled,
    synthesizer_engine_id,
    max_concurrency: base.max_concurrency,
    timeout_sec: base.timeout_sec,
    diff_font_size,
    shortcuts,
    ...(view_prefs ? { view_prefs } : {}),
    workspace_dirs,
    engines,
    ...(funnel ? { funnel } : {}),
    ...(base.custom_prompt !== undefined ? { custom_prompt: base.custom_prompt } : {}),
  };
}

/** Normalize and validate `[mr.funnel]` configuration. */
export function normalizeMrFunnelConfig(raw: unknown): MrFunnelConfig {
  return parseWith(mrFunnelSchema, raw);
}
