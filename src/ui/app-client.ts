export const UI_APP_SCRIPT_HEAD = `      function detectInitialLang() {
        if (BOOTSTRAP.lang === "zh-CN" || BOOTSTRAP.lang === "en") return BOOTSTRAP.lang;
        try {
          const saved = window.localStorage.getItem(LANG_STORAGE_KEY);
          if (saved === "zh-CN" || saved === "en") return saved;
        } catch {
          // ignore storage access errors
        }
        const navLang = String(navigator.language || "").toLowerCase();
        return navLang.startsWith("zh") ? "zh-CN" : "en";
      }

      function t(key, vars) {
        const dict = I18N[state.lang] || I18N["zh-CN"];
        let text = dict[key] ?? I18N["zh-CN"][key] ?? key;
        if (vars) {
          for (const [k, v] of Object.entries(vars)) {
            text = text.replaceAll("{" + k + "}", String(v ?? ""));
          }
        }
        return text;
      }

      function setLanguage(nextLang) {
        if (nextLang !== "zh-CN" && nextLang !== "en") return;
        state.lang = nextLang;
        try {
          window.localStorage.setItem(LANG_STORAGE_KEY, nextLang);
        } catch {
          // ignore storage access errors
        }
        document.documentElement.lang = nextLang;
        document.title = t("pageTitle", { version: state.version });
        render();
        apiFetch("/api/ui-prefs", {
          method: "PUT",
          body: JSON.stringify({ lang: nextLang }),
        }).catch(() => {
          // best-effort persistence
        });
      }

      const THEME_STORAGE_KEY = "openbaton.ui.theme";
      const ACTIVE_TAB_STORAGE_KEY = "openbaton.ui.activeTab";
      const ALLOWED_REFRESH_SECS = [0, 15, 30, 60, 300];
      const ALLOWED_PAGE_SIZES = [5, 10, 20, 50];

      function detectInitialActiveTab() {
        if (typeof BOOTSTRAP.activeTab === "string" && BOOTSTRAP.activeTab.trim()) {
          return BOOTSTRAP.activeTab.trim();
        }
        try {
          const saved = window.localStorage.getItem(ACTIVE_TAB_STORAGE_KEY);
          if (saved && saved.trim()) return saved.trim();
        } catch {
          // ignore
        }
        return null;
      }

      function persistActiveTab(nextTab) {
        if (!nextTab || typeof nextTab !== "string") return;
        try {
          window.localStorage.setItem(ACTIVE_TAB_STORAGE_KEY, nextTab);
        } catch {
          // ignore
        }
        apiFetch("/api/ui-prefs", {
          method: "PUT",
          body: JSON.stringify({ lastActiveTab: nextTab }),
        }).catch(() => {});
      }

      function detectInitialTheme() {
        if (BOOTSTRAP.theme === "light" || BOOTSTRAP.theme === "dark" || BOOTSTRAP.theme === "system") {
          return BOOTSTRAP.theme;
        }
        try {
          const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
          if (saved === "light" || saved === "dark" || saved === "system") return saved;
        } catch {
          // ignore
        }
        return "system";
      }

      function detectInitialRefreshSec() {
        const val = Number(BOOTSTRAP.insightsRefreshSec);
        return ALLOWED_REFRESH_SECS.includes(val) ? val : 0;
      }

      function detectInitialPageSize() {
        const val = Number(BOOTSTRAP.insightsPageSize);
        return ALLOWED_PAGE_SIZES.includes(val) ? val : 10;
      }

      function applyThemeToDom(theme) {
        const safe = theme === "light" || theme === "dark" ? theme : "system";
        if (typeof document.documentElement?.setAttribute === "function") {
          document.documentElement.setAttribute("data-theme", safe);
        }
        try {
          window.webkit?.messageHandlers?.openbatonTheme?.postMessage(safe);
        } catch {
          // ignore outside macOS WKWebView
        }
      }

      function setTheme(nextTheme) {
        if (nextTheme !== "system" && nextTheme !== "light" && nextTheme !== "dark") return;
        state.theme = nextTheme;
        applyThemeToDom(nextTheme);
        try {
          window.localStorage.setItem(THEME_STORAGE_KEY, nextTheme);
        } catch {
          // ignore
        }
        render();
        apiFetch("/api/ui-prefs", {
          method: "PUT",
          body: JSON.stringify({ theme: nextTheme }),
        }).catch(() => {});
      }

      let insightsRefreshTimer = null;
      function syncInsightsAutoRefreshTimer() {
        if (insightsRefreshTimer !== null) {
          clearInterval(insightsRefreshTimer);
          insightsRefreshTimer = null;
        }
        const sec = Number(state.insights.refreshSec || 0);
        if (state.initialized && state.activeTab === "__insights__" && sec > 0) {
          insightsRefreshTimer = setInterval(() => {
            if (state.activeTab === "__insights__" && !state.insights.loading && document.visibilityState !== "hidden") {
              fetchInsights(true, true);
            }
          }, sec * 1000);
        }
      }

      function setInsightsRefreshSec(nextSec) {
        const num = Number(nextSec);
        if (!ALLOWED_REFRESH_SECS.includes(num)) return;
        state.insights.refreshSec = num;
        syncInsightsAutoRefreshTimer();
        render();
        apiFetch("/api/ui-prefs", {
          method: "PUT",
          body: JSON.stringify({ insightsRefreshSec: num }),
        }).catch(() => {});
      }

      function setInsightsPageSize(nextSize) {
        const num = Number(nextSize);
        if (!ALLOWED_PAGE_SIZES.includes(num)) return;
        state.insights.pageSize = num;
        state.insights.page = 1;
        render();
        apiFetch("/api/ui-prefs", {
          method: "PUT",
          body: JSON.stringify({ insightsPageSize: num }),
        }).catch(() => {});
      }

      const POOLS = [
        { key: "execution_models", title: "execution", descKey: "poolExecDesc", shortKey: "poolExecShort" },
        { key: "implementation_models", title: "implementation", descKey: "poolImplDesc", shortKey: "poolImplShort" },
        { key: "investigation_models", title: "investigation", descKey: "poolInvDesc", shortKey: "poolInvShort" },
        { key: "review_models", title: "review", descKey: "poolReviewDesc", shortKey: "poolReviewShort" },
      ];
      const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks4:", "socks5:", "socks5h:"];

      const state = {
        lang: detectInitialLang(),
        theme: detectInitialTheme(),
        loading: true,
        initializing: false,
        saving: false,
        loadError: null,
        initError: null,
        banner: null,
        initialized: false,
        version: BOOTSTRAP.version || "",
        homeDir: "",
        configPath: "",
        adapters: [],
        savedConfig: null,
        draftConfig: null,
        activeTab: detectInitialActiveTab(), // "__insights__", adapter id, or "__settings__"
        sseStatus: "connecting", // connecting | open | error | closed
        modelsByCli: {}, // { [cli]: { loading, version, models, error, fetchedAt } }
        probeByCli: {}, // { [cli]: { status, message, capacity, ceiling_reached } }
        catalogSearchByCli: {}, // { [cli]: query }
        dragSource: null, // { type: "catalog", cli, modelId } | { type: "pool", cli, poolKey, index, modelId }
        insights: {
          range: "7d",
          host: "all",
          distMode: "model", // "model" | "tier" | "mode"
          modelViewType: "line", // "line" | "list"
          distExpanded: false,
          trendMetric: "tokens", // "dispatches" | "tokens"
          trendChartType: "line", // "line" | "bar"
          refreshSec: detectInitialRefreshSec(),
          pageSize: detectInitialPageSize(),
          page: 1,
          loading: false,
          error: null,
          report: null,
          cache: {},
          lastKey: null,
          expandedRuns: {},
        },
      };

      let eventSource = null;
      applyThemeToDom(state.theme);
      const BANNER_AUTO_DISMISS_MS = 3800;
      let bannerDismissTimer = null;
      let lastRenderedTab = null;

      function clearBannerTimer() {
        if (bannerDismissTimer !== null) {
          clearTimeout(bannerDismissTimer);
          bannerDismissTimer = null;
        }
      }

      function dismissBanner() {
        clearBannerTimer();
        state.banner = null;
        const bannerEl = document.getElementById("workspace-banner");
        if (bannerEl) {
          bannerEl.remove();
        } else {
          render();
        }
      }

      function setBanner(banner) {
        clearBannerTimer();
        state.banner = banner || null;
        if (state.banner && (state.banner.type === "success" || state.banner.type === "info")) {
          const expectedBanner = state.banner;
          bannerDismissTimer = setTimeout(() => {
            bannerDismissTimer = null;
            if (state.banner === expectedBanner) {
              dismissBanner();
            }
          }, BANNER_AUTO_DISMISS_MS);
        }
      }

      function clearBanner() {
        clearBannerTimer();
        state.banner = null;
      }

      function escapeHtml(value) {
        return String(value == null ? "" : value)
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;");
      }

      function deepClone(value) {
        return JSON.parse(JSON.stringify(value));
      }

      function trimStr(value) {
        return typeof value === "string" ? value.trim() : "";
      }

      function validateProxyUrl(value, label) {
        const trimmed = trimStr(value);
        if (!trimmed) return null;
        if (/[\\r\\n\\s]/.test(trimmed)) {
          return label + " 不能包含空白字符或换行符";
        }
        const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\\/\\//.exec(trimmed);
        if (!schemeMatch) {
          return label + " 格式无效（需包含协议，例如 http://127.0.0.1:7890）";
        }
        const scheme = schemeMatch[1].toLowerCase() + ":";
        if (!ALLOWED_PROXY_SCHEMES.includes(scheme)) {
          return label + " 协议不支持（仅支持 http://, https://, socks4://, socks5://, socks5h://）";
        }
        let parsed;
        try {
          parsed = new URL(trimmed);
        } catch {
          return label + " 格式无效（需包含协议，例如 http://127.0.0.1:7890）";
        }
        if (!parsed.hostname) {
          return label + " 缺少主机名";
        }
        if (parsed.hash) {
          return label + " 不能包含 # 片段（若密码含 # 请编码为 %23）";
        }
        return null;
      }

      function normalizeProxyFields(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        return {
          http_proxy: trimStr(src.http_proxy),
          https_proxy: trimStr(src.https_proxy),
          all_proxy: trimStr(src.all_proxy),
          no_proxy: trimStr(src.no_proxy),
        };
      }

      function normalizeCliProxy(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        const mode = src.mode === "custom" || src.mode === "direct" ? src.mode : "inherit";
        return {
          mode,
          ...normalizeProxyFields(src),
        };
      }

      function normalizeCliProfile(raw) {
        const src = raw && typeof raw === "object" ? raw : {};
        const unique = (arr) =>
          Array.isArray(arr)
            ? Array.from(new Set(arr.map((v) => trimStr(v)).filter(Boolean)))
            : [];
        const rawMax = src.max_concurrent_subagents;
        const maxSubagents =
          typeof rawMax === "number" && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 20
            ? rawMax
            : "";
        return {
          enabled: src.enabled === true,
          max_concurrent_subagents: maxSubagents,
          execution_models: unique(src.execution_models),
          implementation_models: unique(src.implementation_models),
          investigation_models: unique(src.investigation_models),
          review_models: unique(src.review_models),
          proxy: normalizeCliProxy(src.proxy),
        };
      }

      function normalizeConfigForUi(raw, adapters) {
        const src = raw && typeof raw === "object" ? raw : {};
        const rawProxy = src.proxy && typeof src.proxy === "object" ? src.proxy : {};
        const cli = {};
        const rawCli = src.cli && typeof src.cli === "object" ? src.cli : {};
        for (const key of Object.keys(rawCli)) {
          cli[key] = normalizeCliProfile(rawCli[key]);
        }
        for (const adapter of adapters || []) {
          if (!cli[adapter.id]) {
            cli[adapter.id] = normalizeCliProfile({});
          }
        }
        return {
          schema_version: typeof src.schema_version === "number" ? src.schema_version : 4,
          proxy: {
            enabled: rawProxy.enabled === true,
            ...normalizeProxyFields(rawProxy),
          },
          cli,
        };
      }

      function serializeProxyDraft(proxy) {
        const out = { enabled: proxy.enabled === true };
        for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
          const v = trimStr(proxy[key]);
          if (v) out[key] = v;
        }
        return out;
      }

      function serializeCliProxyDraft(cliProxy) {
        const mode = cliProxy?.mode || "inherit";
        if (mode !== "custom") {
          return { mode };
        }
        const out = { mode: "custom" };
        for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"]) {
          const v = trimStr(cliProxy[key]);
          if (v) out[key] = v;
        }
        return out;
      }

      function serializeConfigForSave(uiConfig) {
        const out = {
          schema_version: uiConfig.schema_version || 4,
          cli: {},
        };
        const globalProxy = serializeProxyDraft(uiConfig.proxy || {});
        const hasGlobalValues =
          globalProxy.enabled ||
          globalProxy.http_proxy ||
          globalProxy.https_proxy ||
          globalProxy.all_proxy ||
          globalProxy.no_proxy;
        if (hasGlobalValues) {
          out.proxy = globalProxy;
        }
        for (const [id, profile] of Object.entries(uiConfig.cli || {})) {
          const entry = { enabled: profile.enabled === true };
          const maxVal = Number(profile.max_concurrent_subagents);
          if (profile.max_concurrent_subagents !== "" && Number.isInteger(maxVal)) {
            entry.max_concurrent_subagents = maxVal;
          }
          if (profile.execution_models.length) {
            entry.execution_models = [...profile.execution_models];
          }
          if (profile.implementation_models.length) {
            entry.implementation_models = [...profile.implementation_models];
          }
          if (profile.investigation_models.length) {
            entry.investigation_models = [...profile.investigation_models];
          }
          if (profile.review_models.length) {
            entry.review_models = [...profile.review_models];
          }
          const cliProxy = serializeCliProxyDraft(profile.proxy);
          if (cliProxy.mode !== "inherit") {
            entry.proxy = cliProxy;
          }
          const hasMeaningfulContent =
            entry.enabled ||
            entry.max_concurrent_subagents !== undefined ||
            entry.execution_models ||
            entry.implementation_models ||
            entry.investigation_models ||
            entry.review_models ||
            entry.proxy;
          if (hasMeaningfulContent) {
            out.cli[id] = entry;
          }
        }
        return out;
      }

      function isDirty() {
        if (!state.savedConfig || !state.draftConfig) return false;
        if (
          JSON.stringify(serializeConfigForSave(state.draftConfig)) !==
          JSON.stringify(serializeConfigForSave(state.savedConfig))
        ) {
          return true;
        }
        const draftCli = state.draftConfig.cli || {};
        const savedCli = state.savedConfig.cli || {};
        for (const cliId of new Set([...Object.keys(draftCli), ...Object.keys(savedCli)])) {
          const dMax = draftCli[cliId]?.max_concurrent_subagents ?? "";
          const sMax = savedCli[cliId]?.max_concurrent_subagents ?? "";
          if (String(dMax) !== String(sMax)) {
            return true;
          }
        }
        return false;
      }

      function hasGlobalProxyUrl(proxy) {
        if (!proxy) return false;
        return Boolean(
          trimStr(proxy.http_proxy) ||
            trimStr(proxy.https_proxy) ||
            trimStr(proxy.all_proxy),
        );
      }

      function validateDraftConfig() {
        const errors = [];
        const cfg = state.draftConfig;
        if (!cfg) return errors;
        if (cfg.proxy?.enabled && !hasGlobalProxyUrl(cfg.proxy)) {
          errors.push(t("globalProxyRequiredError"));
        }
        for (const [key, label] of [
          ["http_proxy", "全局 HTTP Proxy"],
          ["https_proxy", "全局 HTTPS Proxy"],
          ["all_proxy", "全局 ALL Proxy"],
        ]) {
          const err = validateProxyUrl(cfg.proxy[key], label);
          if (err) errors.push(err);
        }
        for (const [cliId, profile] of Object.entries(cfg.cli || {})) {
          if (profile.max_concurrent_subagents !== "") {
            const n = Number(profile.max_concurrent_subagents);
            if (!Number.isInteger(n) || n < 1 || n > 20) {
              errors.push(cliId + " 的 max_concurrent_subagents 必须为 1–20 的整数");
            }
          }
          if (profile.proxy?.mode === "custom") {
            for (const [key, label] of [
              ["http_proxy", cliId + " HTTP Proxy"],
              ["https_proxy", cliId + " HTTPS Proxy"],
              ["all_proxy", cliId + " ALL Proxy"],
            ]) {
              const err = validateProxyUrl(profile.proxy[key], label);
              if (err) errors.push(err);
            }
          }
        }
        return errors;
      }

      async function apiFetch(path, options = {}) {
        const headers = new Headers(options.headers || {});
        headers.set("X-Baton-Token", TOKEN);
        if (options.body !== undefined && !headers.has("Content-Type")) {
          headers.set("Content-Type", "application/json");
        }
        const response = await fetch(path, { ...options, headers });
        const text = await response.text();
        let data = {};
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = { error: text };
          }
        }
        if (!response.ok) {
          const message =
            data?.error?.message ||
            data?.error ||
            data?.message ||
            "请求失败 (" + response.status + ")";
          throw new Error(String(message));
        }
        return data;
      }

      function formatFetchedAt(raw) {
        if (!raw) return "";
        const d = new Date(raw);
        if (Number.isNaN(d.getTime())) return String(raw);
        const now = new Date();
        const sameDay =
          d.getFullYear() === now.getFullYear() &&
          d.getMonth() === now.getMonth() &&
          d.getDate() === now.getDate();
        if (sameDay) {
          return d.toLocaleTimeString(state.lang === "en" ? "en-US" : "zh-CN", { hour12: false });
        }
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        const hh = String(d.getHours()).padStart(2, "0");
        const mi = String(d.getMinutes()).padStart(2, "0");
        return mm + "-" + dd + " " + hh + ":" + mi;
      }

      function applyServerState(payload) {
        const next = payload && payload.state ? payload.state : payload;
        state.initialized = Boolean(next.initialized);
        if (next.uiPrefs && (next.uiPrefs.lang === "zh-CN" || next.uiPrefs.lang === "en")) {
          state.lang = next.uiPrefs.lang;
        }
        state.version = next.version || state.version;
        state.homeDir = next.homeDir || "";
        state.configPath = next.configPath || "";
        state.adapters = Array.isArray(next.adapters) ? next.adapters : [];
        if (next.modelCatalogCache && typeof next.modelCatalogCache === "object") {
          for (const [cliId, entry] of Object.entries(next.modelCatalogCache)) {
            if (!entry || !Array.isArray(entry.models) || !entry.fetchedAt) continue;
            const existing = state.modelsByCli[cliId];
            if (existing && (existing.loading || existing.fetchedAt)) continue;
            state.modelsByCli[cliId] = {
              loading: false,
              version: entry.version || null,
              models: entry.models,
              error: null,
              fetchedAt: entry.fetchedAt,
            };
          }
        }
        const normalized = normalizeConfigForUi(next.config, state.adapters);
        state.savedConfig = deepClone(normalized);
        state.draftConfig = deepClone(normalized);
        if (!state.activeTab && typeof next.uiPrefs?.lastActiveTab === "string" && next.uiPrefs.lastActiveTab.trim()) {
          state.activeTab = next.uiPrefs.lastActiveTab.trim();
        }
        if (!state.activeTab) {
          state.activeTab = state.adapters[0]?.id || "__settings__";
        } else if (
          state.activeTab !== "__settings__" &&
          state.activeTab !== "__insights__" &&
          !state.adapters.some((a) => a.id === state.activeTab)
        ) {
          state.activeTab = state.adapters[0]?.id || "__settings__";
        }
      }

      function ensureModelsLoaded(cliId) {
        if (!state.initialized || !cliId || cliId === "__settings__" || cliId === "__insights__") return;
        if (!state.adapters.some((a) => a.id === cliId)) return;
        const current = state.modelsByCli[cliId];
        if (current && (current.loading || current.fetchedAt || current.error)) return;
        handleRefreshModels(cliId);
      }

      async function fetchInsights(force, silent) {
        const key = state.insights.range + "|" + state.insights.host;
        if (!force && state.insights.cache[key]) {
          state.insights.report = state.insights.cache[key];
          state.insights.lastKey = key;
          state.insights.error = null;
          if (!state.insights.report?.usage_available && state.insights.trendMetric === "tokens") {
            state.insights.trendMetric = "dispatches";
          }
          render();
          return;
        }
        if (!force && state.insights.loading && state.insights.lastKey === key) return;
        if (force) {
          state.insights.cache = {};
        }
        state.insights.loading = true;
        if (!silent) state.insights.error = null;
        state.insights.lastKey = key;
        if (!silent) render();
        try {
          const query =
            "/api/insights?range=" +
            encodeURIComponent(state.insights.range) +
            "&host=" +
            encodeURIComponent(state.insights.host);
          const data = await apiFetch(query);
          state.insights.cache[key] = data;
          if (key === state.insights.range + "|" + state.insights.host) {
            state.insights.report = data;
            if (!data?.usage_available && state.insights.trendMetric === "tokens") {
              state.insights.trendMetric = "dispatches";
            }
          }
        } catch (err) {
          if (key === state.insights.range + "|" + state.insights.host && !silent) {
            state.insights.error = err instanceof Error ? err.message : String(err);
          }
        } finally {
          state.insights.loading = false;
          render();
        }
      }

      function ensureInsightsLoaded() {
        if (!state.initialized) return;
        const key = state.insights.range + "|" + state.insights.host;
        if (state.insights.loading) return;
        if (state.insights.report && state.insights.lastKey === key && !state.insights.error) return;
        fetchInsights(false);
      }

      async function loadInitialState() {
        state.loading = true;
        state.loadError = null;
        render();
        try {
          const data = await apiFetch("/api/state");
          applyServerState(data);
        } catch (err) {
          state.loadError = err instanceof Error ? err.message : String(err);
        } finally {
          state.loading = false;
          render();
          if (state.initialized) {
            if (state.activeTab === "__insights__") ensureInsightsLoaded();
            else ensureModelsLoaded(state.activeTab);
          }
        }
      }

      function handleSubagentEvent(raw) {
        if (!raw || typeof raw !== "object") return;
        const cli = raw.cli || raw.adapter_id;
        if (!cli) return;
        const status = String(raw.status || raw.state || "running").toLowerCase();
        const current = state.probeByCli[cli] || {};
        if (status === "completed" || status === "done" || status === "succeeded") {
          const capacity =
            typeof raw.capacity === "number" && Number.isInteger(raw.capacity)
              ? raw.capacity
              : current.capacity;
          const ceilingReached = Boolean(raw.ceiling_reached);
          if (
            typeof capacity === "number" &&
            capacity >= 1 &&
            capacity <= 20 &&
            state.draftConfig?.cli?.[cli]
          ) {
            state.draftConfig.cli[cli].max_concurrent_subagents = capacity;
          }
          state.probeByCli[cli] = {
            status: "completed",
            capacity,
            ceiling_reached: ceilingReached,
            message:
              raw.message ||
              "探测完成：最大并发 " +
                capacity +
                (ceilingReached ? "（已达上限 20）" : "（已触及宿主并发限制）") +
                "，已填入上方输入框，请点击底部“保存配置”。",
          };
        } else if (status === "cancelled" || status === "aborted") {
          state.probeByCli[cli] = {
            status: "cancelled",
            message: raw.message || "并发探测已取消。",
          };
        } else if (status === "failed" || status === "error") {
          state.probeByCli[cli] = {
            status: "failed",
            message: raw.error || raw.message || "并发探测失败。",
          };
        } else {
          state.probeByCli[cli] = {
            status: "running",
            message:
              raw.message ||
              (typeof raw.current === "number"
                ? "正在探测并发能力：当前测试 " + raw.current + "..."
                : "正在运行并发能力探测..."),
          };
        }
        render();
      }

      function closeEventSource() {
        if (eventSource) {
          eventSource.close();
          eventSource = null;
        }
      }

      function getSseStatusPresentation(status) {
        if (status === "open") return { dot: "on", label: t("sseOpen") };
        if (status === "error") return { dot: "err", label: t("sseError") };
        if (status === "closed") return { dot: "", label: t("sseClosed") };
        return { dot: "warn", label: t("sseConnecting") };
      }

      function updateSseStatus(nextStatus) {
        if (state.sseStatus === nextStatus) return;
        state.sseStatus = nextStatus;
        const el = document.getElementById("sse-status");
        if (el) {
          const info = getSseStatusPresentation(nextStatus);
          el.innerHTML = '<span class="dot ' + info.dot + '"></span>' + info.label;
        }
      }

      function connectSse() {
        closeEventSource();
        state.sseStatus = "connecting";
        const url = "/api/events?token=" + encodeURIComponent(TOKEN);
        eventSource = new EventSource(url);
        eventSource.onopen = () => {
          if (state.sseStatus === "closed") return;
          updateSseStatus("open");
        };
        eventSource.onerror = () => {
          if (state.sseStatus === "closed") return;
          updateSseStatus("error");
        };
        eventSource.addEventListener("lifecycle", (event) => {
          let data = null;
          try {
            data = event?.data ? JSON.parse(event.data) : null;
          } catch {
            // ignore malformed lifecycle payload
          }
          if (data?.type === "closing") {
            closeEventSource();
            state.sseStatus = "closed";
            render();
            return;
          }
          updateSseStatus("open");
        });
        eventSource.addEventListener("heartbeat", () => {
          if (state.sseStatus === "closed") return;
          updateSseStatus("open");
        });
        eventSource.addEventListener("subagent_test", (event) => {
          try {
            handleSubagentEvent(JSON.parse(event.data));
          } catch {
            // ignore malformed event payload
          }
        });
        eventSource.onmessage = (event) => {
          try {
            const data = JSON.parse(event.data);
            if (data?.type === "subagent_test" || data?.event === "subagent_test") {
              handleSubagentEvent(data.payload || data);
            } else if (data?.type === "lifecycle") {
              if (data.status === "closing" || data.state === "closing") {
                closeEventSource();
                state.sseStatus = "closed";
                render();
                return;
              }
              updateSseStatus("open");
            } else if (data?.type === "heartbeat") {
              if (state.sseStatus === "closed") return;
              updateSseStatus("open");
            }
          } catch {
            // ignore heartbeat text comments
          }
        };
      }

      async function handleInitBaton() {
        state.initializing = true;
        state.initError = null;
        render();
        try {
          const data = await apiFetch("/api/init", { method: "POST" });
          applyServerState(data);
          setBanner({ type: "success", text: t("initDoneBanner") });
        } catch (err) {
          state.initError = err instanceof Error ? err.message : String(err);
        } finally {
          state.initializing = false;
          render();
          if (state.initialized) {
            if (state.activeTab === "__insights__") ensureInsightsLoaded();
            else ensureModelsLoaded(state.activeTab);
          }
        }
      }

      function prepareCliProxyRequest(cliId, profile) {
        const validationErrors = [];
        const mode = profile?.proxy?.mode || "inherit";
        const globalEnabled = Boolean(state.draftConfig?.proxy?.enabled);

        if (mode === "inherit" && globalEnabled) {
          for (const [key, label] of [
            ["http_proxy", "全局 HTTP Proxy"],
            ["https_proxy", "全局 HTTPS Proxy"],
            ["all_proxy", "全局 ALL Proxy"],
          ]) {
            const err = validateProxyUrl(state.draftConfig.proxy[key], label);
            if (err) validationErrors.push(err);
          }
        } else if (mode === "custom") {
          for (const [key, label] of [
            ["http_proxy", cliId + " HTTP Proxy"],
            ["https_proxy", cliId + " HTTPS Proxy"],
            ["all_proxy", cliId + " ALL Proxy"],
          ]) {
            const err = validateProxyUrl(profile.proxy[key], label);
            if (err) validationErrors.push(err);
          }
        }

        if (validationErrors.length) {
          return { error: validationErrors[0], body: null };
        }

        const body = {
          cliProxy: serializeCliProxyDraft(profile.proxy),
        };
        if (mode === "inherit" && globalEnabled) {
          body.proxy = serializeProxyDraft(state.draftConfig.proxy);
        } else if (mode === "inherit" && state.savedConfig?.proxy?.enabled) {
          // Override saved enabled=true without sending unvalidated global draft URLs
          body.proxy = { enabled: false };
        }
        return { error: null, body };
      }

      async function handleRefreshModels(cliId) {
        if (state.modelsByCli[cliId]?.loading) return;
        const profile = state.draftConfig?.cli?.[cliId];
        if (!profile) return;
        const { error: validationError, body } = prepareCliProxyRequest(cliId, profile);
        if (validationError) {
          state.modelsByCli[cliId] = {
            ...(state.modelsByCli[cliId] || {}),
            loading: false,
            error: validationError,
          };
          render();
          return;
        }

        state.modelsByCli[cliId] = {
          ...(state.modelsByCli[cliId] || {}),
          loading: true,
          error: null,
        };
        render();

        try {
          const res = await apiFetch("/api/models/" + encodeURIComponent(cliId), {
            method: "POST",
            body: JSON.stringify(body),
          });
          const models = Array.isArray(res.models) ? res.models : [];
          state.modelsByCli[cliId] = {
            loading: false,
            version: res.version || null,
            models,
            error: null,
            fetchedAt: res.fetchedAt || new Date().toISOString(),
          };
        } catch (err) {
          state.modelsByCli[cliId] = {
            ...(state.modelsByCli[cliId] || {}),
            loading: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
        render();
      }

      async function handleStartProbe(cliId) {
        const profile = state.draftConfig?.cli?.[cliId];
        let body;
        if (profile) {
          const prepared = prepareCliProxyRequest(cliId, profile);
          if (prepared.error) {
            state.probeByCli[cliId] = {
              status: "failed",
              message: prepared.error,
            };
            render();
            return;
          }
          body = prepared.body;
        }
        state.probeByCli[cliId] = {
          status: "running",
          message: "正在启动并发能力探测...",
        };
        render();
        try {
          const res = await apiFetch("/api/test-subagents/" + encodeURIComponent(cliId), {
            method: "POST",
            ...(body ? { body: JSON.stringify(body) } : {}),
          });
          if (typeof res?.capacity === "number") {
            handleSubagentEvent({ cli: cliId, status: "completed", ...res });
          } else if (res?.status) {
            const currentStatus = state.probeByCli[cliId]?.status;
            const nextStatus = String(res.status).toLowerCase();
            const isTerminal =
              currentStatus === "completed" ||
              currentStatus === "failed" ||
              currentStatus === "cancelled";
            if (isTerminal && nextStatus === "running") {
              return;
            }
            handleSubagentEvent({ cli: cliId, ...res });
          }
        } catch (err) {
          state.probeByCli[cliId] = {
            status: "failed",
            message: err instanceof Error ? err.message : String(err),
          };
          render();
        }
      }

      async function handleCancelProbe(cliId) {
        try {
          await apiFetch("/api/test-subagents/" + encodeURIComponent(cliId), {
            method: "DELETE",
          });
          state.probeByCli[cliId] = {
            status: "cancelled",
            message: "已请求取消并发探测。",
          };
        } catch (err) {
          state.probeByCli[cliId] = {
            status: "failed",
            message: err instanceof Error ? err.message : String(err),
          };
        }
        render();
      }

      async function handleSaveConfig() {
        const errors = validateDraftConfig();
        if (errors.length) {
          setBanner({ type: "error", text: errors[0] });
          render();
          return;
        }
        state.saving = true;
        clearBanner();
        render();
        try {
          const payload = { config: serializeConfigForSave(state.draftConfig) };
          const res = await apiFetch("/api/config", {
            method: "PUT",
            body: JSON.stringify(payload),
          });
          const saved = normalizeConfigForUi(res.config || payload.config, state.adapters);
          state.savedConfig = deepClone(saved);
          state.draftConfig = deepClone(saved);
          if (res.configPath) state.configPath = res.configPath;
          setBanner({ type: "success", text: t("savedBanner") });
        } catch (err) {
          setBanner({
            type: "error",
            text: t("saveFailedBanner", { err: err instanceof Error ? err.message : String(err) }),
          });
        } finally {
          state.saving = false;
          render();
        }
      }

      function handleResetConfig() {
        if (!state.savedConfig) return;
        state.draftConfig = deepClone(state.savedConfig);
        setBanner({ type: "info", text: t("resetBanner") });
        render();
      }

      function movePoolItem(cliId, poolKey, fromIndex, toIndex) {
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= list.length ||
          toIndex >= list.length ||
          fromIndex === toIndex
        ) {
          return;
        }
        const [item] = list.splice(fromIndex, 1);
        list.splice(toIndex, 0, item);
        render();
      }

      function insertPoolItem(cliId, poolKey, modelId, targetIndex) {
        const id = trimStr(modelId);
        if (!id) return;
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        const existingIndex = list.indexOf(id);
        if (existingIndex !== -1) {
          if (typeof targetIndex !== "number") return;
          const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
          if (existingIndex === clamped) return;
          list.splice(existingIndex, 1);
          list.splice(clamped, 0, id);
          render();
          return;
        }
        if (typeof targetIndex === "number" && targetIndex >= 0 && targetIndex <= list.length) {
          list.splice(targetIndex, 0, id);
        } else {
          list.push(id);
        }
        render();
      }

      function togglePoolItem(cliId, poolKey, modelId) {
        const id = trimStr(modelId);
        if (!id) return;
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        const idx = list.indexOf(id);
        if (idx !== -1) {
          list.splice(idx, 1);
        } else {
          list.push(id);
        }
        render();
      }

      function removePoolItem(cliId, poolKey, index) {
        const list = state.draftConfig?.cli?.[cliId]?.[poolKey];
        if (!Array.isArray(list)) return;
        list.splice(index, 1);
        render();
      }

      function renderWelcome() {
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

export const UI_APP_SCRIPT_TAIL = `      function renderWorkspace() {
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
