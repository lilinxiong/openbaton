import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { isRecord } from "../../types.js";
import { writeFileAtomicSync } from "../fs-utils.js";
import { batonHomeDir } from "../paths.js";

export interface ModelLimits {
  context?: number;
  input?: number;
  output?: number;
}

function firstLimit(...values: unknown[]): number | undefined {
  return values.find((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0);
}

export function parseModelLimits(entry: unknown): ModelLimits | undefined {
  if (!isRecord(entry)) return;
  const limit = isRecord(entry.limit) ? entry.limit : {};
  const top = isRecord(entry.top_provider) ? entry.top_provider : {};
  const context = firstLimit(entry.context_length, entry.context_window, entry.max_context_length,
    entry.max_model_len, top.context_length, limit.context);
  const input = firstLimit(entry.inputTokenLimit, entry.max_input_tokens, entry.input_token_limit, limit.input);
  const output = firstLimit(entry.outputTokenLimit, entry.max_output_tokens, entry.output_token_limit,
    entry.max_completion_tokens, top.max_completion_tokens, limit.output);
  if (!context && !input && !output) return;
  return { ...(context && { context }), ...(input && { input }), ...(output && { output }) };
}

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function cachePath(providerId: string, baseUrl: string, env: NodeJS.ProcessEnv): string {
  const key = digest(JSON.stringify([providerId, baseUrl.trim().replace(/\/+$/, "")]));
  return path.join(batonHomeDir(env), "cache", "model-limits", key + ".json");
}

// Replace the entire snapshot so a refresh can also withdraw outdated limits.
export function saveModelLimits(
  providerId: string, baseUrl: string, limits: Map<string, ModelLimits>, env: NodeJS.ProcessEnv,
): void {
  try {
    const snapshot = Object.fromEntries(Array.from(limits, ([id, limit]) => [digest(id), limit]));
    writeFileAtomicSync(cachePath(providerId, baseUrl, env), JSON.stringify(snapshot));
  } catch {
    // The provider config has already been saved. Cache writes are best effort.
  }
}

export function readModelLimits(
  providerId: string, baseUrl: string, model: string, env: NodeJS.ProcessEnv,
): ModelLimits | undefined {
  try {
    const snapshot = JSON.parse(readFileSync(cachePath(providerId, baseUrl, env), "utf8"));
    return parseModelLimits({ limit: snapshot[digest(model)] });
  } catch {
    return undefined;
  }
}
