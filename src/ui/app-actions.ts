export const UI_APP_ACTIONS_SCRIPT = `      function ensureModelsLoaded(cliId) {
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
      }`;
