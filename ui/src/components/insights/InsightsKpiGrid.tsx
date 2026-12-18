/** @jsxImportSource preact */
import { formatCompactTokens } from "../TrendChart";
import { formatUsd, type InsightsKpis, type InsightsTranslateFn } from "./insightsHelpers";

interface InsightsKpiGridProps {
  kpis: InsightsKpis;
  runsCount: number;
  usageAvailable: boolean;
  t: InsightsTranslateFn;
}

export function InsightsKpiGrid({ kpis, runsCount, usageAvailable, t }: InsightsKpiGridProps) {
  const rawDispatchCount = Number(kpis.total_dispatches || 0);
  const displayDispatchCount = rawDispatchCount > 0 ? rawDispatchCount : runsCount;
  const dispatchesSub =
    rawDispatchCount === 0 && runsCount > 0
      ? t("insightsCollabRuns")
      : kpis.accepted_rate_pct !== null && kpis.accepted_rate_pct !== undefined
        ? t("insightsAcceptedRate", { pct: Math.round(kpis.accepted_rate_pct) })
        : t("insightsNoDispatches");

  const hasIsolation = rawDispatchCount > 0 || runsCount > 0;
  const isolationVal = hasIsolation ? `${Math.round(Number(kpis.offload_pct || 0))}%` : "—";
  const isolationSub =
    kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
      ? t("insightsAvgBriefChars", { chars: Math.round(kpis.avg_brief_chars).toLocaleString() })
      : t("insightsIsolationSub");

  const rawWorkerTokens =
    kpis.worker_tokens !== null && kpis.worker_tokens !== undefined ? kpis.worker_tokens : kpis.total_tokens;
  const tokensVal = usageAvailable ? formatCompactTokens(rawWorkerTokens) : "—";
  const tokensSubParts: string[] = [];
  if (usageAvailable) {
    if (kpis.cache_hit_pct !== null && kpis.cache_hit_pct !== undefined) {
      tokensSubParts.push(t("insightsCacheHit", { pct: Math.round(kpis.cache_hit_pct) }));
    }
    if (kpis.total_tokens !== null && kpis.total_tokens !== undefined && kpis.total_tokens !== rawWorkerTokens) {
      tokensSubParts.push(t("insightsTotalTokensSub", { total: formatCompactTokens(kpis.total_tokens) }));
    }
  }
  const tokensSub = usageAvailable
    ? tokensSubParts.join(" · ") || t("insightsTotalTokensSub", { total: formatCompactTokens(rawWorkerTokens) })
    : t("insightsNoUsageHint");

  const hasSaving =
    usageAvailable &&
    ((kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined) ||
      (kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined));
  const savingVal = hasSaving
    ? kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined
      ? `${Math.round(kpis.est_saved_pct)}%`
      : formatUsd(kpis.est_saved_usd)
    : "—";
  const savingSub = hasSaving
    ? kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined
      ? t("insightsEstSavedUsd", { usd: formatUsd(kpis.est_saved_usd) })
      : t("insightsSavingDesc")
    : t("insightsSavingUnavailable");

  return (
    <div class="insights-kpi-grid">
      <div class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">{t("insightsKpiDispatches")}</span>
          <span class={`badge ${usageAvailable ? "observed" : "route-only"}`}>
            {t(usageAvailable ? "insightsBadgeObserved" : "insightsBadgeRouteOnly")}
          </span>
        </div>
        <div class="kpi-value">{displayDispatchCount.toLocaleString()}</div>
        <div class="kpi-sub">{dispatchesSub}</div>
      </div>

      <div class="kpi-card">
        <div class="kpi-top">
          <span class="kpi-label">{t("insightsKpiIsolation")}</span>
          <span
            class={`badge ${
              kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined ? "observed" : "route-only"
            }`}
          >
            {t(
              kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
                ? "insightsBadgeObserved"
                : "insightsBadgeRouteOnly",
            )}
          </span>
        </div>
        <div class="kpi-value">{isolationVal}</div>
        <div class="kpi-sub">{isolationSub}</div>
      </div>

      <div class={`kpi-card ${usageAvailable ? "" : "dimmed"}`}>
        <div class="kpi-top">
          <span class="kpi-label">{t("insightsKpiTokens")}</span>
          <span class={`badge ${usageAvailable ? "observed" : "route-only"}`}>
            {t(usageAvailable ? "insightsBadgeObserved" : "insightsBadgeRouteOnly")}
          </span>
        </div>
        <div class="kpi-value">{tokensVal}</div>
        <div class="kpi-sub">{tokensSub}</div>
      </div>

      <div class={`kpi-card ${hasSaving ? "" : "dimmed"}`}>
        <div class="kpi-top">
          <span class="kpi-label">{t("insightsKpiSaving")}</span>
          <span class={`badge ${hasSaving ? "estimated" : "route-only"}`}>
            {t(hasSaving ? "insightsBadgeEstimated" : "insightsBadgeRouteOnly")}
          </span>
        </div>
        <div class="kpi-value">{savingVal}</div>
        <div class="kpi-sub">{savingSub}</div>
      </div>
    </div>
  );
}
