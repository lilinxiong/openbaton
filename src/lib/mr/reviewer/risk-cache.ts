import type { Config } from "../../config.js";
import type { ResolvedReviewEngine } from "../engines.js";

// Keep the strategy on the per-run copy only. It never becomes a user preference
// or mutates the configuration shared by concurrent review requests.
const strategy = Symbol("review-strategy");
type RunConfig = Config & { [strategy]?: true };

export function markRiskConfig(config: Config): Config {
  const copy: RunConfig = { ...config, [strategy]: true };
  return copy;
}

export function riskCacheKey(config: Config): unknown[] | undefined {
  if (!(config as RunConfig)[strategy]) return;
  const funnel = config.mr?.funnel;
  return ["risk-v1", funnel?.custom_prompt ?? "", [...(funnel?.filter_categories ?? [])].sort()];
}

export function canUseRiskReview(engines: readonly ResolvedReviewEngine[]): boolean {
  return engines.length > 0 && engines.every(engine => engine.kind === "api-key");
}
