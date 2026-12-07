export const UI_APP_VIEWS_SCRIPT = `      function renderWelcome() {
        return (
          '<div class="center-screen">' +
          '<div class="welcome-card">' +
          '<div class="brand-row">' +
          '<div class="brand-title"><img class="brand-logo" src="/favicon.png" alt="OpenBaton" />' + escapeHtml(t("brandCenter")) + "</div>" +
          '<span class="version-pill mono">v' + escapeHtml(state.version) + "</span>" +
          "</div>" +
          '<h1 class="welcome-title">' + escapeHtml(t("welcomeTitle")) + "</h1>" +
          '<p class="welcome-desc">' +
          escapeHtml(t("welcomeDesc", { dir: state.homeDir || "~/.baton" })) +
          "</p>" +
          '<ul class="welcome-list">' +
          "<li>" + escapeHtml(t("welcomeItem1")) + "</li>" +
          "<li>" + escapeHtml(t("welcomeItem2", { path: state.configPath || "~/.baton/config.toml" })) + "</li>" +
          "<li>" + escapeHtml(t("welcomeItem3")) + "</li>" +
          "</ul>" +
          (state.initError
            ? '<div class="notice error" style="margin-bottom:14px">' + escapeHtml(state.initError) + "</div>"
            : "") +
          '<button id="btn-init" class="btn btn-primary" ' +
          (state.initializing ? "disabled" : "") +
          ">" +
          escapeHtml(state.initializing ? t("initializing") : t("initBaton")) +
          "</button>" +
          "</div>" +
          "</div>"
        );
      }

      function renderSidebar() {
        const adapters = state.adapters;
        const cfg = state.draftConfig;
        const sseInfo = getSseStatusPresentation(state.sseStatus);
        const sseLabel = sseInfo.label;
        const sseDot = sseInfo.dot;

        const cliItems = adapters
          .map((adapter) => {
            const profile = cfg.cli[adapter.id] || normalizeCliProfile({});
            const isActive = state.activeTab === adapter.id;
            const proxyMode = profile.proxy?.mode || "inherit";
            const proxyBadge =
              proxyMode === "custom"
                ? '<span class="badge custom">' + escapeHtml(t("badgeCustomProxy")) + "</span>"
                : proxyMode === "direct"
                  ? '<span class="badge direct">' + escapeHtml(t("badgeDirect")) + "</span>"
                  : "";
            const label = adapter.display_name || adapter.id;
            return (
              '<button class="nav-item ' +
              (isActive ? "active" : "") +
              '" data-nav="' +
              escapeHtml(adapter.id) +
              '">' +
              '<span class="nav-item-main">' +
              '<span class="dot ' +
              (profile.enabled ? "on" : "") +
              '" title="' +
              escapeHtml(profile.enabled ? t("enabled") : t("disabled")) +
              '"></span>' +
              '<span class="nav-item-label">' +
              escapeHtml(label) +
              "</span>" +
              "</span>" +
              '<span class="nav-badges">' +
              proxyBadge +
              "</span>" +
              "</button>"
            );
          })
          .join("");

        const insightsActive = state.activeTab === "__insights__";
        const settingsActive = state.activeTab === "__settings__";
        const globalEnabledBadge = cfg.proxy?.enabled
          ? '<span class="badge enabled">Proxy</span>'
          : "";

        return (
          '<aside class="sidebar">' +
          '<div class="sidebar-brand">' +
          '<div class="brand-row">' +
          '<div class="brand-title"><img class="brand-logo" src="/favicon.png" alt="OpenBaton" />OpenBaton</div>' +
          '<span class="version-pill mono">v' + escapeHtml(state.version) + "</span>" +
          "</div>" +
          '<div class="brand-meta">' +
          '<span class="sse-status" id="sse-status"><span class="dot ' + sseDot + '"></span>' + escapeHtml(sseLabel) + "</span>" +
          "</div>" +
          "</div>" +
          '<div class="sidebar-scroll">' +
          '<div class="nav-section-label">' + escapeHtml(t("navOverviewSection")) + "</div>" +
          '<button class="nav-item ' +
          (insightsActive ? "active" : "") +
          '" data-nav="__insights__">' +
          '<span class="nav-item-main">' +
          '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" style="flex-shrink:0">' +
          '<rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor" opacity="0.65"></rect>' +
          '<rect x="6.5" y="5" width="3" height="9" rx="1" fill="currentColor" opacity="0.85"></rect>' +
          '<rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor"></rect>' +
          "</svg>" +
          '<span class="nav-item-label">' + escapeHtml(t("navInsights")) + "</span>" +
          "</span>" +
          "</button>" +
          '<div class="nav-section-label" style="margin-top:12px">' + escapeHtml(t("navCliSection")) + "</div>" +
          (cliItems || '<div class="field-hint" style="padding:6px 8px">' + escapeHtml(t("navNoCli")) + "</div>") +
          '<div class="nav-section-label" style="margin-top:12px">' + escapeHtml(t("navSystemSection")) + "</div>" +
          '<button class="nav-item ' +
          (settingsActive ? "active" : "") +
          '" data-nav="__settings__">' +
          '<span class="nav-item-main">' +
          '<span class="nav-item-label">' + escapeHtml(t("navSettings")) + "</span>" +
          "</span>" +
          '<span class="nav-badges">' +
          globalEnabledBadge +
          "</span>" +
          "</button>" +
          "</div>" +
          '<div class="sidebar-footer-info mono" title="' +
          escapeHtml(state.homeDir) +
          '">' +
          escapeHtml(state.homeDir || "~/.baton") +
          "</div>" +
          "</aside>"
        );
      }

      function renderSettingsView() {
        const proxy = state.draftConfig.proxy;
        const httpErr = validateProxyUrl(proxy.http_proxy, "HTTP Proxy");
        const httpsErr = validateProxyUrl(proxy.https_proxy, "HTTPS Proxy");
        const allErr = validateProxyUrl(proxy.all_proxy, "ALL Proxy");
        const missingGlobalUrl = Boolean(proxy.enabled && !hasGlobalProxyUrl(proxy));

        return (
          '<div class="content-container">' +
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h2 class="card-title">' + escapeHtml(t("settingsTitle")) + "</h2>" +
          '<div class="card-subtitle">' + escapeHtml(t("settingsSubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="pref-rows">' +
          '<div class="pref-row">' +
          '<span class="pref-row-label">' + escapeHtml(t("themeLabel")) + "</span>" +
          '<div class="theme-segmented" role="group" aria-label="' + escapeHtml(t("themeLabel")) + '">' +
          '<button type="button" class="theme-seg-btn ' + (state.theme === "system" ? "active" : "") + '" data-ui-theme="system">' +
          '<svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="2.5" width="12" height="8.5" rx="1.5"></rect><path d="M5.5 13.5h5M8 11v2.5"></path></svg>' +
          "<span>" + escapeHtml(t("themeSystem")) + "</span>" +
          "</button>" +
          '<button type="button" class="theme-seg-btn ' + (state.theme === "light" ? "active" : "") + '" data-ui-theme="light">' +
          '<svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><circle cx="8" cy="8" r="3"></circle><path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1"></path></svg>' +
          "<span>" + escapeHtml(t("themeLight")) + "</span>" +
          "</button>" +
          '<button type="button" class="theme-seg-btn ' + (state.theme === "dark" ? "active" : "") + '" data-ui-theme="dark">' +
          '<svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8Z"></path></svg>' +
          "<span>" + escapeHtml(t("themeDark")) + "</span>" +
          "</button>" +
          "</div>" +
          "</div>" +
          '<div class="pref-row">' +
          '<label class="pref-row-label" for="ui-lang-select">' + escapeHtml(t("languageLabel")) + "</label>" +
          '<div class="theme-segmented" role="group" aria-label="' + escapeHtml(t("languageLabel")) + '">' +
          '<button type="button" class="theme-seg-btn ' + (state.lang === "zh-CN" ? "active" : "") + '" data-ui-lang="zh-CN">' + escapeHtml(t("langZh")) + "</button>" +
          '<button type="button" class="theme-seg-btn ' + (state.lang === "en" ? "active" : "") + '" data-ui-lang="en">' + escapeHtml(t("langEn")) + "</button>" +
          "</div>" +
          "</div>" +
          "</div>" +
          '<div class="field-hint" style="margin-top:8px">' + escapeHtml(t("languageHint")) + "</div>" +
          "</div>" +

          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h2 class="card-title">' + escapeHtml(t("globalProxyTitle")) + "</h2>" +
          '<div class="card-subtitle">' + escapeHtml(t("globalProxySubtitle")) + "</div>" +
          "</div>" +
          '<label class="toggle">' +
          '<input type="checkbox" id="global-proxy-enabled" ' +
          (proxy.enabled ? "checked" : "") +
          " />" +
          '<span class="toggle-track"><span class="toggle-thumb"></span></span>' +
          "<span>" + escapeHtml(proxy.enabled ? t("enabled") : t("disabled")) + "</span>" +
          "</label>" +
          "</div>" +
          '<div class="notice info" style="margin-bottom:14px">' +
          '<div><strong>' + escapeHtml(t("proxyScopeLabel")) + "</strong>" + escapeHtml(t("proxyScopeBody")) + "</div>" +
          "</div>" +
          '<div id="gp-required-error" class="notice error" style="margin-bottom:12px' +
          (missingGlobalUrl ? "" : ";display:none") +
          '">' +
          (missingGlobalUrl ? escapeHtml(t("globalProxyRequiredError")) : "") +
          "</div>" +
          '<div class="form-grid">' +
          '<div class="field">' +
          '<div class="field-label-row"><label class="field-label" for="gp-http">HTTP Proxy</label></div>' +
          '<input id="gp-http" class="input mono ' + (httpErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(proxy.http_proxy) + '" />' +
          (httpErr ? '<div class="field-error">' + escapeHtml(httpErr) + "</div>" : "") +
          "</div>" +
          '<div class="field">' +
          '<div class="field-label-row">' +
          '<label class="field-label" for="gp-https">HTTPS Proxy</label>' +
          '<button type="button" class="btn btn-sm" id="gp-sync-https">' + escapeHtml(t("syncHttpHttps")) + "</button>" +
          "</div>" +
          '<input id="gp-https" class="input mono ' + (httpsErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(proxy.https_proxy) + '" />' +
          (httpsErr ? '<div class="field-error">' + escapeHtml(httpsErr) + "</div>" : "") +
          "</div>" +
          '<div class="field">' +
          '<div class="field-label-row"><label class="field-label" for="gp-all">ALL Proxy</label></div>' +
          '<input id="gp-all" class="input mono ' + (allErr ? "invalid" : "") + '" type="text" placeholder="socks5h://127.0.0.1:7891" value="' + escapeHtml(proxy.all_proxy) + '" />' +
          (allErr ? '<div class="field-error">' + escapeHtml(allErr) + "</div>" : "") +
          "</div>" +
          '<div class="field">' +
          '<div class="field-label-row"><label class="field-label" for="gp-no">NO_PROXY</label></div>' +
          '<input id="gp-no" class="input mono" type="text" placeholder="localhost,127.0.0.1,.local" value="' + escapeHtml(proxy.no_proxy) + '" />' +
          "</div>" +
          '<div class="field full">' +
          '<div class="field-hint">' + escapeHtml(t("supportedSchemes")) + "</div>" +
          "</div>" +
          "</div>" +
          "</div>" +
          "</div>"
        );
      }

      function renderGlobalProxySummary() {
        const gp = state.draftConfig.proxy;
        if (!gp.enabled) {
          return t("globalProxyDisabledSummary");
        }
        const parts = [];
        if (gp.http_proxy) parts.push("HTTP=" + gp.http_proxy);
        if (gp.https_proxy) parts.push("HTTPS=" + gp.https_proxy);
        if (gp.all_proxy) parts.push("ALL=" + gp.all_proxy);
        if (gp.no_proxy) parts.push("NO_PROXY=" + gp.no_proxy);
        return parts.length
          ? t("globalProxyInheritSummary", { parts: parts.join(" · ") })
          : t("globalProxyEmptySummary");
      }

      function renderCatalogListItems(cliId, profile, modelState, visibleModels) {
        if (modelState.loading) {
          return '<div class="catalog-empty">' + escapeHtml(t("catalogLoading")) + "</div>";
        }
        if (modelState.error && !visibleModels.length) {
          return (
            '<div class="catalog-empty">' +
            '<div style="color:var(--danger);margin-bottom:8px">' + escapeHtml(t("catalogError", { err: modelState.error })) + "</div>" +
            '<button type="button" class="btn btn-sm" id="btn-retry-catalog">' + escapeHtml(t("catalogRetry")) + "</button>" +
            "</div>"
          );
        }
        if (!visibleModels.length) {
          return (
            '<div class="catalog-empty">' +
            '<div style="margin-bottom:8px">' + escapeHtml(t("catalogEmpty")) + "</div>" +
            '<button type="button" class="btn btn-sm" id="btn-retry-catalog">' + escapeHtml(t("catalogFetchNow")) + "</button>" +
            "</div>"
          );
        }
        const query = trimStr(state.catalogSearchByCli[cliId] || "").toLowerCase();
        const filtered = query
          ? visibleModels.filter((m) => {
              const idText = String(m.id || "").toLowerCase();
              const nameText = String(m.display_name || "").toLowerCase();
              return idText.includes(query) || nameText.includes(query);
            })
          : visibleModels;

        if (!filtered.length) {
          return '<div class="catalog-empty">' + escapeHtml(t("catalogNoMatch", { query })) + "</div>";
        }

        return filtered
          .map((model) => {
            const displayName =
              model.display_name && model.display_name !== model.id ? model.display_name : "";
            const pillsHtml = POOLS.map((pool) => {
              const added = Array.isArray(profile[pool.key]) && profile[pool.key].includes(model.id);
              const shortLabel = t(pool.shortKey);
              return (
                '<button type="button" class="pool-quick-pill ' +
                (added ? "added" : "") +
                '" data-catalog-toggle-pool="' +
                pool.key +
                '" data-model-id="' +
                escapeHtml(model.id) +
                '" title="' +
                escapeHtml(added ? t("catalogRemoveTitle", { pool: pool.title }) : t("catalogAddTitle", { pool: pool.title })) +
                '">' +
                (added ? "✓ " : "+ ") +
                escapeHtml(shortLabel) +
                "</button>"
              );
            }).join("");

            return (
              '<div class="catalog-item" draggable="true" data-catalog-model="' +
              escapeHtml(model.id) +
              '">' +
              '<div class="catalog-item-top">' +
              '<span class="drag-handle" title="' + escapeHtml(t("catalogDragHint")) + '">⋮⋮</span>' +
              '<div class="model-name-wrap">' +
              '<span class="model-id">' + escapeHtml(model.id) + "</span>" +
              (displayName ? '<span class="model-display">' + escapeHtml(displayName) + "</span>" : "") +
              "</div>" +
              "</div>" +
              '<div class="catalog-item-pills">' + pillsHtml + "</div>" +
              "</div>"
            );
          })
          .join("");
      }

      function renderCatalogPane(cliId, profile, modelState, visibleModels) {
        const query = state.catalogSearchByCli[cliId] || "";
        return (
          '<div class="catalog-pane">' +
          '<div class="catalog-pane-header">' +
          '<div class="catalog-pane-title">' + escapeHtml(t("catalogTitle")) + ' <span class="badge">' + visibleModels.length + "</span></div>" +
          '<button type="button" class="btn btn-sm" id="btn-catalog-refresh" ' +
          (modelState.loading ? "disabled" : "") +
          ">" +
          escapeHtml(modelState.loading ? t("catalogRefreshing") : t("catalogRefresh")) +
          "</button>" +
          "</div>" +
          '<input id="catalog-search" type="text" class="input catalog-search" placeholder="' + escapeHtml(t("catalogSearchPlaceholder")) + '" value="' +
          escapeHtml(query) +
          '" />' +
          '<div class="catalog-list" id="catalog-list">' +
          renderCatalogListItems(cliId, profile, modelState, visibleModels) +
          "</div>" +
          "</div>"
        );
      }

      function isMaxSubagentsInvalid(maxVal) {
        return (
          maxVal !== "" &&
          (!Number.isInteger(Number(maxVal)) || Number(maxVal) < 1 || Number(maxVal) > 20)
        );
      }

      function renderPoolBox(cliId, pool, profile, allModels, catalogLoaded) {
        const selectedIds = profile[pool.key] || [];
        const modelMap = new Map(allModels.map((m) => [m.id, m]));

        const itemsHtml = selectedIds.length
          ? '<div class="pool-list">' +
            selectedIds
              .map((modelId, index) => {
                const info = modelMap.get(modelId);
                const displayName =
                  info && info.display_name && info.display_name !== modelId
                    ? info.display_name
                    : "";
                const missingInCatalog = catalogLoaded && !info;
                return (
                  '<div class="pool-item" draggable="true" data-pool="' +
                  pool.key +
                  '" data-index="' +
                  index +
                  '" data-model-id="' +
                  escapeHtml(modelId) +
                  '">' +
                  '<div class="pool-item-left">' +
                  '<span class="drag-handle" title="' + escapeHtml(t("poolDragHint")) + '">⋮⋮</span>' +
                  '<span class="priority-rank mono">#' + (index + 1) + "</span>" +
                  '<div class="model-name-wrap">' +
                  '<span class="model-id">' + escapeHtml(modelId) + "</span>" +
                  (displayName
                    ? '<span class="model-display">' + escapeHtml(displayName) + "</span>"
                    : "") +
                  (missingInCatalog
                    ? '<span class="badge warn" title="' + escapeHtml(t("poolMissingTitle")) + '">' + escapeHtml(t("poolMissingBadge")) + "</span>"
                    : "") +
                  "</div>" +
                  "</div>" +
                  '<div class="pool-item-actions">' +
                  '<button type="button" class="btn btn-icon" data-pool-up="' + pool.key + '" data-index="' + index + '" ' + (index === 0 ? "disabled" : "") + ' title="' + escapeHtml(t("moveUp")) + '">↑</button>' +
                  '<button type="button" class="btn btn-icon" data-pool-down="' + pool.key + '" data-index="' + index + '" ' + (index === selectedIds.length - 1 ? "disabled" : "") + ' title="' + escapeHtml(t("moveDown")) + '">↓</button>' +
                  '<button type="button" class="btn btn-icon btn-danger" data-pool-remove="' + pool.key + '" data-index="' + index + '" title="' + escapeHtml(t("remove")) + '">×</button>' +
                  "</div>" +
                  "</div>"
                );
              })
              .join("") +
            "</div>"
          : '<div class="pool-empty">' + escapeHtml(t("poolEmpty", { short: t(pool.shortKey) })) + "</div>";

        return (
          '<div class="pool-box" data-drop-pool="' + pool.key + '">' +
          '<div class="pool-header">' +
          "<div>" +
          '<div class="pool-title"><span class="mono">' + pool.title + '</span><span class="badge">' + escapeHtml(t("poolCount", { count: selectedIds.length })) + "</span></div>" +
          '<div class="pool-desc">' + escapeHtml(t(pool.descKey)) + "</div>" +
          "</div>" +
          "</div>" +
          itemsHtml +
          "</div>"
        );
      }

      function renderCliView(adapter) {
        const cliId = adapter.id;
        const profile = state.draftConfig.cli[cliId] || normalizeCliProfile({});
        const modelState = state.modelsByCli[cliId] || { loading: false, models: [], error: null };
        const allModels = Array.isArray(modelState.models) ? modelState.models.filter(Boolean) : [];
        const visibleModels = allModels.filter((m) => !m.hidden);
        const probe = state.probeByCli[cliId] || { status: "idle" };
        const probeRunning = probe.status === "running";

        const maxVal = profile.max_concurrent_subagents;
        const maxInvalid = isMaxSubagentsInvalid(maxVal);

        const cliProxy = profile.proxy || { mode: "inherit" };
        const cliHttpErr = cliProxy.mode === "custom" ? validateProxyUrl(cliProxy.http_proxy, "HTTP Proxy") : null;
        const cliHttpsErr = cliProxy.mode === "custom" ? validateProxyUrl(cliProxy.https_proxy, "HTTPS Proxy") : null;
        const cliAllErr = cliProxy.mode === "custom" ? validateProxyUrl(cliProxy.all_proxy, "ALL Proxy") : null;

        return (
          '<div class="content-container">' +
          // Header Card
          '<div class="card">' +
          '<div class="card-header" style="margin-bottom:0">' +
          "<div>" +
          '<h2 class="card-title">' +
          escapeHtml(adapter.display_name || cliId) +
          '<span class="version-pill mono">' + escapeHtml(cliId) + "</span>" +
          (modelState.version
            ? '<span class="version-pill mono">CLI ' + escapeHtml(modelState.version) + "</span>"
            : "") +
          "</h2>" +
          '<div class="card-subtitle">' +
          escapeHtml(
            modelState.fetchedAt
              ? t("cliLoadedModels", { count: visibleModels.length, time: formatFetchedAt(modelState.fetchedAt) })
              : t("cliClickRefresh"),
          ) +
          "</div>" +
          "</div>" +
          '<div class="header-actions">' +
          '<button type="button" class="btn" id="btn-refresh-models" ' +
          (modelState.loading ? "disabled" : "") +
          ">" +
          escapeHtml(modelState.loading ? t("refreshingModels") : t("refreshModels")) +
          "</button>" +
          '<label class="toggle">' +
          '<input type="checkbox" id="cli-enabled" ' + (profile.enabled ? "checked" : "") + " />" +
          '<span class="toggle-track"><span class="toggle-thumb"></span></span>' +
          "<span>" + escapeHtml(profile.enabled ? t("enabled") : t("disabled")) + "</span>" +
          "</label>" +
          "</div>" +
          "</div>" +
          (modelState.error
            ? '<div class="notice error" style="margin-top:12px">' + escapeHtml(t("modelDiscoverFailed", { err: modelState.error })) + "</div>"
            : "") +
          "</div>" +

          // Concurrency Card
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("capacityTitle")) + ' <span class="badge mono">max_concurrent_subagents</span></h3>' +
          '<div class="card-subtitle">' + escapeHtml(t("capacitySubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="capacity-row">' +
          '<input id="cli-max-subagents" type="number" min="1" max="20" step="1" class="input capacity-input mono ' +
          (maxInvalid ? "invalid" : "") +
          '" placeholder="3" value="' +
          escapeHtml(maxVal === "" ? "" : String(maxVal)) +
          '" />' +
          (adapter.supports_subagent_test
            ? probeRunning
              ? '<button type="button" class="btn btn-danger" id="btn-cancel-probe">' + escapeHtml(t("cancelProbe")) + "</button>"
              : '<button type="button" class="btn" id="btn-start-probe">' + escapeHtml(t("startProbe")) + "</button>"
            : '<span class="field-hint">' + escapeHtml(t("probeUnsupported")) + "</span>") +
          "</div>" +
          '<div id="cli-max-subagents-error" class="field-error" style="margin-top:6px' +
          (maxInvalid ? "" : ";display:none") +
          '">' +
          (maxInvalid ? escapeHtml(t("maxSubagentsError")) : "") +
          "</div>" +
          (probe.status !== "idle" && probe.message
            ? '<div class="notice ' +
              (probe.status === "completed"
                ? "success"
                : probe.status === "failed"
                  ? "error"
                  : probe.status === "cancelled"
                    ? "warning"
                    : "info") +
              '" style="margin-top:10px">' +
              escapeHtml(probe.message) +
              "</div>"
            : "") +
          "</div>" +

          // Work mode model pools
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("workModePoolsTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("workModePoolsSubtitle")) + "</div>" +
          "</div>" +
          "</div>" +
          '<div class="model-workbench">' +
          renderCatalogPane(cliId, profile, modelState, visibleModels) +
          '<div class="pools-stack">' +
          POOLS.map((pool) => renderPoolBox(cliId, pool, profile, allModels, Boolean(modelState.fetchedAt))).join("") +
          "</div>" +
          "</div>" +
          "</div>" +

          // Per-CLI Proxy Card
          '<div class="card">' +
          '<div class="card-header">' +
          "<div>" +
          '<h3 class="card-title">' + escapeHtml(t("cliProxyTitle")) + "</h3>" +
          '<div class="card-subtitle">' + escapeHtml(t("cliProxySubtitle")) + "</div>" +
          "</div>" +
          '<button type="button" class="btn btn-sm" id="btn-test-proxy-refresh" ' +
          (modelState.loading ? "disabled" : "") +
          ">" +
          escapeHtml(modelState.loading ? t("testProxyRefreshing") : t("testProxyRefresh")) +
          "</button>" +
          "</div>" +
          '<div style="margin-bottom:12px">' +
          '<div class="segmented" role="radiogroup" aria-label="' + escapeHtml(t("cliProxyTitle")) + '">' +
          '<button type="button" data-cli-proxy-mode="inherit" class="' + (cliProxy.mode === "inherit" ? "active" : "") + '">' + escapeHtml(t("proxyModeInherit")) + "</button>" +
          '<button type="button" data-cli-proxy-mode="custom" class="' + (cliProxy.mode === "custom" ? "active" : "") + '">' + escapeHtml(t("proxyModeCustom")) + "</button>" +
          '<button type="button" data-cli-proxy-mode="direct" class="' + (cliProxy.mode === "direct" ? "active" : "") + '">' + escapeHtml(t("proxyModeDirect")) + "</button>" +
          "</div>" +
          "</div>" +
          (cliProxy.mode === "inherit"
            ? '<div class="notice">' + escapeHtml(renderGlobalProxySummary()) + "</div>"
            : cliProxy.mode === "direct"
              ? '<div class="notice warning">' + escapeHtml(t("proxyDirectNotice")) + "</div>"
              : '<div class="form-grid">' +
                '<div class="field">' +
                '<label class="field-label" for="cp-http">HTTP Proxy</label>' +
                '<input id="cp-http" class="input mono ' + (cliHttpErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(cliProxy.http_proxy || "") + '" />' +
                (cliHttpErr ? '<div class="field-error">' + escapeHtml(cliHttpErr) + "</div>" : "") +
                "</div>" +
                '<div class="field">' +
                '<div class="field-label-row">' +
                '<label class="field-label" for="cp-https">HTTPS Proxy</label>' +
                '<button type="button" class="btn btn-sm" id="cp-sync-https">' + escapeHtml(t("syncHttpHttps")) + "</button>" +
                "</div>" +
                '<input id="cp-https" class="input mono ' + (cliHttpsErr ? "invalid" : "") + '" type="text" placeholder="http://127.0.0.1:7890" value="' + escapeHtml(cliProxy.https_proxy || "") + '" />' +
                (cliHttpsErr ? '<div class="field-error">' + escapeHtml(cliHttpsErr) + "</div>" : "") +
                "</div>" +
                '<div class="field">' +
                '<label class="field-label" for="cp-all">ALL Proxy</label>' +
                '<input id="cp-all" class="input mono ' + (cliAllErr ? "invalid" : "") + '" type="text" placeholder="socks5h://127.0.0.1:7891" value="' + escapeHtml(cliProxy.all_proxy || "") + '" />' +
                (cliAllErr ? '<div class="field-error">' + escapeHtml(cliAllErr) + "</div>" : "") +
                "</div>" +
                '<div class="field">' +
                '<label class="field-label" for="cp-no">NO_PROXY</label>' +
                '<input id="cp-no" class="input mono" type="text" placeholder="localhost,127.0.0.1,.local" value="' + escapeHtml(cliProxy.no_proxy || "") + '" />' +
                "</div>" +
                "</div>") +
          "</div>" +
          "</div>"
        );
      }

      function renderFooter() {
        const dirty = isDirty();
        const errors = validateDraftConfig();
        return (
          '<footer class="sticky-footer">' +
          '<div class="footer-status">' +
          (dirty
            ? '<span class="dot warn"></span><strong style="color:var(--warning)">' + escapeHtml(t("dirtyWarning")) + "</strong>"
            : '<span class="dot on"></span><span style="color:var(--text-secondary)">' + escapeHtml(t("allSaved")) + "</span>") +
          (state.configPath
            ? '<span class="footer-path mono" title="' + escapeHtml(state.configPath) + '">' + escapeHtml(state.configPath) + "</span>"
            : "") +
          "</div>" +
          '<div class="footer-actions">' +
          '<button type="button" class="btn" id="btn-reset" ' + (!dirty || state.saving ? "disabled" : "") + ">" + escapeHtml(t("reset")) + "</button>" +
          '<button type="button" class="btn btn-primary" id="btn-save" ' + (!dirty || state.saving || errors.length ? "disabled" : "") + ">" +
          escapeHtml(state.saving ? t("saving") : t("saveConfig")) +
          "</button>" +
          "</div>" +
          "</footer>"
        );
      }
`;
