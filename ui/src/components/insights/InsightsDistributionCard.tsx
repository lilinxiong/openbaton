/** @jsxImportSource preact */
import TrendChart, { formatCompactTokens, type InsightTrendPoint, type TrendSeriesDef } from "../TrendChart";
import { ModelBrandIcon } from "./ModelBrandIcon";
import {
  DIST_DEFAULT_LIMIT,
  formatPctLabel,
  getDistColor,
  getDistLabel,
  type InsightDistItem,
  type InsightsTranslateFn,
} from "./insightsHelpers";

interface InsightsDistributionCardProps {
  hasModelDist: boolean;
  distMode: "model" | "tier";
  distItems: InsightDistItem[];
  topModelSeries: TrendSeriesDef[];
  trend: InsightTrendPoint[];
  usageAvailable: boolean;
  modelViewType: "line" | "list";
  distExpanded: boolean;
  t: InsightsTranslateFn;
  onModelViewTypeChange: (next: "line" | "list") => void;
  onToggleDistExpanded: () => void;
}

export function InsightsDistributionCard({
  hasModelDist,
  distMode,
  distItems,
  topModelSeries,
  trend,
  usageAvailable,
  modelViewType,
  distExpanded,
  t,
  onModelViewTypeChange,
  onToggleDistExpanded,
}: InsightsDistributionCardProps) {
  const distTotalPct = distItems.reduce((sum, it) => sum + Number(it.pct || 0), 0);
  const distTotalRuns = distItems.reduce((sum, it) => sum + Number(it.runs || 0), 0);
  const visibleDistItems = distExpanded ? distItems : distItems.slice(0, DIST_DEFAULT_LIMIT);
  const hiddenDistCount = Math.max(0, distItems.length - visibleDistItems.length);
  const maxDistValue = distItems.reduce(
    (max, it) => Math.max(max, usageAvailable ? Number(it.tokens || 0) : Number(it.runs || 0)),
    0,
  );

  return (
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">{t("insightsDistTitle")}</h3>
          <div class="card-subtitle">{t("insightsDistSubtitle")}</div>
        </div>
        {hasModelDist && (
          <div class="segmented" role="group" aria-label="Model view type">
            <button
              type="button"
              data-insights-model-view="line"
              class={modelViewType === "line" ? "active" : ""}
              onClick={() => onModelViewTypeChange("line")}
            >
              {t("insightsChartLine")}
            </button>
            <button
              type="button"
              data-insights-model-view="list"
              class={modelViewType === "list" ? "active" : ""}
              onClick={() => onModelViewTypeChange("list")}
            >
              {t("insightsViewList")}
            </button>
          </div>
        )}
      </div>

      {distItems.length === 0 ? (
        <div class="insights-empty">{t("insightsNoData")}</div>
      ) : (
        <>
          <div class="insights-dist-bar">
            {distItems
              .filter((it) => Number(it.pct || 0) > 0 || (distTotalPct === 0 && Number(it.runs || 0) > 0))
              .map((it, idx) => {
                const widthPct =
                  Number(it.pct || 0) > 0
                    ? Number(it.pct)
                    : distTotalRuns > 0
                      ? (Number(it.runs || 0) / distTotalRuns) * 100
                      : 0;
                const color = getDistColor(distMode, it.key, idx);
                const label = getDistLabel(t, distMode, it.key);
                return (
                  <div
                    key={it.key}
                    class="insights-dist-seg"
                    style={{ width: `${widthPct.toFixed(1)}%`, background: color }}
                    title={`${label}: ${Math.round(widthPct)}%`}
                  />
                );
              })}
          </div>

          {hasModelDist && modelViewType === "line" ? (
            <>
              <div class="insights-chart-legend">
                {topModelSeries.map((def, idx) => {
                  const pctNum = Number(distItems[idx]?.pct || 0);
                  return (
                    <span
                      key={def.key}
                      class="insights-legend-title mono"
                      style={{ fontSize: "11.5px" }}
                    >
                      <ModelBrandIcon modelId={def.key} color={def.color} />
                      <span>{def.label}</span>
                      <span style={{ color: "var(--text-muted)" }}>{formatPctLabel(pctNum)}</span>
                    </span>
                  );
                })}
              </div>
              <TrendChart
                trend={trend}
                series={topModelSeries}
                metric={usageAvailable ? "tokens" : "dispatches"}
                chartType="line"
                t={t}
              />
            </>
          ) : (
            <>
              <div class="insights-rank-list">
                {visibleDistItems.map((it, idx) => {
                  const color = getDistColor(distMode, it.key, idx);
                  const label = getDistLabel(t, distMode, it.key);
                  const pctText = formatPctLabel(Number(it.pct || 0));
                  const val = usageAvailable ? Number(it.tokens || 0) : Number(it.runs || 0);
                  const barPct = maxDistValue > 0 ? Math.max(1.5, (val / maxDistValue) * 100) : 0;
                  const metaParts: string[] = [];
                  if (usageAvailable && Number(it.tokens || 0) > 0) {
                    metaParts.push(`${formatCompactTokens(it.tokens)} tok`);
                  }
                  metaParts.push(t("insightsRunsCount", { count: Number(it.runs || 0) }));
                  return (
                    <div class="insights-rank-row" key={it.key}>
                      <span class={`insights-rank-name ${distMode === "model" ? "mono" : ""}`} title={label}>
                        {distMode === "model" ? (
                          <ModelBrandIcon modelId={it.key} color={color} />
                        ) : (
                          <span class="insights-legend-dot" style={{ background: color }} />
                        )}
                        <span class="insights-rank-name-text">{label}</span>
                      </span>
                      <div class="insights-rank-track">
                        <div
                          class="insights-rank-fill"
                          style={{ width: `${barPct.toFixed(1)}%`, background: color }}
                        />
                      </div>
                      <span class="insights-rank-meta">
                        <span>{metaParts.join(" · ")}</span>
                        <span class="insights-rank-pct">{pctText}</span>
                      </span>
                    </div>
                  );
                })}
              </div>
              {(hiddenDistCount > 0 || (distExpanded && distItems.length > DIST_DEFAULT_LIMIT)) && (
                <div class="insights-rank-toggle">
                  <button
                    type="button"
                    class="btn btn-sm"
                    data-insights-dist-toggle="1"
                    onClick={onToggleDistExpanded}
                  >
                    {distExpanded
                      ? t("insightsShowLessDist")
                      : t("insightsShowMoreDist", { count: hiddenDistCount })}
                  </button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
