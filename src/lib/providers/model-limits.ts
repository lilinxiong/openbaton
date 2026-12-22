import { readFileSync } from "node:fs";
import { join } from "node:path";
import { packageRoot } from "../paths.js";
import { readModelLimits } from "./model-limit-cache.js";

type Index = Map<string, Record<string, [number, number, number]>>;
let index: Index | undefined;

// Only look up capacity after provider authorization and model selection.
// In particular, never infer a model's window from names or family prefixes.
export function catalogLimits(endpoint: string, model: string) {
  if (!URL.canParse(endpoint)) return;
  if (!index) {
    try {
      const path = join(packageRoot(), "templates/model-limits/models.dev.json");
      index = new Map(JSON.parse(readFileSync(path, "utf8")).endpoints);
    } catch {
      index = new Map();
    }
  }
  const models = index.get(new URL(endpoint).href.replace(/\/+$/, ""));
  if (!models || !Object.hasOwn(models, model)) return;
  const [context, input, output] = models[model];
  return { context: context || undefined, input: input || undefined, output: output || undefined };
}

export function modelBudget(
  providerId: string, endpoint: string, model: string, env?: NodeJS.ProcessEnv,
) {
  const local = env && readModelLimits(providerId, endpoint, model, env);
  const bundled = catalogLimits(endpoint, model);
  const context = local?.context ?? bundled?.context;
  const input = local?.input ?? bundled?.input;
  return {
    contextWindowTokens: input && context ? Math.min(input, context) : input || context,
    maxOutputTokens: local?.output ?? bundled?.output,
  };
}
