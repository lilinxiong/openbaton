import { UI_INSIGHTS_CHARTS_SCRIPT } from "./insights-charts.js";

const UI_INSIGHTS_VIEW_SCRIPT = `      function renderInsightsView() {
        const ins = state.insights;
        const report = ins.report;
        const kpis = report?.kpis || {
          total_dispatches: 0,
          offload_pct: 0,
          avg_brief_chars: null,
          total_tokens: null,
          worker_tokens: null,
          cached_tokens: null,
          cache_hit_pct: null,
          accepted_rate_pct: null,
          est_saved_pct: null,
          est_saved_usd: null,
        };
        const usageAvailable = Boolean(report?.usage_available);
        const hasModelDist = Array.isArray(report?.distribution?.by_model) && report.distribution.by_model.length > 0;
        const distMode = hasModelDist ? "model" : "tier";
        const trendMetric =
          ins.trendMetric === "tokens" && usageAvailable ? "tokens" : "dispatches";
        const trendChartType = ins.trendChartType === "bar" ? "bar" : "line";

        const refreshOptions = [
          { val: 0, label: t("insightsAutoRefreshOff") },
          { val: 15, label: t("insightsAutoRefreshEvery", { label: "15s" }) },
          { val: 30, label: t("insightsAutoRefreshEvery", { label: "30s" }) },
          { val: 60, label: t("insightsAutoRefreshEvery", { label: "1m" }) },
          { val: 300, label: t("insightsAutoRefreshEvery", { label: "5m" }) },
        ];

        // Block 1: Header Bar
        const headerCard =
          '<div class="card">' +
          '<div class="card-header" style="margin-bottom:0">' +
          "<div>" +
          '<h2 class="card-title">' + escapeHtml(t("insightsTitle")) + "</h2>" +
          '<div class="card-subtitle">' +
          escapeHtml(t("insightsSubtitle")) +
          (report?.generated_at
            ? " · " + escapeHtml(t("insightsUpdatedAt", { time: formatFetchedAt(report.generated_at) }))
            : "") +
          "</div>" +
          "</div>" +
          '<div class="insights-toolbar">' +
          '<div class="segmented" role="group" aria-label="Host filter">' +
          '<button type="button" data-insights-host="all" class="' + (ins.host === "all" ? "active" : "") + '">' + escapeHtml(t("insightsHostAll")) + "</button>" +
          '<button type="button" data-insights-host="codex" class="' + (ins.host === "codex" ? "active" : "") + '">' + escapeHtml(t("insightsHostCodex")) + "</button>" +
          '<button type="button" data-insights-host="agy" class="' + (ins.host === "agy" ? "active" : "") + '">' + escapeHtml(t("insightsHostAgy")) + "</button>" +
          "</div>" +
          '<div class="segmented" role="group" aria-label="Time range">' +
          '<button type="button" data-insights-range="7d" class="' + (ins.range === "7d" ? "active" : "") + '">' + escapeHtml(t("insightsRange7d")) + "</button>" +
          '<button type="button" data-insights-range="30d" class="' + (ins.range === "30d" ? "active" : "") + '">' + escapeHtml(t("insightsRange30d")) + "</button>" +
          "</div>" +
          '<select id="insights-refresh-select" class="insights-inline-select" aria-label="Auto refresh interval">' +
          refreshOptions
            .map(
              (opt) =>
                '<option value="' + opt.val + '" ' + (Number(ins.refreshSec || 0) === opt.val ? "selected" : "") + ">" + escapeHtml(opt.label) + "</option>",
            )
            .join("") +
          "</select>" +
          '<button type="button" class="btn btn-sm" id="btn-insights-refresh" ' + (ins.loading ? "disabled" : "") + ">" +
          escapeHtml(ins.loading ? t("insightsRefreshing") : t("insightsRefresh")) +
          "</button>" +
          "</div>" +
          "</div>" +
          (ins.error
            ? '<div class="notice error" style="margin-top:12px"><span>' +
              escapeHtml(t("insightsLoadError", { err: ins.error })) +
              '</span><button type="button" class="btn btn-sm" id="btn-insights-retry">' +
              escapeHtml(t("insightsRetry")) +
              "</button></div>"
            : "") +
          "</div>";

        if (!report && ins.loading) {
          return (
            '<div class="content-container" id="insights-view">' +
            headerCard +
            '<div class="card"><div class="insights-empty">' + escapeHtml(t("insightsRefreshing")) + "</div></div>" +
            "</div>"
          );
        }

        // Block 2: 4 KPI Cards
        const rawDispatchCount = Number(kpis.total_dispatches || 0);
        const totalRunCount = Array.isArray(report?.runs) ? report.runs.length : 0;
        const displayDispatchCount = rawDispatchCount > 0 ? rawDispatchCount : totalRunCount;
        const dispatchesVal = displayDispatchCount.toLocaleString();
        const dispatchesSub =
          rawDispatchCount === 0 && totalRunCount > 0
            ? t("insightsCollabRuns")
            : kpis.accepted_rate_pct !== null && kpis.accepted_rate_pct !== undefined
              ? t("insightsAcceptedRate", { pct: Math.round(kpis.accepted_rate_pct) })
              : t("insightsNoDispatches");
        const dispatchesBadge = usageAvailable
          ? '<span class="badge observed">' + escapeHtml(t("insightsBadgeObserved")) + "</span>"
          : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const hasIsolation = Number(kpis.total_dispatches || 0) > 0 || (report?.runs?.length || 0) > 0;
        const isolationVal = hasIsolation ? Math.round(Number(kpis.offload_pct || 0)) + "%" : "—";
        const isolationSub =
          kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
            ? t("insightsAvgBriefChars", { chars: Math.round(kpis.avg_brief_chars).toLocaleString() })
            : t("insightsIsolationSub");
        const isolationBadge =
          kpis.avg_brief_chars !== null && kpis.avg_brief_chars !== undefined
            ? '<span class="badge observed">' + escapeHtml(t("insightsBadgeObserved")) + "</span>"
            : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const rawWorkerTokens =
          kpis.worker_tokens !== null && kpis.worker_tokens !== undefined
            ? kpis.worker_tokens
            : kpis.total_tokens;
        const tokensVal = usageAvailable ? formatCompactTokens(rawWorkerTokens) : "—";
        const tokensSubParts = [];
        if (usageAvailable) {
          if (kpis.cache_hit_pct !== null && kpis.cache_hit_pct !== undefined) {
            tokensSubParts.push(t("insightsCacheHit", { pct: Math.round(kpis.cache_hit_pct) }));
          }
          if (
            kpis.total_tokens !== null &&
            kpis.total_tokens !== undefined &&
            kpis.total_tokens !== rawWorkerTokens
          ) {
            tokensSubParts.push(t("insightsTotalTokensSub", { total: formatCompactTokens(kpis.total_tokens) }));
          }
        }
        const tokensSub = usageAvailable
          ? tokensSubParts.join(" · ") || t("insightsTotalTokensSub", { total: formatCompactTokens(rawWorkerTokens) })
          : t("insightsNoUsageHint");
        const tokensBadge = usageAvailable
          ? '<span class="badge observed">' + escapeHtml(t("insightsBadgeObserved")) + "</span>"
          : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const hasSaving =
          usageAvailable &&
          ((kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined) ||
            (kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined));
        const savingVal = hasSaving
          ? kpis.est_saved_pct !== null && kpis.est_saved_pct !== undefined
            ? Math.round(kpis.est_saved_pct) + "%"
            : formatUsd(kpis.est_saved_usd)
          : "—";
        const savingSub = hasSaving
          ? kpis.est_saved_usd !== null && kpis.est_saved_usd !== undefined
            ? t("insightsEstSavedUsd", { usd: formatUsd(kpis.est_saved_usd) })
            : t("insightsSavingDesc")
          : t("insightsSavingUnavailable");
        const savingBadge = hasSaving
          ? '<span class="badge estimated">' + escapeHtml(t("insightsBadgeEstimated")) + "</span>"
          : '<span class="badge route-only">' + escapeHtml(t("insightsBadgeRouteOnly")) + "</span>";

        const kpiGrid =
          '<div class="insights-kpi-grid">' +
          '<div class="kpi-card">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiDispatches")) + "</span>" + dispatchesBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(dispatchesVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(dispatchesSub) + "</div>" +
          "</div>" +
          '<div class="kpi-card">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiIsolation")) + "</span>" + isolationBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(isolationVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(isolationSub) + "</div>" +
          "</div>" +
          '<div class="kpi-card ' + (usageAvailable ? "" : "dimmed") + '">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiTokens")) + "</span>" + tokensBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(tokensVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(tokensSub) + "</div>" +
          "</div>" +
          '<div class="kpi-card ' + (hasSaving ? "" : "dimmed") + '">' +
          '<div class="kpi-top"><span class="kpi-label">' + escapeHtml(t("insightsKpiSaving")) + "</span>" + savingBadge + "</div>" +
          '<div class="kpi-value">' + escapeHtml(savingVal) + "</div>" +
          '<div class="kpi-sub">' + escapeHtml(savingSub) + "</div>" +
          "</div>" +
          "</div>";

        // Block 3: Optional Gentle Tuning Hint Banner
        const hint = report?.tuning_hint;
        const tuningBanner = hint
          ? '<div class="notice info insights-tuning-banner" id="insights-tuning-banner">' +
            "<span>" +
            escapeHtml(
              t("insightsTuningTip", {
                host: hint.host,
                mode: hint.work_mode,
                rate: Math.round(Number(hint.retry_rate_pct || 0)),
                count: Number(hint.sample_count || 0),
              }),
            ) +
            "</span>" +
            '<button type="button" class="btn btn-sm" data-insights-goto-host="' + escapeHtml(hint.host) + '">' +
            escapeHtml(t("insightsConfigureHost", { host: hint.host })) +
            "</button>" +
            "</div>"
          : "";

        // Block 4a: Model Usage Ranking Card
        const distItemsRaw = hasModelDist
          ? report?.distribution?.by_model || []
          : report?.distribution?.by_tier || [];
        const distTotalPct = distItemsRaw.reduce((s, it) => s + Number(it.pct || 0), 0);
        const distTotalRuns = distItemsRaw.reduce((s, it) => s + Number(it.runs || 0), 0);
        const distSegmentsHtml = distItemsRaw
          .filter((it) => Number(it.pct || 0) > 0 || (distTotalPct === 0 && Number(it.runs || 0) > 0))
          .map((it, idx) => {
            const widthPct =
              Number(it.pct || 0) > 0
                ? Number(it.pct)
                : distTotalRuns > 0
                  ? (Number(it.runs || 0) / distTotalRuns) * 100
                  : 0;
            const color = getInsightsDistColor(distMode, it.key, idx);
            const label = getInsightsDistLabel(distMode, it.key);
            return (
              '<div class="insights-dist-seg" style="width:' +
              widthPct.toFixed(1) +
              "%;background:" +
              color +
              '" title="' +
              escapeHtml(label + ": " + Math.round(widthPct) + "%") +
              '"></div>'
            );
          })
          .join("");

        const DIST_DEFAULT_LIMIT = 6;
        const distExpanded = Boolean(ins.distExpanded);
        const visibleDistItems = distExpanded
          ? distItemsRaw
          : distItemsRaw.slice(0, DIST_DEFAULT_LIMIT);
        const hiddenDistCount = Math.max(0, distItemsRaw.length - visibleDistItems.length);
        const maxDistValue = distItemsRaw.reduce(
          (max, it) => Math.max(max, usageAvailable ? Number(it.tokens || 0) : Number(it.runs || 0)),
          0,
        );

        const distLegendsHtml = visibleDistItems.length
          ? '<div class="insights-rank-list">' +
            visibleDistItems
              .map((it, idx) => {
                const color = getInsightsDistColor(distMode, it.key, idx);
                const label = getInsightsDistLabel(distMode, it.key);
                const pctNum = Number(it.pct || 0);
                const pctText = pctNum > 0 && pctNum < 1 ? "<1%" : Math.round(pctNum) + "%";
                const val = usageAvailable ? Number(it.tokens || 0) : Number(it.runs || 0);
                const barPct = maxDistValue > 0 ? Math.max(1.5, (val / maxDistValue) * 100) : 0;
                const metaParts = [];
                if (usageAvailable && Number(it.tokens || 0) > 0) {
                  metaParts.push(formatCompactTokens(it.tokens) + " tok");
                }
                metaParts.push(t("insightsRunsCount", { count: Number(it.runs || 0) }));
                return (
                  '<div class="insights-rank-row">' +
                  '<span class="insights-rank-name ' + (distMode === "model" ? "mono" : "") + '" title="' + escapeHtml(label) + '">' +
                  (distMode === "model"
                    ? renderModelBrandIcon(it.key, color)
                    : '<span class="insights-legend-dot" style="background:' + color + '"></span>') +
                  '<span class="insights-rank-name-text">' + escapeHtml(label) + "</span>" +
                  "</span>" +
                  '<div class="insights-rank-track"><div class="insights-rank-fill" style="width:' + barPct.toFixed(1) + "%;background:" + color + '"></div></div>' +
                  '<span class="insights-rank-meta">' +
                  "<span>" + escapeHtml(metaParts.join(" · ")) + "</span>" +
                  '<span class="insights-rank-pct">' + escapeHtml(pctText) + "</span>" +
                  "</span>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>" +
            (hiddenDistCount > 0 || (distExpanded && distItemsRaw.length > DIST_DEFAULT_LIMIT)
              ? '<div class="insights-rank-toggle"><button type="button" class="btn btn-sm" data-insights-dist-toggle="1">' +
                escapeHtml(
                  distExpanded
                    ? t("insightsShowLessDist")
                    : t("insightsShowMoreDist", { count: hiddenDistCount }),
                ) +
                "</button></div>"
              : "")
          : "";

        const modelViewType = ins.modelViewType === "list" ? "list" : "line";
        const topModelSeries = hasModelDist
          ? distItemsRaw.slice(0, 6).map((it, idx) => ({
              key: it.key,
              label: it.key,
              color: getInsightsDistColor("model", it.key, idx),
              pct: Number(it.pct || 0),
              source: "model",
            }))
          : [];
        const modelLegendHtml = topModelSeries
          .map((def) => {
            const pctText = def.pct > 0 && def.pct < 1 ? "<1%" : Math.round(def.pct) + "%";
            return (
              '<span class="insights-legend-title mono" style="font-size:11.5px">' +
              renderModelBrandIcon(def.key, def.color) +
              "<span>" + escapeHtml(def.label) + "</span>" +
              '<span style="color:var(--text-muted)">' + escapeHtml(pctText) + "</span>" +
              "</span>"
            );
          })
          .join("");
        const modelLineHtml = topModelSeries.length
          ? '<div class="insights-chart-legend">' + modelLegendHtml + "</div>" +
            renderInsightsTrendSvg(
              report?.trend || [],
              usageAvailable ? "tokens" : "dispatches",
              usageAvailable,
              "line",
              topModelSeries,
            )
          : '<div class="insights-empty">' + escapeHtml(t("insightsNoData")) + "</div>";

        const distCard =
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("insightsDistTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("insightsDistSubtitle")) + "</div>" +
          "</div>" +
          (hasModelDist
            ? '<div class="segmented" role="group" aria-label="Model view type">' +
              '<button type="button" data-insights-model-view="line" class="' + (modelViewType === "line" ? "active" : "") + '">' + escapeHtml(t("insightsChartLine")) + "</button>" +
              '<button type="button" data-insights-model-view="list" class="' + (modelViewType === "list" ? "active" : "") + '">' + escapeHtml(t("insightsViewList")) + "</button>" +
              "</div>"
            : "") +
          "</div>" +
          (distItemsRaw.length
            ? '<div class="insights-dist-bar">' + distSegmentsHtml + "</div>" +
              (hasModelDist && modelViewType === "line" ? modelLineHtml : distLegendsHtml)
            : '<div class="insights-empty">' + escapeHtml(t("insightsNoData")) + "</div>") +
          "</div>";

        // Block 4b: Native Inline SVG Trend Chart Card (Dynamic Work Modes + Line / Bar + Hover Tooltip)
        const trendSeries = resolveTrendSeries(report);
        const trendLegendHtml = trendSeries
          .map(
            (def) =>
              '<span class="insights-legend-title"><span class="insights-legend-dot" style="background:' + def.color + '"></span>' + escapeHtml(def.label) + "</span>",
          )
          .join("");

        const trendCard =
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("insightsTrendTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("insightsTrendSubtitle")) + "</div>" +
          "</div>" +
          '<div class="insights-toolbar">' +
          '<div class="segmented" role="group" aria-label="Chart type">' +
          '<button type="button" data-insights-chart-type="line" class="' + (trendChartType === "line" ? "active" : "") + '">' + escapeHtml(t("insightsChartLine")) + "</button>" +
          '<button type="button" data-insights-chart-type="bar" class="' + (trendChartType === "bar" ? "active" : "") + '">' + escapeHtml(t("insightsChartBar")) + "</button>" +
          "</div>" +
          '<div class="segmented" role="group" aria-label="' + escapeHtml(t("insightsTrendTitle")) + '">' +
          '<button type="button" data-insights-metric="dispatches" class="' + (trendMetric === "dispatches" ? "active" : "") + '">' + escapeHtml(t("insightsMetricDispatches")) + "</button>" +
          '<button type="button" data-insights-metric="tokens" class="' + (trendMetric === "tokens" ? "active" : "") + '" ' +
          (usageAvailable ? "" : 'disabled title="' + escapeHtml(t("insightsTokensDisabledTip")) + '"') +
          ">" +
          escapeHtml(t("insightsMetricTokens")) +
          "</button>" +
          "</div>" +
          "</div>" +
          "</div>" +
          '<div class="insights-chart-legend">' +
          trendLegendHtml +
          (!usageAvailable
            ? '<span class="field-hint">' + escapeHtml(t("insightsTokensDisabledTip")) + "</span>"
            : "") +
          "</div>" +
          renderInsightsTrendSvg(report?.trend || [], trendMetric, usageAvailable, trendChartType, trendSeries) +
          "</div>";

        // Block 4c: Expandable Recent Runs List (with Pagination & Conditional Host Badge)
        const runs = Array.isArray(report?.runs) ? report.runs : [];
        const pageSize = ALLOWED_PAGE_SIZES.includes(Number(ins.pageSize)) ? Number(ins.pageSize) : 10;
        const totalPages = Math.max(1, Math.ceil(runs.length / pageSize));
        const currentPage = Math.max(1, Math.min(totalPages, Number(ins.page || 1)));
        const pageStart = (currentPage - 1) * pageSize;
        const pagedRuns = runs.slice(pageStart, pageStart + pageSize);
        const showHostBadge = ins.host === "all";

        const runsHtml = pagedRuns.length
          ? '<div class="insights-runs-list">' +
            pagedRuns
              .map((run) => {
                const expanded = Boolean(ins.expandedRuns[run.id]);
                const runUsage = run.worker_usage || run.usage;
                const cacheHit = computeCacheHitPct(runUsage || run.usage);
                const savedVal =
                  run.saving?.saved_pct !== null && run.saving?.saved_pct !== undefined
                    ? Math.round(run.saving.saved_pct) + "%"
                    : run.saving?.saved_usd !== null && run.saving?.saved_usd !== undefined
                      ? formatUsd(run.saving.saved_usd)
                      : null;
                const durationStr = formatDurationMs(run.elapsed_ms);

                const tasks =
                  Array.isArray(run.tasks) && run.tasks.length > 0
                    ? run.tasks
                    : [
                        ...(run.root_model
                          ? [
                              {
                                id: run.id + ":root",
                                role: "root",
                                model: run.root_model,
                                tier: "flagship",
                                effort: null,
                                status: "completed",
                                note: "",
                                usage: null,
                              },
                            ]
                          : []),
                        {
                          id: run.id + ":worker",
                          role: "worker",
                          model: run.worker_model,
                          tier: run.worker_tier || "balanced",
                          effort: run.effort || null,
                          status: run.accepted ? "completed" : run.retries > 0 ? "retry" : "unknown",
                          note: "",
                          usage: run.worker_usage || run.usage || null,
                        },
                      ];

                const tasksHtml =
                  '<div class="insights-task-tree">' +
                  tasks
                    .map((task) => {
                      const isWorker = task.role === "worker";
                      const st = getInsightStatusInfo(task.status);
                      const taskCache = computeCacheHitPct(task.usage);
                      const taskTokens = task.usage ? formatCompactTokens(task.usage.total_tokens) : "";
                      return (
                        '<div class="insights-task-node ' + (isWorker ? "worker" : "root") + '">' +
                        '<div class="insights-task-left">' +
                        '<span class="badge ' + (isWorker ? "custom" : "") + '">' +
                        escapeHtml(isWorker ? t("insightsRoleWorker") : t("insightsRoleRoot")) +
                        "</span>" +
                        '<span class="mono" style="font-size:12px;font-weight:600">' + escapeHtml(task.model || "—") + "</span>" +
                        '<span class="badge">' + escapeHtml(task.tier || "balanced") + "</span>" +
                        (task.effort ? '<span class="badge mono">' + escapeHtml(task.effort) + "</span>" : "") +
                        '<span class="badge ' + st.cls + '">' + escapeHtml(st.label) + "</span>" +
                        (task.note ? '<span class="field-hint">' + escapeHtml(task.note) + "</span>" : "") +
                        "</div>" +
                        '<div class="insights-task-right">' +
                        (taskTokens ? "<span>" + escapeHtml(taskTokens) + " tok</span>" : "") +
                        (taskCache !== null
                          ? '<span class="badge observed">' + escapeHtml(t("insightsCacheHitShort", { pct: taskCache })) + "</span>"
                          : "") +
                        "</div>" +
                        "</div>"
                      );
                    })
                    .join("") +
                  "</div>";

                const metaItems = [];
                if (run.cwd) metaItems.push(t("insightsMetaCwd") + ": " + run.cwd);
                if (durationStr) metaItems.push(t("insightsMetaElapsed") + ": " + durationStr);
                if (run.brief_chars !== null && run.brief_chars !== undefined) {
                  metaItems.push(t("insightsMetaBrief") + ": " + run.brief_chars + " chars");
                }
                if (run.saving?.baseline_model) {
                  metaItems.push(t("insightsMetaBaseline") + ": " + run.saving.baseline_model);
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
                  '<div class="insights-run-item">' +
                  '<button type="button" class="insights-run-summary" data-insights-toggle-run="' +
                  escapeHtml(run.id) +
                  '" aria-expanded="' +
                  (expanded ? "true" : "false") +
                  '">' +
                  '<span class="insights-run-left">' +
                  '<span class="insights-run-chevron">' + (expanded ? "▾" : "▸") + "</span>" +
                  '<span class="insights-run-title" title="' + escapeHtml(run.title || run.id) + '">' + escapeHtml(run.title || run.id) + "</span>" +
                  (showHostBadge ? '<span class="badge mono">' + escapeHtml(run.host) + "</span>" : "") +
                  (run.work_mode ? '<span class="badge mono">' + escapeHtml(run.work_mode) + "</span>" : "") +
                  (run.retries > 0
                    ? '<span class="badge warn">' + escapeHtml(t("insightsRetriesBadge", { count: run.retries })) + "</span>"
                    : "") +
                  "</span>" +
                  '<span class="insights-run-right">' +
                  '<span class="mono" style="font-size:11.5px">' + escapeHtml(run.worker_model) + "</span>" +
                  (runUsage ? "<span>" + escapeHtml(formatCompactTokens(runUsage.total_tokens)) + " tok</span>" : "") +
                  (cacheHit !== null
                    ? '<span class="badge observed">' + escapeHtml(t("insightsCacheHitShort", { pct: cacheHit })) + "</span>"
                    : "") +
                  (savedVal !== null
                    ? '<span class="badge estimated">' + escapeHtml(t("insightsSavedShort", { val: savedVal })) + "</span>"
                    : "") +
                  '<span class="field-hint">' + escapeHtml(formatFetchedAt(run.timestamp)) + "</span>" +
                  "</span>" +
                  "</button>" +
                  (expanded
                    ? '<div class="insights-run-detail">' +
                      (metaItems.length
                        ? '<div class="insights-run-meta">' +
                          metaItems.map((m) => '<span class="mono">' + escapeHtml(m) + "</span>").join("") +
                          "</div>"
                        : "") +
                      tasksHtml +
                      "</div>"
                    : "") +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : '<div class="insights-empty">' + escapeHtml(t("insightsNoRuns")) + "</div>";

        const paginationHtml = runs.length
          ? '<div class="insights-pagination">' +
            "<span>" +
            escapeHtml(
              t("insightsPageSummary", {
                from: pageStart + 1,
                to: Math.min(runs.length, pageStart + pagedRuns.length),
                total: runs.length,
              }),
            ) +
            "</span>" +
            '<div class="insights-pagination-controls">' +
            '<select id="insights-page-size-select" class="insights-inline-select" aria-label="Page size">' +
            ALLOWED_PAGE_SIZES.map(
              (sz) =>
                '<option value="' + sz + '" ' + (pageSize === sz ? "selected" : "") + ">" + escapeHtml(t("insightsPageSizeLabel", { size: sz })) + "</option>",
            ).join("") +
            "</select>" +
            '<button type="button" class="btn btn-sm" data-insights-page="' + (currentPage - 1) + '" ' + (currentPage <= 1 ? "disabled" : "") + ">" + escapeHtml(t("insightsPrevPage")) + "</button>" +
            '<span>' + escapeHtml(t("insightsPageOf", { page: currentPage, total: totalPages })) + "</span>" +
            '<button type="button" class="btn btn-sm" data-insights-page="' + (currentPage + 1) + '" ' + (currentPage >= totalPages ? "disabled" : "") + ">" + escapeHtml(t("insightsNextPage")) + "</button>" +
            "</div>" +
            "</div>"
          : "";

        const runsCard =
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("insightsRunsTitle")) + ' <span class="badge">' + runs.length + "</span></h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("insightsRunsSubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          runsHtml +
          paginationHtml +
          "</div>";

        return (
          '<div class="content-container" id="insights-view">' +
          headerCard +
          kpiGrid +
          tuningBanner +
          distCard +
          trendCard +
          runsCard +
          "</div>"
        );
      }
`;

export const UI_INSIGHTS_SCRIPT = [UI_INSIGHTS_CHARTS_SCRIPT, UI_INSIGHTS_VIEW_SCRIPT].join("\n\n");
