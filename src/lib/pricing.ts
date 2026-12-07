import type {
  EquivalentSaving,
  ModelPricing,
  ModelTier,
  TokenUsage,
} from "./insights-types.js";

interface PricingEntry {
  tier: ModelTier;
  input_per_1m: number;
  cached_input_per_1m: number;
  output_per_1m: number;
}

/**
 * Public list-price table (USD per 1M tokens) for common Codex/OpenAI,
 * Gemini/Antigravity, and Claude models.
 */
export const PUBLIC_MODEL_PRICING: Readonly<Record<string, PricingEntry>> = {
  // OpenAI / Codex
  "gpt-5.4": { tier: "flagship", input_per_1m: 2.5, cached_input_per_1m: 0.25, output_per_1m: 15.0 },
  "gpt-5.4-mini": { tier: "light", input_per_1m: 0.75, cached_input_per_1m: 0.075, output_per_1m: 4.5 },
  "gpt-5": { tier: "flagship", input_per_1m: 1.25, cached_input_per_1m: 0.125, output_per_1m: 10.0 },
  "gpt-5-mini": { tier: "light", input_per_1m: 0.25, cached_input_per_1m: 0.025, output_per_1m: 2.0 },
  o3: { tier: "flagship", input_per_1m: 2.0, cached_input_per_1m: 0.5, output_per_1m: 8.0 },
  "o4-mini": { tier: "balanced", input_per_1m: 1.1, cached_input_per_1m: 0.275, output_per_1m: 4.4 },
  "gpt-4.1": { tier: "balanced", input_per_1m: 2.0, cached_input_per_1m: 0.5, output_per_1m: 8.0 },
  "gpt-4.1-mini": { tier: "light", input_per_1m: 0.4, cached_input_per_1m: 0.1, output_per_1m: 1.6 },
  "codex-mini": { tier: "light", input_per_1m: 1.5, cached_input_per_1m: 0.375, output_per_1m: 6.0 },

  // Gemini / Antigravity
  "gemini-3-pro": { tier: "flagship", input_per_1m: 2.0, cached_input_per_1m: 0.2, output_per_1m: 12.0 },
  "gemini-3-flash": { tier: "light", input_per_1m: 0.5, cached_input_per_1m: 0.05, output_per_1m: 3.0 },
  "gemini-2.5-pro": { tier: "flagship", input_per_1m: 1.25, cached_input_per_1m: 0.125, output_per_1m: 10.0 },
  "gemini-2.5-flash": { tier: "light", input_per_1m: 0.3, cached_input_per_1m: 0.03, output_per_1m: 2.5 },
  "gemini-2.5-flash-lite": { tier: "light", input_per_1m: 0.1, cached_input_per_1m: 0.01, output_per_1m: 0.4 },
  "gemini-4-neon": { tier: "light", input_per_1m: 0.3, cached_input_per_1m: 0.03, output_per_1m: 2.5 },

  // Claude
  "claude-opus-4": { tier: "flagship", input_per_1m: 15.0, cached_input_per_1m: 1.5, output_per_1m: 75.0 },
  "claude-sonnet-4": { tier: "balanced", input_per_1m: 3.0, cached_input_per_1m: 0.3, output_per_1m: 15.0 },
  "claude-haiku-4": { tier: "light", input_per_1m: 0.8, cached_input_per_1m: 0.08, output_per_1m: 4.0 },
};

const PRICING_KEYS_BY_LENGTH = Object.keys(PUBLIC_MODEL_PRICING).sort(
  (left, right) => right.length - left.length,
);

const EFFORT_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max)$/i;
const DATE_SUFFIX_RE = /-(?:\d{8}|\d{4}-\d{2}-\d{2}|latest|preview|exp)$/i;
const PROVIDER_PREFIX_RE = /^(?:openai|google|anthropic|models)\//i;

/** Extract trailing reasoning effort suffix (e.g. "high", "xhigh") if present in a model id. */
export function extractModelEffort(modelId: string): string | null {
  const match = String(modelId || "").trim().match(EFFORT_SUFFIX_RE);
  return match ? match[1].toLowerCase() : null;
}

/** Normalize a raw model identifier by stripping provider prefixes, effort levels, and date tags. */
export function normalizeModelId(modelId: string): string {
  let normalized = String(modelId || "").trim().toLowerCase();
  if (!normalized) return "";
  normalized = normalized.replace(PROVIDER_PREFIX_RE, "");
  let previous = "";
  while (normalized !== previous) {
    previous = normalized;
    normalized = normalized.replace(EFFORT_SUFFIX_RE, "").replace(DATE_SUFFIX_RE, "");
  }
  return normalized;
}

function matchesPrefixKey(normalized: string, key: string): boolean {
  if (normalized === key) return true;
  if (!normalized.startsWith(key)) return false;
  const nextChar = normalized[key.length];
  return nextChar === "-" || nextChar === ":" || nextChar === "@";
}

