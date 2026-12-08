import * as v from "valibot";
import { parseBrief, type WorkerBrief } from "./brief.js";
import type { NativeModelRequirements } from "./native.js";

export interface SpawnRequest {
  brief: WorkerBrief;
  selection: NativeModelRequirements;
}

const SELECTION_KEY_MAP = {
  work_mode: "workMode",
  model: "model",
  effort: "effort",
  service_tier: "serviceTier",
  context_tokens: "contextTokens",
  unavailable_models: "unavailableModels",
} as const;

const trimmedNonEmpty = (message: string) =>
  v.pipe(v.string(message), v.trim(), v.nonEmpty(message));

const nullableOptional = <T extends v.GenericSchema>(schema: T) =>
  v.optional(v.pipe(v.nullable(schema), v.transform((value) => value ?? undefined)));

const contextTokensMsg = "context_tokens must be a positive integer or null";
const unavailableModelsMsg = "unavailable_models must be an array of non-empty strings";

const selectionEntriesSchema = v.strictObject({
  work_mode: v.optional(v.picklist(["execution", "implementation", "investigation", "review"], "invalid work_mode")),
  model: nullableOptional(trimmedNonEmpty("model must be a non-empty string or null")),
  effort: nullableOptional(trimmedNonEmpty("effort must be a non-empty string or null")),
  service_tier: nullableOptional(trimmedNonEmpty("service_tier must be a non-empty string or null")),
  context_tokens: nullableOptional(
    v.pipe(v.number(contextTokensMsg), v.safeInteger(contextTokensMsg), v.minValue(1, contextTokensMsg)),
  ),
  unavailable_models: v.optional(
    v.pipe(v.array(trimmedNonEmpty(unavailableModelsMsg), unavailableModelsMsg), v.transform((items) => [...new Set(items)])),
  ),
});

const nonObjectSelection = v.custom<never>(() => false, "selection must be an object");
const selectionSchema = v.lazy((input) =>
  input && typeof input === "object" && !Array.isArray(input) ? selectionEntriesSchema : nonObjectSelection,
);

const envelopeSchema = v.strictObject({
  brief: v.unknown(),
  selection: v.optional(selectionSchema, {}),
});

function formatSelectionIssue(issue: v.BaseIssue<unknown>): string {
  if (issue.type === "strict_object" && issue.expected === "never") {
    const key = String(issue.path?.at(-1)?.key ?? "");
    return (issue.path?.length ?? 0) <= 1 ? `unknown envelope field ${key}` : `unknown selection field ${key}`;
  }
  return issue.message;
}

/** A plain brief inherits CLI defaults; an envelope explicitly overrides them. */
export function parseSpawnRequest(value: unknown): SpawnRequest {
  if (!value || typeof value !== "object" || Array.isArray(value) || !("brief" in value)) {
    return { brief: parseBrief(value), selection: {} };
  }
  const result = v.safeParse(envelopeSchema, value, { abortEarly: true });
  if (!result.success) {
    throw new Error(`WORKER_SELECTION_INVALID: ${formatSelectionIssue(result.issues[0])}`);
  }
  const selection: NativeModelRequirements = {};
  for (const [rawKey, rawValue] of Object.entries(result.output.selection)) {
    const mappedKey = SELECTION_KEY_MAP[rawKey as keyof typeof SELECTION_KEY_MAP];
    (selection as Record<string, unknown>)[mappedKey] = rawValue;
  }
  return { brief: parseBrief(result.output.brief), selection };
}

export function mergeSelection(defaults: NativeModelRequirements, overrides: NativeModelRequirements): NativeModelRequirements {
  return {
    ...defaults,
    ...overrides,
    // A task cannot re-enable a model the caller already knows is unavailable.
    unavailableModels: [...new Set([...(defaults.unavailableModels || []), ...(overrides.unavailableModels || [])])],
  };
}
