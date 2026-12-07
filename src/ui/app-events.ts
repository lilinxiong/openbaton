export const UI_APP_EVENTS_SCRIPT = `      function renderWorkspace() {
        const activeAdapter = state.adapters.find((a) => a.id === state.activeTab);
        const mainHtml =
          state.activeTab === "__insights__"
            ? renderInsightsView()
            : state.activeTab === "__settings__" || !activeAdapter
              ? renderSettingsView()
              : renderCliView(activeAdapter);

        const bannerHtml = state.banner
          ? '<div class="content-container" id="workspace-banner" style="margin-bottom:14px"><div class="notice ' +
            escapeHtml(state.banner.type || "info") +
            '"><span>' +
            escapeHtml(state.banner.text) +
            '</span><button type="button" class="btn btn-sm" id="btn-dismiss-banner">' + escapeHtml(t("dismiss")) + "</button></div></div>"
          : "";

        return (
          '<div class="app-shell">' +
          renderSidebar() +
          '<div class="workspace">' +
          '<main class="workspace-scroll">' +
          bannerHtml +
          mainHtml +
          "</main>" +
          renderFooter() +
          "</div>" +
          "</div>"
        );
      }

      function bindEvents() {
        const root = document.getElementById("app");
        if (!root) return;

        const btnRetry = document.getElementById("btn-retry-load");
        if (btnRetry) btnRetry.onclick = loadInitialState;

        const btnInit = document.getElementById("btn-init");
        if (btnInit) btnInit.onclick = handleInitBaton;

        const btnDismissBanner = document.getElementById("btn-dismiss-banner");
        if (btnDismissBanner) {
          btnDismissBanner.onclick = dismissBanner;
        }

        root.querySelectorAll("[data-nav]").forEach((el) => {
          el.addEventListener("click", () => {
            const nextTab = el.getAttribute("data-nav");
            if (!nextTab) return;
            state.activeTab = nextTab;
            persistActiveTab(nextTab);
            render();
            if (state.activeTab === "__insights__") {
              ensureInsightsLoaded();
            } else {
              ensureModelsLoaded(state.activeTab);
            }
          });
        });

        // Insights view bindings
        if (state.activeTab === "__insights__") {
          const btnInsightsRefresh = document.getElementById("btn-insights-refresh");
          if (btnInsightsRefresh) btnInsightsRefresh.onclick = () => fetchInsights(true);

          const btnInsightsRetry = document.getElementById("btn-insights-retry");
          if (btnInsightsRetry) btnInsightsRetry.onclick = () => fetchInsights(true);

          root.querySelectorAll("[data-insights-host]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextHost = btn.getAttribute("data-insights-host");
              if (!nextHost || nextHost === state.insights.host) return;
              state.insights.host = nextHost;
              state.insights.page = 1;
              fetchInsights(false);
            });
          });

          root.querySelectorAll("[data-insights-range]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextRange = btn.getAttribute("data-insights-range");
              if (!nextRange || nextRange === state.insights.range) return;
              state.insights.range = nextRange;
              state.insights.page = 1;
              fetchInsights(false);
            });
          });

          const refreshSelect = document.getElementById("insights-refresh-select");
          if (refreshSelect) {
            refreshSelect.onchange = (e) => setInsightsRefreshSec(e.target.value);
          }

          const pageSizeSelect = document.getElementById("insights-page-size-select");
          if (pageSizeSelect) {
            pageSizeSelect.onchange = (e) => setInsightsPageSize(e.target.value);
          }

          root.querySelectorAll("[data-insights-page]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextPage = Number(btn.getAttribute("data-insights-page"));
              if (!Number.isFinite(nextPage) || nextPage < 1) return;
              state.insights.page = nextPage;
              render();
            });
          });

          root.querySelectorAll("[data-insights-model-view]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextView = btn.getAttribute("data-insights-model-view");
              if (nextView !== "line" && nextView !== "list") return;
              state.insights.modelViewType = nextView;
              render();
            });
          });

          root.querySelectorAll("[data-insights-dist-toggle]").forEach((btn) => {
            btn.addEventListener("click", () => {
              state.insights.distExpanded = !state.insights.distExpanded;
              render();
            });
          });

          root.querySelectorAll("[data-insights-chart-type]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextType = btn.getAttribute("data-insights-chart-type");
              if (nextType !== "line" && nextType !== "bar") return;
              state.insights.trendChartType = nextType;
              render();
            });
          });

          root.querySelectorAll("[data-insights-metric]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const nextMetric = btn.getAttribute("data-insights-metric");
              if (nextMetric !== "dispatches" && nextMetric !== "tokens") return;
              if (nextMetric === "tokens" && !state.insights.report?.usage_available) return;
              state.insights.trendMetric = nextMetric;
              render();
            });
          });

          // Interactive hover tooltips for all Insights charts (Model Usage line chart + Daily Trend chart)
          root.querySelectorAll("[data-insights-chart-wrap]").forEach((trendWrap) => {
            const trendTooltip = trendWrap.querySelector("[data-insights-chart-tooltip]");
            if (!trendTooltip) return;
            const guides = trendWrap.querySelectorAll(".insights-hover-guide");
            const hideTooltip = () => {
              trendTooltip.classList.remove("visible");
              guides.forEach((g) => g.setAttribute("opacity", "0"));
            };
            trendWrap.querySelectorAll(".insights-hover-hit").forEach((hit) => {
              const showAt = (evt) => {
                const idx = hit.getAttribute("data-trend-idx");
                const day = hit.getAttribute("data-day") || "";
                const metric = hit.getAttribute("data-metric") || "tokens";
                let seriesRows = [];
                try {
                  const parsed = JSON.parse(hit.getAttribute("data-series") || "[]");
                  if (Array.isArray(parsed)) seriesRows = parsed;
                } catch {
                  seriesRows = [];
                }
                const total = seriesRows.reduce((s, r) => s + Number(r?.val || 0), 0);
                const fmt = (v) =>
                  metric === "tokens" ? formatCompactTokens(v) + " tok" : String(Math.round(v));
                const pct = (v) => (total > 0 ? Math.round((v / total) * 100) + "%" : "0%");

                guides.forEach((g) =>
                  g.setAttribute("opacity", g.getAttribute("data-guide-idx") === idx ? "1" : "0"),
                );
                trendTooltip.innerHTML =
                  '<div class="insights-chart-tooltip-day"><span>' + escapeHtml(day) + "</span><span>" + escapeHtml(t("insightsTrendTotal") + ": " + fmt(total)) + "</span></div>" +
                  seriesRows
                    .map((r) => {
                      const rowVal = Number(r.val || 0);
                      const modelsHtml =
                        rowVal > 0 && Array.isArray(r.models) && r.models.length > 0
                          ? '<div class="insights-chart-tooltip-models">' +
                            r.models
                              .map(
                                (m) =>
                                  '<div class="insights-chart-tooltip-model"><span class="mono">' +
                                  escapeHtml(m.model) +
                                  "</span><span>" +
                                  escapeHtml(fmt(Number(m.val || 0))) +
                                  "</span></div>",
                              )
                              .join("") +
                            "</div>"
                          : "";
                      return (
                        '<div class="insights-chart-tooltip-row"><span><span class="insights-legend-dot" style="background:' +
                        escapeHtml(r.color || "var(--accent)") +
                        ';margin-right:5px"></span>' +
                        escapeHtml(r.label || "") +
                        "</span><strong>" +
                        escapeHtml(fmt(rowVal) + (total > 0 ? " (" + pct(rowVal) + ")" : "")) +
                        "</strong></div>" +
                        modelsHtml
                      );
                    })
                    .join("");
                trendTooltip.classList.add("visible");
                const tipRect = trendTooltip.getBoundingClientRect ? trendTooltip.getBoundingClientRect() : { width: 250, height: 180 };
                const tipW = tipRect.width || 250;
                const tipH = tipRect.height || 180;
                const vw = window.innerWidth || 1024;
                const vh = window.innerHeight || 740;
                const cx = Number(evt.clientX || 0);
                const cy = Number(evt.clientY || 0);
                const left = cx + 16 + tipW > vw - 12 ? Math.max(12, cx - tipW - 14) : cx + 16;
                const top = cy + 12 + tipH > vh - 12 ? Math.max(12, vh - tipH - 12) : Math.max(12, cy - 16);
                trendTooltip.style.left = left + "px";
                trendTooltip.style.top = top + "px";
              };
              hit.addEventListener("mouseenter", showAt);
              hit.addEventListener("mousemove", showAt);
              hit.addEventListener("mouseleave", hideTooltip);
            });
            trendWrap.addEventListener("mouseleave", hideTooltip);
          });

          root.querySelectorAll("[data-insights-goto-host]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const host = btn.getAttribute("data-insights-goto-host") || "";
              const lower = host.toLowerCase();
              const target =
                state.adapters.find((a) => a.id === host) ||
                state.adapters.find((a) => a.id.toLowerCase() === lower) ||
                state.adapters.find((a) => lower.includes(a.id.toLowerCase())) ||
                state.adapters[0];
              if (!target) return;
              state.activeTab = target.id;
              persistActiveTab(target.id);
              render();
              ensureModelsLoaded(target.id);
            });
          });

          root.querySelectorAll("[data-insights-toggle-run]").forEach((btn) => {
            btn.addEventListener("click", () => {
              const runId = btn.getAttribute("data-insights-toggle-run");
              if (!runId) return;
              state.insights.expandedRuns[runId] = !state.insights.expandedRuns[runId];
              render();
            });
          });
        }

        const langSelect = document.getElementById("ui-lang-select");
        if (langSelect) {
          langSelect.onchange = (e) => {
            setLanguage(e.target.value);
          };
        }

        root.querySelectorAll("[data-ui-lang]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const nextLang = btn.getAttribute("data-ui-lang");
            if (nextLang) setLanguage(nextLang);
          });
        });

        root.querySelectorAll("[data-ui-theme]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const nextTheme = btn.getAttribute("data-ui-theme");
            if (nextTheme) setTheme(nextTheme);
          });
        });

        syncInsightsAutoRefreshTimer();

        const btnReset = document.getElementById("btn-reset");
        if (btnReset) btnReset.onclick = handleResetConfig;

        const btnSave = document.getElementById("btn-save");
        if (btnSave) btnSave.onclick = handleSaveConfig;

        // Global proxy bindings
        const gpEnabled = document.getElementById("global-proxy-enabled");
        if (gpEnabled) {
          gpEnabled.onchange = (e) => {
            state.draftConfig.proxy.enabled = Boolean(e.target.checked);
            render();
          };
        }
        for (const [id, key] of [
          ["gp-http", "http_proxy"],
          ["gp-https", "https_proxy"],
          ["gp-all", "all_proxy"],
          ["gp-no", "no_proxy"],
        ]) {
          const input = document.getElementById(id);
          if (input) {
            input.oninput = (e) => {
              state.draftConfig.proxy[key] = e.target.value;
              updateValidationAndFooterWithoutBlur(input, key, e.target.value);
            };
          }
        }
        const gpSync = document.getElementById("gp-sync-https");
        if (gpSync) {
          gpSync.onclick = () => {
            state.draftConfig.proxy.https_proxy = state.draftConfig.proxy.http_proxy || "";
            render();
          };
        }

        // CLI-specific bindings
        const cliId = state.activeTab;
        const profile =
          cliId && cliId !== "__settings__" && cliId !== "__insights__"
            ? state.draftConfig?.cli?.[cliId]
            : null;
        if (!profile) return;

        const cliEnabled = document.getElementById("cli-enabled");
        if (cliEnabled) {
          cliEnabled.onchange = (e) => {
            profile.enabled = Boolean(e.target.checked);
            render();
          };
        }

        const btnRefresh = document.getElementById("btn-refresh-models");
        if (btnRefresh) btnRefresh.onclick = () => handleRefreshModels(cliId);

        const btnCatalogRefresh = document.getElementById("btn-catalog-refresh");
        if (btnCatalogRefresh) btnCatalogRefresh.onclick = () => handleRefreshModels(cliId);

        const btnTestProxyRefresh = document.getElementById("btn-test-proxy-refresh");
        if (btnTestProxyRefresh) btnTestProxyRefresh.onclick = () => handleRefreshModels(cliId);

        const btnStartProbe = document.getElementById("btn-start-probe");
        if (btnStartProbe) btnStartProbe.onclick = () => handleStartProbe(cliId);

        const btnCancelProbe = document.getElementById("btn-cancel-probe");
        if (btnCancelProbe) btnCancelProbe.onclick = () => handleCancelProbe(cliId);

        const maxInput = document.getElementById("cli-max-subagents");
        if (maxInput) {
          maxInput.oninput = (e) => {
            const val = trimStr(e.target.value);
            const parsed = Number(val);
            profile.max_concurrent_subagents =
              val === "" ? "" : Number.isFinite(parsed) ? parsed : val;
            updateMaxSubagentsValidation(maxInput, profile.max_concurrent_subagents);
          };
        }

        // Per-CLI proxy controls
        root.querySelectorAll("[data-cli-proxy-mode]").forEach((btn) => {
          btn.addEventListener("click", () => {
            profile.proxy.mode = btn.getAttribute("data-cli-proxy-mode") || "inherit";
            render();
          });
        });

        for (const [id, key] of [
          ["cp-http", "http_proxy"],
          ["cp-https", "https_proxy"],
          ["cp-all", "all_proxy"],
          ["cp-no", "no_proxy"],
        ]) {
          const input = document.getElementById(id);
          if (input) {
            input.oninput = (e) => {
              profile.proxy[key] = e.target.value;
              updateValidationAndFooterWithoutBlur(input, key, e.target.value);
            };
          }
        }
        const cpSync = document.getElementById("cp-sync-https");
        if (cpSync) {
          cpSync.onclick = () => {
            profile.proxy.https_proxy = profile.proxy.http_proxy || "";
            render();
          };
        }

        // Pool actions: up/down/remove
        root.querySelectorAll("[data-pool-up]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const poolKey = btn.getAttribute("data-pool-up");
            const index = Number(btn.getAttribute("data-index"));
            movePoolItem(cliId, poolKey, index, index - 1);
          });
        });
        root.querySelectorAll("[data-pool-down]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const poolKey = btn.getAttribute("data-pool-down");
            const index = Number(btn.getAttribute("data-index"));
            movePoolItem(cliId, poolKey, index, index + 1);
          });
        });
        root.querySelectorAll("[data-pool-remove]").forEach((btn) => {
          btn.addEventListener("click", () => {
            const poolKey = btn.getAttribute("data-pool-remove");
            const index = Number(btn.getAttribute("data-index"));
            removePoolItem(cliId, poolKey, index);
          });
        });

        // Catalog search & drag/quick-toggle bindings
        function bindCatalogListEvents() {
          const catalogList = document.getElementById("catalog-list");
          if (!catalogList) return;
          const retryBtn = catalogList.querySelector("#btn-retry-catalog");
          if (retryBtn) retryBtn.addEventListener("click", () => handleRefreshModels(cliId));

          catalogList.querySelectorAll("[data-catalog-toggle-pool]").forEach((btn) => {
            btn.addEventListener("click", (e) => {
              e.stopPropagation();
              const poolKey = btn.getAttribute("data-catalog-toggle-pool");
              const modelId = btn.getAttribute("data-model-id");
              togglePoolItem(cliId, poolKey, modelId);
            });
          });

          catalogList.querySelectorAll(".catalog-item").forEach((item) => {
            item.addEventListener("dragstart", (e) => {
              const modelId = item.getAttribute("data-catalog-model");
              state.dragSource = { type: "catalog", cli: cliId, modelId };
              item.classList.add("dragging");
              if (e.dataTransfer) {
                e.dataTransfer.effectAllowed = "copy";
                e.dataTransfer.setData("text/plain", modelId || "");
              }
            });
            item.addEventListener("dragend", () => {
              state.dragSource = null;
              root.querySelectorAll(".catalog-item, .pool-item, .pool-box").forEach((node) => {
                node.classList.remove("dragging", "drag-over", "pool-drop-active");
              });
            });
          });
        }

        const catalogSearch = document.getElementById("catalog-search");
        if (catalogSearch) {
          catalogSearch.oninput = (e) => {
            state.catalogSearchByCli[cliId] = e.target.value;
            const catalogList = document.getElementById("catalog-list");
            if (catalogList) {
              const modelState = state.modelsByCli[cliId] || { loading: false, models: [], error: null };
              const visibleModels = Array.isArray(modelState.models)
                ? modelState.models.filter((m) => m && !m.hidden)
                : [];
              const prevScrollTop = catalogList.scrollTop;
              catalogList.innerHTML = renderCatalogListItems(cliId, profile, modelState, visibleModels);
              bindCatalogListEvents();
              catalogList.scrollTop = prevScrollTop;
            }
          };
        }
        bindCatalogListEvents();

        // HTML5 Drag & Drop: catalog -> pool, cross-pool, and within-pool reordering
        root.querySelectorAll(".pool-box[data-drop-pool]").forEach((box) => {
          const targetPool = box.getAttribute("data-drop-pool");
          box.addEventListener("dragover", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            if (e.dataTransfer) {
              e.dataTransfer.dropEffect =
                state.dragSource.type === "pool" && state.dragSource.poolKey === targetPool
                  ? "move"
                  : "copy";
            }
            box.classList.add("pool-drop-active");
          });
          box.addEventListener("dragleave", (e) => {
            if (!box.contains(e.relatedTarget)) {
              box.classList.remove("pool-drop-active");
            }
          });
          box.addEventListener("drop", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            box.classList.remove("pool-drop-active");
            const src = state.dragSource;
            state.dragSource = null;
            if (src.type === "catalog") {
              insertPoolItem(cliId, targetPool, src.modelId);
            } else if (src.type === "pool") {
              if (src.poolKey === targetPool) {
                const list = state.draftConfig?.cli?.[cliId]?.[targetPool];
                if (Array.isArray(list) && list.length > 1) {
                  movePoolItem(cliId, targetPool, src.index, list.length - 1);
                }
              } else {
                insertPoolItem(cliId, targetPool, src.modelId);
              }
            }
          });
        });

        root.querySelectorAll(".pool-item").forEach((item) => {
          item.addEventListener("dragstart", (e) => {
            const poolKey = item.getAttribute("data-pool");
            const index = Number(item.getAttribute("data-index"));
            const modelId = item.getAttribute("data-model-id");
            state.dragSource = { type: "pool", cli: cliId, poolKey, index, modelId };
            item.classList.add("dragging");
            if (e.dataTransfer) {
              e.dataTransfer.effectAllowed = "copyMove";
              e.dataTransfer.setData("text/plain", modelId || "");
            }
          });
          item.addEventListener("dragend", () => {
            state.dragSource = null;
            root.querySelectorAll(".catalog-item, .pool-item, .pool-box").forEach((node) => {
              node.classList.remove("dragging", "drag-over", "pool-drop-active");
            });
          });
          item.addEventListener("dragover", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            const targetPool = item.getAttribute("data-pool");
            if (e.dataTransfer) {
              e.dataTransfer.dropEffect =
                state.dragSource.type === "pool" && state.dragSource.poolKey === targetPool
                  ? "move"
                  : "copy";
            }
            item.classList.add("drag-over");
          });
          item.addEventListener("dragleave", (e) => {
            if (!item.contains(e.relatedTarget)) {
              item.classList.remove("drag-over");
            }
          });
          item.addEventListener("drop", (e) => {
            if (!state.dragSource || state.dragSource.cli !== cliId) return;
            e.preventDefault();
            e.stopPropagation();
            root.querySelectorAll(".pool-item.drag-over, .pool-box.pool-drop-active").forEach((node) => {
              node.classList.remove("drag-over", "pool-drop-active");
            });
            const targetPool = item.getAttribute("data-pool");
            const targetIndex = Number(item.getAttribute("data-index"));
            const src = state.dragSource;
            state.dragSource = null;
            if (src.type === "catalog") {
              insertPoolItem(cliId, targetPool, src.modelId, targetIndex);
            } else if (src.type === "pool") {
              if (src.poolKey === targetPool) {
                movePoolItem(cliId, targetPool, src.index, targetIndex);
              } else {
                insertPoolItem(cliId, targetPool, src.modelId, targetIndex);
              }
            }
          });
        });
      }

      const PROXY_FIELD_LABELS = {
        http_proxy: "HTTP Proxy",
        https_proxy: "HTTPS Proxy",
        all_proxy: "ALL Proxy",
      };

      function syncGlobalProxyRequiredHint() {
        const el = document.getElementById("gp-required-error");
        if (!el || !state.draftConfig?.proxy) return;
        const missing = Boolean(
          state.draftConfig.proxy.enabled && !hasGlobalProxyUrl(state.draftConfig.proxy),
        );
        el.textContent = missing ? t("globalProxyRequiredError") : "";
        el.style.display = missing ? "" : "none";
      }

      function updateValidationAndFooterWithoutBlur(input, key, value) {
        if (input && key) {
          const label = PROXY_FIELD_LABELS[key];
          const err = label ? validateProxyUrl(value !== undefined ? value : input.value, label) : null;
          input.classList.toggle("invalid", Boolean(err));
          const field = input.closest(".field");
          if (field) {
            let errEl = field.querySelector(".field-error");
            if (err) {
              if (!errEl) {
                errEl = document.createElement("div");
                errEl.className = "field-error";
                field.appendChild(errEl);
              }
              errEl.textContent = err;
            } else if (errEl) {
              errEl.remove();
            }
          }
        }
        syncGlobalProxyRequiredHint();
        syncFooterControls();
      }

      function updateMaxSubagentsValidation(input, maxVal) {
        const invalid = isMaxSubagentsInvalid(maxVal);
        input.classList.toggle("invalid", invalid);
        const errEl = document.getElementById("cli-max-subagents-error");
        if (errEl) {
          errEl.textContent = invalid ? t("maxSubagentsError") : "";
          errEl.style.display = invalid ? "" : "none";
        }
        syncFooterControls();
      }

      function syncFooterControls() {
        const footer = document.querySelector(".sticky-footer");
        if (!footer) return;
        const dirty = isDirty();
        const errors = validateDraftConfig();
        const btnReset = document.getElementById("btn-reset");
        const btnSave = document.getElementById("btn-save");
        if (btnReset) btnReset.disabled = !dirty || state.saving;
        if (btnSave) btnSave.disabled = !dirty || state.saving || errors.length > 0;
        const statusEl = footer.querySelector(".footer-status");
        if (statusEl) {
          statusEl.innerHTML =
            (dirty
              ? '<span class="dot warn"></span><strong style="color:var(--warning)">' + escapeHtml(t("dirtyWarning")) + "</strong>"
              : '<span class="dot on"></span><span style="color:var(--text-secondary)">' + escapeHtml(t("allSaved")) + "</span>") +
            (state.configPath
              ? '<span class="footer-path mono" title="' + escapeHtml(state.configPath) + '">' + escapeHtml(state.configPath) + "</span>"
              : "");
        }
      }

      function render() {
        document.documentElement.lang = state.lang;
        document.title = t("pageTitle", { version: state.version });
        const root = document.getElementById("app");
        if (!root) return;
        if (state.loading) {
          root.innerHTML =
            '<div class="center-screen"><div class="welcome-card"><p style="margin:0;color:var(--text-secondary)">' + escapeHtml(t("loadingState")) + "</p></div></div>";
          return;
        }
        if (state.loadError) {
          root.innerHTML =
            '<div class="center-screen">' +
            '<div class="welcome-card">' +
            '<h2 class="welcome-title" style="margin-top:0">' + escapeHtml(t("connectFailed")) + "</h2>" +
            '<div class="notice error" style="margin:12px 0 18px">' + escapeHtml(state.loadError) + "</div>" +
            '<button type="button" class="btn btn-primary" id="btn-retry-load">' + escapeHtml(t("retryConnect")) + "</button>" +
            "</div>" +
            "</div>";
          bindEvents();
          return;
        }
        if (!state.initialized) {
          lastRenderedTab = null;
          root.innerHTML = renderWelcome();
          bindEvents();
          return;
        }
        const sameTab = lastRenderedTab === state.activeTab;
        const prevSidebarScroll = document.querySelector(".sidebar-scroll")?.scrollTop ?? 0;
        const prevWorkspaceScroll = sameTab
          ? document.querySelector(".workspace-scroll")?.scrollTop ?? 0
          : 0;
        const prevCatalogScroll = sameTab
          ? document.getElementById("catalog-list")?.scrollTop ?? 0
          : 0;
        root.innerHTML = renderWorkspace();
        bindEvents();
        lastRenderedTab = state.activeTab;
        const nextSidebar = document.querySelector(".sidebar-scroll");
        if (nextSidebar && prevSidebarScroll > 0) nextSidebar.scrollTop = prevSidebarScroll;
        if (sameTab) {
          const nextWorkspace = document.querySelector(".workspace-scroll");
          if (nextWorkspace && prevWorkspaceScroll > 0) nextWorkspace.scrollTop = prevWorkspaceScroll;
          const nextCatalog = document.getElementById("catalog-list");
          if (nextCatalog && prevCatalogScroll > 0) nextCatalog.scrollTop = prevCatalogScroll;
        }
      }

      window.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          if (!state.initialized) return;
          e.preventDefault();
          if (state.saving) return;
          const errors = validateDraftConfig();
          if (errors.length) {
            setBanner({ type: "error", text: errors[0] });
            render();
            return;
          }
          if (isDirty()) {
            handleSaveConfig();
          }
        }
      });

      window.addEventListener("beforeunload", (e) => {
        if (state.initialized && isDirty() && !state.saving) {
          e.preventDefault();
          e.returnValue = "";
          return "";
        }
        clearBannerTimer();
        closeEventSource();
      });

      window.addEventListener("pagehide", () => {
        clearBannerTimer();
        closeEventSource();
      });

      connectSse();
      loadInitialState();`;
