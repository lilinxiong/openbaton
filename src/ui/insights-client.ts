export const UI_INSIGHTS_SCRIPT = `      function formatCompactTokens(value) {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
        const num = Number(value);
        if (num >= 1000000) return Number((num / 1000000).toFixed(2)) + "M";
        if (num >= 1000) return Number((num / 1000).toFixed(1)) + "K";
        return Math.round(num).toLocaleString();
      }

      function formatUsd(value) {
        if (value === null || value === undefined || !Number.isFinite(Number(value))) return "—";
        const num = Number(value);
        if (num >= 100) return "$" + num.toFixed(0);
        if (num >= 1) return "$" + num.toFixed(2);
        if (num > 0) return "$" + num.toFixed(3);
        return "$0.00";
      }

      function formatDurationMs(ms) {
        if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return "";
        const num = Number(ms);
        if (num < 1000) return Math.round(num) + "ms";
        if (num < 60000) return Number((num / 1000).toFixed(1)) + "s";
        return Math.floor(num / 60000) + "m " + Math.round((num % 60000) / 1000) + "s";
      }

      function computeCacheHitPct(usage) {
        if (!usage || !Number.isFinite(Number(usage.input_tokens)) || Number(usage.input_tokens) <= 0) {
          return null;
        }
        const cached = Number(usage.cached_input_tokens || 0);
        const input = Number(usage.input_tokens);
        return Math.max(0, Math.min(100, Math.round((cached / input) * 100)));
      }

      const MODEL_PALETTE = [
        "var(--accent)",
        "var(--success)",
        "var(--chart-purple)",
        "var(--warning)",
        "#0ea5e9",
        "#ec4899",
        "#14b8a6",
        "var(--text-muted)",
      ];

      function getInsightsDistColor(mode, key, index) {
        if (mode === "model") {
          return MODEL_PALETTE[(index || 0) % MODEL_PALETTE.length];
        }
        if (mode === "tier") {
          if (key === "light") return "var(--success)";
          if (key === "balanced") return "var(--accent)";
          if (key === "flagship") return "var(--warning)";
          return "var(--text-muted)";
        }
        if (key === "execution") return "var(--success)";
        if (key === "implementation") return "var(--accent)";
        if (key === "investigation") return "var(--chart-purple)";
        if (key === "review") return "var(--warning)";
        return "var(--text-muted)";
      }

      function getInsightsDistLabel(mode, key) {
        if (mode === "model") {
          return String(key || "unknown");
        }
        if (mode === "tier") {
          if (key === "light") return t("insightsTierLight");
          if (key === "balanced") return t("insightsTierBalanced");
          if (key === "flagship") return t("insightsTierFlagship");
          return String(key || "");
        }
        if (key === "execution") return t("insightsModeExecution");
        if (key === "implementation") return t("insightsModeImplementation");
        if (key === "investigation") return t("insightsModeInvestigation");
        if (key === "review") return t("insightsModeReview");
        return key === "unknown" || key === "unspecified" || !key ? t("insightsModeUnknown") : String(key);
      }

      function getInsightStatusInfo(status) {
        if (status === "completed") return { cls: "enabled", label: t("insightsStatusCompleted") };
        if (status === "retry") return { cls: "warn", label: t("insightsStatusRetry") };
        if (status === "failed") return { cls: "direct", label: t("insightsStatusFailed") };
        return { cls: "", label: t("insightsStatusUnknown") };
      }

      function renderModelBrandIcon(modelId, color) {
        const lower = String(modelId || "").toLowerCase();
        const style = 'style="color:' + (color || "currentColor") + '"';
        if (lower.includes("gemini") || lower.includes("gemma")) {
          return (
            '<svg class="model-brand-icon" ' + style + ' viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">' +
            '<path d="M8 1.2c.4 3.4 1.9 5.3 6.8 6.8-4.9 1.5-6.4 3.4-6.8 6.8-.4-3.4-1.9-5.3-6.8-6.8C6.1 6.5 7.6 4.6 8 1.2z"/>' +
            "</svg>"
          );
        }
        if (
          lower.includes("gpt") ||
          lower.includes("codex") ||
          /(^|[^a-z])o[134]([-_.]|$)/.test(lower)
        ) {
          return (
            '<svg class="model-brand-icon" ' + style + ' viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
            '<path d="M8 2.2a2.7 2.7 0 0 1 2.5 1.7l2.2 1.3a2.7 2.7 0 0 1 1 3.7l-1.3 2.2a2.7 2.7 0 0 1-3.7 1L6.5 13.4a2.7 2.7 0 0 1-3.7-1l-1.3-2.2a2.7 2.7 0 0 1 1-3.7l1.3-2.2a2.7 2.7 0 0 1 3.7-1Z"/>' +
            '<circle cx="8" cy="8" r="1.9"/>' +
            "</svg>"
          );
        }
        if (lower.includes("claude")) {
          return (
            '<svg class="model-brand-icon" ' + style + ' viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true">' +
            '<path d="M8 1.8v12.4M1.8 8h12.4M3.6 3.6l8.8 8.8M12.4 3.6l-8.8 8.8"/>' +
            "</svg>"
          );
        }
        return '<span class="insights-legend-dot" style="background:' + (color || "var(--text-muted)") + '"></span>';
      }

      const EXTRA_MODE_PALETTE = [
        "#0ea5e9",
        "#ec4899",
        "#14b8a6",
        "#eab308",
        "#f97316",
        "#6366f1",
      ];

      function getTrendSeriesColor(modeKey, index) {
        if (modeKey === "execution") return "var(--success)";
        if (modeKey === "implementation") return "var(--accent)";
        if (modeKey === "investigation") return "var(--chart-purple)";
        if (modeKey === "review") return "var(--warning)";
        if (modeKey === "other") return "var(--text-muted)";
        if (modeKey === "light") return "var(--success)";
        if (modeKey === "heavy") return "var(--accent)";
        return EXTRA_MODE_PALETTE[(index || 0) % EXTRA_MODE_PALETTE.length];
      }

      function getTrendSeriesLabel(modeKey) {
        if (modeKey === "light") return t("insightsLegendLight");
        if (modeKey === "heavy") return t("insightsLegendHeavy");
        if (modeKey === "other") return t("insightsModeUnknown");
        return getInsightsDistLabel("mode", modeKey);
      }

      function resolveTrendSeries(report) {
        const modes = Array.isArray(report?.trend_modes) ? report.trend_modes.filter(Boolean) : [];
        if (modes.length > 0) {
          return modes.map((key, idx) => ({
            key,
            label: getTrendSeriesLabel(key),
            color: getTrendSeriesColor(key, idx),
            source: "mode",
          }));
        }
        return [
          { key: "light", label: t("insightsLegendLight"), color: "var(--success)", source: "tier" },
          { key: "heavy", label: t("insightsLegendHeavy"), color: "var(--accent)", source: "tier" },
        ];
      }

      function renderInsightsTrendSvg(trend, metric, usageAvailable, chartType, seriesDefs) {
        const activeMetric = metric === "tokens" && usageAvailable ? "tokens" : "dispatches";
        const activeChartType = chartType === "bar" ? "bar" : "line";
        const rows = Array.isArray(trend) ? trend : [];
        const series = Array.isArray(seriesDefs) && seriesDefs.length
          ? seriesDefs
          : [
              { key: "light", label: t("insightsLegendLight"), color: "var(--success)", source: "tier" },
              { key: "heavy", label: t("insightsLegendHeavy"), color: "var(--accent)", source: "tier" },
            ];

        const getSeriesVal = (pt, def) => {
          if (def.source === "model") {
            const map = activeMetric === "tokens" ? pt?.by_model_tokens : pt?.by_model_runs;
            return Math.max(0, Number(map?.[def.key] || 0));
          }
          if (def.source === "mode") {
            const map = activeMetric === "tokens" ? pt?.by_mode_tokens : pt?.by_mode_runs;
            return Math.max(0, Number(map?.[def.key] || 0));
          }
          if (def.key === "light") {
            return Math.max(0, activeMetric === "tokens" ? Number(pt?.light_tokens || 0) : Number(pt?.light_runs || 0));
          }
          return Math.max(0, activeMetric === "tokens" ? Number(pt?.heavy_tokens || 0) : Number(pt?.heavy_runs || 0));
        };

        const maxVal =
          activeChartType === "bar"
            ? rows.reduce(
                (max, pt) => Math.max(max, series.reduce((sum, def) => sum + getSeriesVal(pt, def), 0)),
                0,
              )
            : rows.reduce(
                (max, pt) =>
                  Math.max(max, ...series.map((def) => getSeriesVal(pt, def))),
                0,
              );

        if (!rows.length) {
          return '<div class="insights-empty">' + escapeHtml(t("insightsNoData")) + "</div>";
        }

        const safeMax = maxVal > 0 ? maxVal : 1;
        const W = 740;
        const H = 210;
        const padL = 66;
        const padR = 18;
        const padT = 16;
        const padB = 30;
        const plotW = W - padL - padR;
        const plotH = H - padT - padB;
        const slotW = plotW / rows.length;
        const labelStep = rows.length <= 10 ? 1 : Math.max(1, Math.ceil(rows.length / 8));

        const ticks = [0, 0.25, 0.5, 0.75, 1]
          .map((ratio) => {
            const val = maxVal > 0 ? maxVal * ratio : ratio;
            const y = padT + plotH * (1 - ratio);
            const text =
              maxVal <= 0
                ? ratio === 0 ? "0" : ""
                : activeMetric === "tokens"
                  ? formatCompactTokens(val)
                  : String(Math.round(val));
            return (
              '<line x1="' + padL + '" y1="' + y.toFixed(1) + '" x2="' + (W - padR) + '" y2="' + y.toFixed(1) + '" stroke="var(--border)" stroke-opacity="' + (ratio === 0 ? "0.8" : "0.55") + '" stroke-dasharray="' + (ratio === 0 ? "0" : "2 3") + '" stroke-width="1"></line>' +
              (text
                ? '<text x="' + (padL - 8) + '" y="' + (y + 3.5).toFixed(1) + '" text-anchor="end" fill="var(--text-muted)" font-size="10.5" style="font-variant-numeric:tabular-nums">' +
                  escapeHtml(text) +
                  "</text>"
                : "")
            );
          })
          .join("");

        let defsHtml = "";
        let seriesHtml = "";
        if (activeChartType === "line") {
          const baseY = padT + plotH;
          // Fritsch-Carlson monotone cubic spline: silky smooth without overshooting below 0
          const toSmoothLinePath = (pts) => {
            if (pts.length === 0) return "";
            if (pts.length === 1) return "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1);
            if (pts.length === 2) {
              return (
                "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1) +
                " L" + pts[1][0].toFixed(1) + " " + pts[1][1].toFixed(1)
              );
            }
            const n = pts.length;
            const dx = [];
            const dy = [];
            const m = [];
            for (let i = 0; i < n - 1; i += 1) {
              dx.push(pts[i + 1][0] - pts[i][0]);
              dy.push(pts[i + 1][1] - pts[i][1]);
              m.push(dx[i] === 0 ? 0 : dy[i] / dx[i]);
            }
            const tangents = new Array(n).fill(0);
            tangents[0] = m[0];
            tangents[n - 1] = m[n - 2];
            for (let i = 1; i < n - 1; i += 1) {
              if (m[i - 1] * m[i] <= 0) {
                tangents[i] = 0;
              } else {
                tangents[i] = (m[i - 1] + m[i]) / 2;
              }
            }
            for (let i = 0; i < n - 1; i += 1) {
              if (m[i] === 0) {
                tangents[i] = 0;
                tangents[i + 1] = 0;
              } else {
                const a = tangents[i] / m[i];
                const b = tangents[i + 1] / m[i];
                const h = Math.hypot(a, b);
                if (h > 3) {
                  const t = 3 / h;
                  tangents[i] = t * a * m[i];
                  tangents[i + 1] = t * b * m[i];
                }
              }
            }
            let d = "M" + pts[0][0].toFixed(1) + " " + pts[0][1].toFixed(1);
            for (let i = 0; i < n - 1; i += 1) {
              const step = dx[i] / 3;
              const cp1x = pts[i][0] + step;
              const cp1y = Math.max(padT, Math.min(baseY, pts[i][1] + tangents[i] * step));
              const cp2x = pts[i + 1][0] - step;
              const cp2y = Math.max(padT, Math.min(baseY, pts[i + 1][1] - tangents[i + 1] * step));
              d +=
                " C" +
                cp1x.toFixed(1) + " " + cp1y.toFixed(1) + ", " +
                cp2x.toFixed(1) + " " + cp2y.toFixed(1) + ", " +
                pts[i + 1][0].toFixed(1) + " " + pts[i + 1][1].toFixed(1);
            }
            return d;
          };
          const toAreaPath = (linePath, pts) => {
            if (!linePath || pts.length < 2) return "";
            const baseStr = baseY.toFixed(1);
            return (
              linePath +
              " L" + pts[pts.length - 1][0].toFixed(1) + " " + baseStr +
              " L" + pts[0][0].toFixed(1) + " " + baseStr + " Z"
            );
          };

          const gradPrefix =
            "ins-grad-" +
            (series[0]?.source || "s") +
            "-" +
            (activeMetric === "tokens" ? "t" : "r") +
            "-" +
            series.length +
            "-";
          defsHtml =
            "<defs>" +
            series
              .map(
                (def, idx) =>
                  '<linearGradient id="' + gradPrefix + idx + '" x1="0" y1="0" x2="0" y2="1">' +
                  '<stop offset="0%" stop-color="' + def.color + '" stop-opacity="0.22"></stop>' +
                  '<stop offset="100%" stop-color="' + def.color + '" stop-opacity="0.0"></stop>' +
                  "</linearGradient>",
              )
              .join("") +
            "</defs>";

          seriesHtml = series
            .map((def, idx) => {
              const pts = [];
              let hasAny = false;
              for (let i = 0; i < rows.length; i += 1) {
                const cx = rows.length === 1 ? padL + plotW / 2 : padL + i * slotW + slotW / 2;
                const val = getSeriesVal(rows[i], def);
                if (val > 0) hasAny = true;
                const y = padT + plotH - (val / safeMax) * plotH;
                pts.push([cx, y, val]);
              }
              const linePath = pts.length >= 2 ? toSmoothLinePath(pts) : "";
              const area = hasAny ? toAreaPath(linePath, pts) : "";
              return (
                "<g>" +
                (area ? '<path d="' + area + '" fill="url(#' + gradPrefix + idx + ')"></path>' : "") +
                (linePath
                  ? '<path d="' + linePath + '" fill="none" stroke="' + def.color + '" stroke-width="' + (hasAny ? "1.5" : "1") + '" stroke-opacity="' + (hasAny ? "0.95" : "0.3") + '" stroke-linejoin="round" stroke-linecap="round"></path>'
                  : "") +
                (pts.length === 1 && hasAny
                  ? '<circle cx="' + pts[0][0].toFixed(1) + '" cy="' + pts[0][1].toFixed(1) + '" r="2.8" fill="' + def.color + '"></circle>'
                  : "") +
                "</g>"
              );
            })
            .join("");
        } else {
          const barW = Math.max(5, Math.min(28, slotW * 0.56));
          seriesHtml = rows
            .map((pt, i) => {
              const x = padL + i * slotW + (slotW - barW) / 2;
              let cursorY = padT + plotH;
              const nonZero = series
                .map((def) => ({ def, val: getSeriesVal(pt, def) }))
                .filter((item) => item.val > 0);
              return (
                "<g>" +
                nonZero
                  .map((item, idx) => {
                    const h = Math.max(2, (item.val / safeMax) * plotH);
                    cursorY -= h;
                    const isTop = idx === nonZero.length - 1;
                    return (
                      '<rect x="' + x.toFixed(1) + '" y="' + Math.max(padT, cursorY).toFixed(1) + '" width="' + barW.toFixed(1) + '" height="' + h.toFixed(1) + '" rx="' + (isTop ? "2.5" : "0") + '" fill="' + item.def.color + '"></rect>'
                    );
                  })
                  .join("") +
                "</g>"
              );
            })
            .join("");
        }

        const xLabelsAndTargets = rows
          .map((pt, i) => {
            const cx = padL + i * slotW + slotW / 2;
            const slotX = padL + i * slotW;
            const dayRaw = String(pt?.day || "");
            const dayShort = dayRaw.length >= 10 ? dayRaw.slice(5, 10) : dayRaw;
            const showXLabel = i % labelStep === 0 || i === rows.length - 1;
            const payload = series.map((def) => {
              const rawModels = def.source === "mode" ? pt?.by_mode_models?.[def.key] : null;
              const models = Array.isArray(rawModels)
                ? rawModels.slice(0, 4).map((m) => ({
                    model: m.model,
                    val: activeMetric === "tokens" ? Number(m.tokens || 0) : Number(m.runs || 0),
                  }))
                : [];
              return {
                label: def.label,
                color: def.color,
                val: getSeriesVal(pt, def),
                models,
              };
            });
            return (
              "<g>" +
              (showXLabel
                ? '<text x="' + cx.toFixed(1) + '" y="' + (H - 8) + '" text-anchor="middle" fill="var(--text-muted)" font-size="11">' + escapeHtml(dayShort) + "</text>"
                : "") +
              '<line class="insights-hover-guide" data-guide-idx="' + i + '" x1="' + cx.toFixed(1) + '" y1="' + padT + '" x2="' + cx.toFixed(1) + '" y2="' + (padT + plotH) + '" stroke="var(--border-strong)" stroke-dasharray="3 2" stroke-width="1" opacity="0"></line>' +
              '<rect class="insights-hover-hit" data-trend-idx="' + i + '" data-day="' + escapeHtml(dayRaw) + '" data-metric="' + activeMetric + '" data-series="' + escapeHtml(JSON.stringify(payload)) + '" x="' + slotX.toFixed(1) + '" y="' + padT + '" width="' + slotW.toFixed(1) + '" height="' + plotH + '" fill="transparent" style="cursor:crosshair"></rect>' +
              "</g>"
            );
          })
          .join("");

        return (
          '<div class="insights-chart-wrap" data-insights-chart-wrap="1">' +
          '<svg class="insights-chart-svg" viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="' + escapeHtml(t("insightsTrendTitle")) + '">' +
          defsHtml +
          ticks +
          seriesHtml +
          xLabelsAndTargets +
          "</svg>" +
          '<div class="insights-chart-tooltip" data-insights-chart-tooltip="1"></div>' +
          "</div>"
        );
      }

      function renderInsightsView() {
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
