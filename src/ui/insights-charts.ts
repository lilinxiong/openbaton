export const UI_INSIGHTS_CHARTS_SCRIPT = `      function formatCompactTokens(value) {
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
      }`;
