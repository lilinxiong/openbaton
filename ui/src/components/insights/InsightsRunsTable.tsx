/** @jsxImportSource preact */
import { formatFetchedAt } from "../../i18n";
import { ALLOWED_PAGE_SIZES } from "../../types";
import { formatCompactTokens } from "../TrendChart";
import {
  buildFallbackTasks,
  computeCacheHitPct,
  formatDurationMs,
  formatUsd,
  getStatusInfo,
  type InsightRun,
  type InsightsTranslateFn,
} from "./insightsHelpers";

interface InsightsRunsTableProps {
  runs: InsightRun[];
  pagedRuns: InsightRun[];
  pageStart: number;
  currentPage: number;
  totalPages: number;
  pageSize: number;
  showHostBadge: boolean;
  expandedRuns: Record<string, boolean>;
  lang: "zh-CN" | "en";
  t: InsightsTranslateFn;
  onToggleRun: (runId: string) => void;
  onPageChange: (nextPage: number) => void;
  onPageSizeChange: (nextSize: number) => void;
}

export function InsightsRunsTable({
  runs,
  pagedRuns,
  pageStart,
  currentPage,
  totalPages,
  pageSize,
  showHostBadge,
  expandedRuns,
  lang,
  t,
  onToggleRun,
  onPageChange,
  onPageSizeChange,
}: InsightsRunsTableProps) {
  return (
    <div class="card">
      <div class="card-header">
        <div>
          <h3 class="card-title">
            {t("insightsRunsTitle")} <span class="badge">{runs.length}</span>
          </h3>
          <div class="card-subtitle">{t("insightsRunsSubtitle")}</div>
        </div>
      </div>

      {pagedRuns.length === 0 ? (
        <div class="insights-empty">{t("insightsNoRuns")}</div>
      ) : (
        <div class="insights-runs-list">
          {pagedRuns.map((run) => {
            const expanded = Boolean(expandedRuns[run.id]);
            const runUsage = run.worker_usage || run.usage;
            const cacheHit = computeCacheHitPct(runUsage || run.usage);
            const savedVal =
              run.saving?.saved_pct !== null && run.saving?.saved_pct !== undefined
                ? `${Math.round(run.saving.saved_pct)}%`
                : run.saving?.saved_usd !== null && run.saving?.saved_usd !== undefined
                  ? formatUsd(run.saving.saved_usd)
                  : null;
            const durationStr = formatDurationMs(run.elapsed_ms);
            const tasks =
              Array.isArray(run.tasks) && run.tasks.length > 0 ? run.tasks : buildFallbackTasks(run);

            const metaItems: string[] = [];
            if (run.cwd) metaItems.push(`${t("insightsMetaCwd")}: ${run.cwd}`);
            if (durationStr) metaItems.push(`${t("insightsMetaElapsed")}: ${durationStr}`);
            if (run.brief_chars !== null && run.brief_chars !== undefined) {
              metaItems.push(`${t("insightsMetaBrief")}: ${run.brief_chars} chars`);
            }
            if (run.saving?.baseline_model) {
              metaItems.push(`${t("insightsMetaBaseline")}: ${run.saving.baseline_model}`);
            }
            if (
              run.saving?.actual_usd !== null &&
              run.saving?.actual_usd !== undefined &&
              run.saving?.baseline_usd !== null &&
              run.saving?.baseline_usd !== undefined
            ) {
              metaItems.push(
                t("insightsCostBreakdown", {
                  actual: formatUsd(run.saving.actual_usd),
                  baseline: formatUsd(run.saving.baseline_usd),
                }),
              );
            }

            return (
              <div class="insights-run-item" key={run.id}>
                <button
                  type="button"
                  class="insights-run-summary"
                  data-insights-toggle-run={run.id}
                  aria-expanded={expanded}
                  onClick={() => onToggleRun(run.id)}
                >
                  <span class="insights-run-left">
                    <span class="insights-run-chevron">{expanded ? "▾" : "▸"}</span>
                    <span class="insights-run-title" title={run.title || run.id}>
                      {run.title || run.id}
                    </span>
                    {showHostBadge && <span class="badge mono">{run.host}</span>}
                    {run.work_mode && <span class="badge mono">{run.work_mode}</span>}
                    {run.retries > 0 && (
                      <span class="badge warn">{t("insightsRetriesBadge", { count: run.retries })}</span>
                    )}
                  </span>
                  <span class="insights-run-right">
                    <span class="mono" style={{ fontSize: "11.5px" }}>
                      {run.worker_model}
                    </span>
                    {runUsage && <span>{`${formatCompactTokens(runUsage.total_tokens)} tok`}</span>}
                    {cacheHit !== null && (
                      <span class="badge observed">{t("insightsCacheHitShort", { pct: cacheHit })}</span>
                    )}
                    {savedVal !== null && (
                      <span class="badge estimated">{t("insightsSavedShort", { val: savedVal })}</span>
                    )}
                    <span class="field-hint">{formatFetchedAt(run.timestamp, lang)}</span>
                  </span>
                </button>

                {expanded && (
                  <div class="insights-run-detail">
                    {metaItems.length > 0 && (
                      <div class="insights-run-meta">
                        {metaItems.map((item) => (
                          <span key={item} class="mono">
                            {item}
                          </span>
                        ))}
                      </div>
                    )}
                    <div class="insights-task-tree">
                      {tasks.map((task) => {
                        const isWorker = task.role === "worker";
                        const st = getStatusInfo(task.status, t);
                        const taskCache = computeCacheHitPct(task.usage);
                        const taskTokens = task.usage ? formatCompactTokens(task.usage.total_tokens) : "";
                        return (
                          <div
                            key={task.id}
                            class={`insights-task-node ${isWorker ? "worker" : "root"}`}
                          >
                            <div class="insights-task-left">
                              <span class={`badge ${isWorker ? "custom" : ""}`}>
                                {t(isWorker ? "insightsRoleWorker" : "insightsRoleRoot")}
                              </span>
                              <span class="mono" style={{ fontSize: "12px", fontWeight: 600 }}>
                                {task.model || "—"}
                              </span>
                              <span class="badge">{task.tier || "balanced"}</span>
                              {task.effort && <span class="badge mono">{task.effort}</span>}
                              <span class={`badge ${st.cls}`}>{st.label}</span>
                              {task.note && <span class="field-hint">{task.note}</span>}
                            </div>
                            <div class="insights-task-right">
                              {taskTokens && <span>{`${taskTokens} tok`}</span>}
                              {taskCache !== null && (
                                <span class="badge observed">
                                  {t("insightsCacheHitShort", { pct: taskCache })}
                                </span>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {runs.length > 0 && (
        <div class="insights-pagination">
          <span>
            {t("insightsPageSummary", {
              from: pageStart + 1,
              to: Math.min(runs.length, pageStart + pagedRuns.length),
              total: runs.length,
            })}
          </span>
          <div class="insights-pagination-controls">
            <select
              id="insights-page-size-select"
              class="insights-inline-select"
              aria-label="Page size"
              value={String(pageSize)}
              onChange={(e) => onPageSizeChange(Number((e.currentTarget as HTMLSelectElement).value))}
            >
              {ALLOWED_PAGE_SIZES.map((sz) => (
                <option key={sz} value={String(sz)}>
                  {t("insightsPageSizeLabel", { size: sz })}
                </option>
              ))}
            </select>
            <button
              type="button"
              class="btn btn-sm"
              data-insights-page={currentPage - 1}
              disabled={currentPage <= 1}
              onClick={() => onPageChange(currentPage - 1)}
            >
              {t("insightsPrevPage")}
            </button>
            <span>{t("insightsPageOf", { page: currentPage, total: totalPages })}</span>
            <button
              type="button"
              class="btn btn-sm"
              data-insights-page={currentPage + 1}
              disabled={currentPage >= totalPages}
              onClick={() => onPageChange(currentPage + 1)}
            >
              {t("insightsNextPage")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
