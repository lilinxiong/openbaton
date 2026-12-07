export const UI_APP_STATE_SCRIPT = `      function detectInitialLang() {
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
      }`;
