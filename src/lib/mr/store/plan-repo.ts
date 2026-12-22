import type { ReviewPlan } from "../planner/index.js";
import type { SqliteBackend } from "./types.js";

export class MrPlanRepo {
  constructor(private readonly db: SqliteBackend) {}

  getReviewPlan(canonicalUrl: string, inputHash: string): ReviewPlan | undefined {
    const row = this.db.prepare(
      "SELECT plan_json FROM mr_review_plans WHERE canonical_url = ? AND input_hash = ?",
    ).get(canonicalUrl, inputHash) as { plan_json: string } | undefined;
    return row ? JSON.parse(row.plan_json) as ReviewPlan : undefined;
  }

  getLatestReviewPlan(canonicalUrl: string, cacheScope?: string): ReviewPlan | undefined {
    const row = this.db.prepare(
      "SELECT plan_json FROM mr_review_plans WHERE canonical_url = ? AND (? IS NULL OR cache_scope = ?) ORDER BY updated_at DESC, rowid DESC LIMIT 1",
    ).get(canonicalUrl, cacheScope ?? null, cacheScope ?? null) as { plan_json: string } | undefined;
    return row ? JSON.parse(row.plan_json) as ReviewPlan : undefined;
  }

  saveReviewPlan(canonicalUrl: string, plan: ReviewPlan): void {
    this.db.prepare(
      `INSERT INTO mr_review_plans (canonical_url, input_hash, plan_json, cache_scope, updated_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(canonical_url, input_hash)
       DO UPDATE SET plan_json = excluded.plan_json, cache_scope = excluded.cache_scope, updated_at = excluded.updated_at`,
    ).run(canonicalUrl, plan.inputHash, JSON.stringify(plan), plan.planningInput?.cacheScope ?? null, Date.now());
  }
}