/** Look up public pricing for a model id using normalized longest-prefix matching. */
export function lookupModelPricing(modelId: string): ModelPricing | null {
  const normalized = normalizeModelId(modelId);
  if (!normalized) return null;
  for (const key of PRICING_KEYS_BY_LENGTH) {
    if (matchesPrefixKey(normalized, key)) {
      const entry = PUBLIC_MODEL_PRICING[key];
      return {
        matched_key: key,
        tier: entry.tier,
        input_per_1m: entry.input_per_1m,
        cached_input_per_1m: entry.cached_input_per_1m,
        output_per_1m: entry.output_per_1m,
      };
    }
  }
  return null;
}

/** Classify a model id into light, balanced, or flagship tier with heuristic fallback. */
export function classifyModelTier(modelId: string): ModelTier {
  const pricing = lookupModelPricing(modelId);
  if (pricing) return pricing.tier;

  const lower = normalizeModelId(modelId);
  if (!lower) return "balanced";
  if (/(?:mini|flash|lite|haiku|nano|neon|small|fast|spark|cheetah)/.test(lower)) {
    return "light";
  }
  if (/(?:opus|flagship|ultra|large|pro\b|hydrogen|^o1\b|^o3\b|^gpt-5\b)/.test(lower)) {
    return "flagship";
  }
  return "balanced";
}

/** Return the default flagship baseline model key for a host. */
export function defaultFlagshipModel(host?: string | null): string {
  const normalized = String(host || "").trim().toLowerCase();
  if (normalized === "agy" || normalized === "antigravity" || normalized === "gemini") {
    return "gemini-3-pro";
  }
  if (normalized === "claude" || normalized === "claude-code") {
    return "claude-opus-4";
  }
  return "gpt-5.4";
}

/** Resolve the flagship baseline pricing entry for equivalent saving comparisons. */
export function resolveBaselinePricing(
  baselineModel?: string | null,
  host?: string | null,
): ModelPricing {
  if (baselineModel) {
    const candidate = lookupModelPricing(baselineModel);
    if (candidate && candidate.tier === "flagship") {
      return candidate;
    }
  }
  return lookupModelPricing(defaultFlagshipModel(host))!;
}

/** Calculate USD cost for a TokenUsage snapshot using the given model pricing. */
export function calculateTokenCostUsd(usage: TokenUsage, pricing: ModelPricing): number {
  const totalInput = Math.max(0, usage.input_tokens);
  const cached = Math.min(Math.max(0, usage.cached_input_tokens), totalInput);
  const uncached = Math.max(0, totalInput - cached);
  const output = Math.max(0, usage.output_tokens);
  return (
    (uncached * pricing.input_per_1m +
      cached * pricing.cached_input_per_1m +
      output * pricing.output_per_1m) /
    1_000_000
  );
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function roundPct(value: number): number {
  return Math.round(value * 10) / 10;
}

const EMPTY_SAVING: EquivalentSaving = {
  actual_usd: null,
  baseline_usd: null,
  saved_usd: null,
  saved_pct: null,
  baseline_model: null,
};

/** Calculate equivalent flagship savings across one or more worker tasks. */
export function calculateTasksEquivalentSaving(params: {
  tasks: ReadonlyArray<{ model: string; usage: TokenUsage | null }>;
  baselineModel?: string | null;
  host?: string | null;
}): EquivalentSaving {
  const pricedTasks = params.tasks
    .map((task) => {
      if (!task.usage || task.usage.total_tokens <= 0) return null;
      const pricing = lookupModelPricing(task.model);
      if (!pricing) return null;
      return { usage: task.usage, pricing };
    })
    .filter((item): item is { usage: TokenUsage; pricing: ModelPricing } => item !== null);

  if (pricedTasks.length === 0) return { ...EMPTY_SAVING };

  const baseline = resolveBaselinePricing(params.baselineModel, params.host);
  let actualUsd = 0;
  let baselineUsd = 0;
  for (const item of pricedTasks) {
    actualUsd += calculateTokenCostUsd(item.usage, item.pricing);
    baselineUsd += calculateTokenCostUsd(item.usage, baseline);
  }

  const savedUsd = baselineUsd - actualUsd;
  const savedPct = baselineUsd > 0 ? (savedUsd / baselineUsd) * 100 : 0;
  return {
    actual_usd: roundUsd(actualUsd),
    baseline_usd: roundUsd(baselineUsd),
    saved_usd: roundUsd(savedUsd),
    saved_pct: roundPct(savedPct),
    baseline_model: baseline.matched_key,
  };
}

/** Calculate equivalent flagship savings for a single worker model and usage snapshot. */
export function calculateEquivalentSaving(params: {
  workerModel: string;
  workerUsage: TokenUsage | null;
  baselineModel?: string | null;
  host?: string | null;
}): EquivalentSaving {
  return calculateTasksEquivalentSaving({
    tasks: [{ model: params.workerModel, usage: params.workerUsage }],
    baselineModel: params.baselineModel,
    host: params.host,
  });
}
