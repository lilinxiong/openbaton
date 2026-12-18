/** @jsxImportSource preact */
import { useRef, useState } from "preact/hooks";
import { cancelSubagentProbe, startSubagentProbe } from "../api";
import {
  ALL_MODEL_POOLS,
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  FALLBACK_POOL,
  isDraftDirty,
  normalizeCliProfile,
  normalizeConfigForUi,
  normalizeWatchdogIntervalSec,
  prepareCliProxyRequest,
  serializeCliProfileDraft,
  serializeConfigForSave,
  validateDraftConfig,
  WATCHDOG_INTERVAL_OPTIONS,
  WATCHDOG_OPTION_I18N_KEY,
  WORK_MODE_POOLS,
} from "../lib/cliProfileDraft";
import type {
  CliModel,
  ModelCatalogState,
  ModelPoolKey,
  SubagentProbeState,
  TranslateFn,
  UiAdapterSummary,
  UiCliProfile,
  UiDraftConfig,
  UiLang,
  UiTheme,
} from "../types";
import { ModelPoolBox, type PoolDragSource } from "./ModelPoolBox";
import { trimStr } from "./ProxyFieldsForm";
import { SettingsView } from "./SettingsView";
import { CliCapacityCard } from "./workspace/CliCapacityCard";
import { CliHeaderCard } from "./workspace/CliHeaderCard";
import { CliProxyCard } from "./workspace/CliProxyCard";

export {
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  FALLBACK_POOL,
  isDraftDirty,
  normalizeCliProfile,
  normalizeConfigForUi,
  prepareCliProxyRequest,
  serializeCliProfileDraft,
  serializeConfigForSave,
  validateDraftConfig,
  WATCHDOG_INTERVAL_OPTIONS,
};

interface WorkspaceViewProps {
  token: string;
  lang: UiLang;
  theme: UiTheme;
  webInspector: boolean;
  t: TranslateFn;
  adapters: UiAdapterSummary[];
  savedConfig: UiDraftConfig;
  draftConfig: UiDraftConfig;
  activeTab: string;
  modelsByCli: Record<string, ModelCatalogState>;
  probeByCli: Record<string, SubagentProbeState>;
  onLangChange: (nextLang: UiLang) => void;
  onThemeChange: (nextTheme: UiTheme) => void;
  onWebInspectorChange: (enabled: boolean) => void;
  onDraftChange: (updater: (prev: UiDraftConfig) => UiDraftConfig) => void;
  onRefreshModels: (cliId: string) => void;
  onProbeChange: (cliId: string, next: SubagentProbeState) => void;
}

export default function WorkspaceView(props: WorkspaceViewProps) {
  const {
    token, lang, theme, webInspector, t, adapters, savedConfig, draftConfig,
    activeTab, modelsByCli, probeByCli, onLangChange, onThemeChange, onWebInspectorChange,
    onDraftChange, onRefreshModels, onProbeChange,
  } = props;

  const [catalogSearchByCli, setCatalogSearchByCli] = useState<Record<string, string>>({});
  const [dragOverPool, setDragOverPool] = useState<ModelPoolKey | null>(null);
  const [dragOverItemKey, setDragOverItemKey] = useState<string | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const dragSourceRef = useRef<PoolDragSource | null>(null);

  const activeAdapter = adapters.find((a) => a.id === activeTab);
  const isSettingsTab = activeTab === "__settings__" || !activeAdapter;

  const updateCliProfile = (cliId: string, updater: (prev: UiCliProfile) => UiCliProfile) => {
    onDraftChange((prev) => ({
      ...prev,
      cli: { ...prev.cli, [cliId]: updater(prev.cli[cliId] || normalizeCliProfile({})) },
    }));
  };

  const handleStartProbe = async (cliId: string) => {
    const profile = draftConfig.cli[cliId] || normalizeCliProfile({});
    const prepared = prepareCliProxyRequest(cliId, profile, draftConfig, savedConfig, t);
    if (prepared.error) {
      onProbeChange(cliId, { status: "failed", message: prepared.error });
      return;
    }
    onProbeChange(cliId, { status: "running", message: t("probeStarting") });
    try {
      const res = await startSubagentProbe(token, cliId, prepared.body ?? undefined);
      if (typeof res.capacity === "number") {
        const ceilingReached = Boolean(res.ceiling_reached);
        if (res.capacity >= 1 && res.capacity <= 20) {
          updateCliProfile(cliId, (prev) => ({ ...prev, max_concurrent_subagents: res.capacity! }));
        }
        onProbeChange(cliId, {
          status: "completed",
          capacity: res.capacity,
          ceiling_reached: ceilingReached,
          message: t(ceilingReached ? "probeCompletedCeiling" : "probeCompletedLimit", { capacity: res.capacity }),
        });
      }
    } catch (err) {
      onProbeChange(cliId, { status: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const handleCancelProbe = async (cliId: string) => {
    try {
      await cancelSubagentProbe(token, cliId);
      onProbeChange(cliId, { status: "cancelled", message: t("probeCancelRequested") });
    } catch (err) {
      onProbeChange(cliId, { status: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  };

  const movePoolItem = (cliId: string, poolKey: ModelPoolKey, fromIndex: number, toIndex: number) => {
    updateCliProfile(cliId, (prev) => {
      const list = [...prev[poolKey]];
      if (fromIndex < 0 || toIndex < 0 || fromIndex >= list.length || toIndex >= list.length || fromIndex === toIndex) {
        return prev;
      }
      const [item] = list.splice(fromIndex, 1);
      list.splice(toIndex, 0, item);
      return { ...prev, [poolKey]: list };
    });
  };

  const insertPoolItem = (cliId: string, poolKey: ModelPoolKey, modelId: string, targetIndex?: number) => {
    const id = trimStr(modelId);
    if (!id) return;
    updateCliProfile(cliId, (prev) => {
      const list = [...prev[poolKey]];
      const existingIndex = list.indexOf(id);
      if (existingIndex !== -1) {
        if (typeof targetIndex !== "number") return prev;
        const clamped = Math.max(0, Math.min(list.length - 1, targetIndex));
        if (existingIndex === clamped) return prev;
        list.splice(existingIndex, 1);
        list.splice(clamped, 0, id);
        return { ...prev, [poolKey]: list };
      }
      if (typeof targetIndex === "number" && targetIndex >= 0 && targetIndex <= list.length) list.splice(targetIndex, 0, id);
      else list.push(id);
      return { ...prev, [poolKey]: list };
    });
  };

  const togglePoolItem = (cliId: string, poolKey: ModelPoolKey, modelId: string) => {
    const id = trimStr(modelId);
    if (!id) return;
    updateCliProfile(cliId, (prev) => {
      const list = [...prev[poolKey]];
      const idx = list.indexOf(id);
      if (idx !== -1) list.splice(idx, 1);
      else list.push(id);
      return { ...prev, [poolKey]: list };
    });
  };

  const removePoolItem = (cliId: string, poolKey: ModelPoolKey, index: number) => {
    updateCliProfile(cliId, (prev) => {
      const list = [...prev[poolKey]];
      list.splice(index, 1);
      return { ...prev, [poolKey]: list };
    });
  };

  const clearDragMarkers = () => {
    dragSourceRef.current = null;
    setDragOverPool(null);
    setDragOverItemKey(null);
    setDraggingKey(null);
  };

  const renderCliView = (adapter: UiAdapterSummary) => {
    const cliId = adapter.id;
    const profile = draftConfig.cli[cliId] || normalizeCliProfile({});
    const modelState: ModelCatalogState = modelsByCli[cliId] || {
      loading: false, version: null, models: [], error: null, fetchedAt: null,
    };
    const allModels = modelState.models.filter(Boolean);
    const visibleModels = allModels.filter((m) => !m.hidden);
    const modelMap = new Map<string, CliModel>(allModels.map((m) => [m.id, m]));
    const searchQuery = catalogSearchByCli[cliId] || "";
    const normalizedQuery = trimStr(searchQuery).toLowerCase();
    const filteredModels = normalizedQuery
      ? visibleModels.filter(
          (m) =>
            String(m.id || "").toLowerCase().includes(normalizedQuery) ||
            String(m.display_name || "").toLowerCase().includes(normalizedQuery),
        )
      : visibleModels;

    const probe = probeByCli[cliId] || { status: "idle" };
    const hasConfiguredWorkMode = WORK_MODE_POOLS.some((pool) => profile[pool.key].length > 0);
    const catalogLoaded = Boolean(modelState.fetchedAt);
    const onUpdateProfile = (updater: (prev: UiCliProfile) => UiCliProfile) => updateCliProfile(cliId, updater);

    const renderPoolBox = (pool: { key: ModelPoolKey; title: string; descKey: string; shortKey: string }) => {
      const isFallbackPool = pool.key === "fallback_models";
      return (
        <ModelPoolBox
          key={pool.key}
          id={isFallbackPool ? "pool-fallback-models" : undefined}
          cliId={cliId}
          pool={pool}
          selectedIds={profile[pool.key]}
          modelMap={modelMap}
          catalogLoaded={catalogLoaded}
          t={t}
          dragOverPool={dragOverPool}
          dragOverItemKey={dragOverItemKey}
          draggingKey={draggingKey}
          dragSourceRef={dragSourceRef}
          onDragOverPool={setDragOverPool}
          onDragOverItem={setDragOverItemKey}
          onDraggingKey={setDraggingKey}
          onClearDragMarkers={clearDragMarkers}
          onInsertItem={(poolKey, modelId, targetIndex) => insertPoolItem(cliId, poolKey, modelId, targetIndex)}
          onMoveItem={(poolKey, fromIndex, toIndex) => movePoolItem(cliId, poolKey, fromIndex, toIndex)}
          onRemoveItem={(poolKey, index) => removePoolItem(cliId, poolKey, index)}
        />
      );
    };

    return (
      <div class="content-container">
        <CliHeaderCard
          adapter={adapter}
          profile={profile}
          modelState={modelState}
          visibleModelCount={visibleModels.length}
          hasConfiguredWorkMode={hasConfiguredWorkMode}
          lang={lang}
          t={t}
          onRefreshModels={onRefreshModels}
          onUpdateProfile={onUpdateProfile}
        />

        <CliCapacityCard
          adapter={adapter}
          profile={profile}
          probe={probe}
          t={t}
          onUpdateProfile={onUpdateProfile}
          onStartProbe={() => void handleStartProbe(cliId)}
          onCancelProbe={() => void handleCancelProbe(cliId)}
        />

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("workModePoolsTitle")}</h3>
              <div class="card-subtitle">{t("workModePoolsSubtitle")}</div>
            </div>
          </div>
          <div class="model-workbench">
            <div class="catalog-pane">
              <div class="catalog-pane-header">
                <div class="catalog-pane-title">
                  <span>{t("catalogTitle")}</span>
                  <span class="badge">{visibleModels.length}</span>
                </div>
                <button type="button" id="btn-catalog-refresh" class="btn btn-sm" disabled={modelState.loading} onClick={() => onRefreshModels(cliId)}>
                  {modelState.loading ? t("catalogRefreshing") : t("catalogRefresh")}
                </button>
              </div>
              <input
                id="catalog-search"
                type="text"
                class="input catalog-search"
                placeholder={t("catalogSearchPlaceholder")}
                value={searchQuery}
                onInput={(e) => {
                  const nextVal = (e.currentTarget as HTMLInputElement).value;
                  setCatalogSearchByCli((prev) => ((prev[cliId] || "") === nextVal ? prev : { ...prev, [cliId]: nextVal }));
                }}
              />
              <div class="catalog-list" id="catalog-list">
                {modelState.loading ? (
                  <div class="catalog-empty">{t("catalogLoading")}</div>
                ) : modelState.error && !visibleModels.length ? (
                  <div class="catalog-empty">
                    <div style={{ color: "var(--danger)", marginBottom: "8px" }}>{t("catalogError", { err: modelState.error })}</div>
                    <button type="button" class="btn btn-sm" onClick={() => onRefreshModels(cliId)}>{t("catalogRetry")}</button>
                  </div>
                ) : !visibleModels.length ? (
                  <div class="catalog-empty">
                    <div style={{ marginBottom: "8px" }}>{t("catalogEmpty")}</div>
                    <button type="button" class="btn btn-sm" onClick={() => onRefreshModels(cliId)}>{t("catalogFetchNow")}</button>
                  </div>
                ) : !filteredModels.length ? (
                  <div class="catalog-empty">{t("catalogNoMatch", { query: normalizedQuery })}</div>
                ) : (
                  filteredModels.map((model) => {
                    const displayName = model.display_name && model.display_name !== model.id ? model.display_name : "";
                    const itemDragKey = `catalog:${model.id}`;
                    return (
                      <div
                        key={model.id}
                        class={`catalog-item ${draggingKey === itemDragKey ? "dragging" : ""}`}
                      >
                        <div
                          class="catalog-item-top"
                          draggable
                          onDragStart={(e) => {
                            dragSourceRef.current = { type: "catalog", cli: cliId, modelId: model.id };
                            setDraggingKey(itemDragKey);
                            if (e.dataTransfer) {
                              e.dataTransfer.effectAllowed = "copy";
                              e.dataTransfer.setData("text/plain", model.id);
                              const card = (e.currentTarget as HTMLElement).closest(".catalog-item");
                              if (card) {
                                e.dataTransfer?.setDragImage?.(card, 16, 16);
                              }
                            }
                          }}
                          onDragEnd={clearDragMarkers}
                        >
                          <span class="drag-handle" title={t("catalogDragHint")}>⋮⋮</span>
                          <div class="model-name-wrap">
                            <span class="model-id">{model.id}</span>
                            {displayName && <span class="model-display">{displayName}</span>}
                          </div>
                        </div>
                        <div class="catalog-item-pills">
                          {ALL_MODEL_POOLS.map((pool) => {
                            const added = profile[pool.key].includes(model.id);
                            return (
                              <button
                                key={pool.key}
                                type="button"
                                class={`pool-quick-pill ${added ? "added" : ""}`}
                                title={t(added ? "catalogRemoveTitle" : "catalogAddTitle", { pool: pool.title })}
                                onMouseDown={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                }}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  togglePoolItem(cliId, pool.key, model.id);
                                }}
                              >
                                {added ? "✓ " : "+ "}{t(pool.shortKey)}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            <div class="pools-stack">
              {WORK_MODE_POOLS.map((pool) => renderPoolBox(pool))}
              <div style={{ borderTop: "1px dashed var(--border-strong)", margin: "2px 0" }} />
              {renderPoolBox(FALLBACK_POOL)}
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("resilientTitle")}</h3>
              <div class="card-subtitle">{t("resilientSubtitle")}</div>
            </div>
          </div>

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ minWidth: 0, flex: "1 1 260px" }}>
              <label class="card-title" for="cli-watchdog-interval" style={{ fontSize: "13.5px" }}>
                <span>{t("watchdogTitle")}</span>
                <span class="badge mono">watchdog_interval_sec</span>
              </label>
              <div class="card-subtitle">{t("watchdogDesc")}</div>
            </div>
            <select
              id="cli-watchdog-interval"
              class="select mono"
              aria-label={t("watchdogTitle")}
              style={{ width: "auto", minWidth: "164px" }}
              value={String(profile.watchdog_interval_sec)}
              onChange={(e) => {
                const next = normalizeWatchdogIntervalSec(Number((e.currentTarget as HTMLSelectElement).value));
                updateCliProfile(cliId, (prev) => ({
                  ...prev,
                  watchdog_interval_sec: next,
                }));
              }}
            >
              {WATCHDOG_INTERVAL_OPTIONS.map((sec) => (
                <option key={sec} value={String(sec)}>
                  {t(WATCHDOG_OPTION_I18N_KEY[sec])}
                </option>
              ))}
            </select>
          </div>

          <div
            style={{
              borderTop: "1px solid var(--border)",
              marginTop: "12px",
              paddingTop: "12px",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              flexWrap: "wrap",
            }}
          >
            <div style={{ minWidth: 0, flex: "1 1 260px" }}>
              <div class="card-title" style={{ fontSize: "13.5px" }}>
                <span>{t("fallbackToRootTitle")}</span>
                <span class="badge mono">fallback_to_root</span>
              </div>
              <div class="card-subtitle">{t("fallbackToRootDesc")}</div>
              <div class="field-hint" id="cli-fallback-to-root-note" style={{ marginTop: "4px" }}>
                {t("fallbackToRootDisclosureNote")}
              </div>
            </div>
            <label class="toggle">
              <input
                type="checkbox"
                id="cli-fallback-to-root"
                aria-label={t("fallbackToRootTitle")}
                checked={profile.fallback_to_root}
                onChange={(e) =>
                  updateCliProfile(cliId, (prev) => ({
                    ...prev,
                    fallback_to_root: (e.currentTarget as HTMLInputElement).checked,
                  }))
                }
              />
              <span class="toggle-track"><span class="toggle-thumb" /></span>
              <span>{profile.fallback_to_root ? t("fallbackToRootEnabled") : t("fallbackToRootDisabled")}</span>
            </label>
          </div>
        </div>

        <CliProxyCard
          cliId={cliId}
          profile={profile}
          globalProxy={draftConfig.proxy}
          modelState={modelState}
          t={t}
          onRefreshModels={onRefreshModels}
          onUpdateProfile={onUpdateProfile}
        />
      </div>
    );
  };

  return isSettingsTab ? (
    <SettingsView
      lang={lang}
      theme={theme}
      webInspector={webInspector}
      t={t}
      draftConfig={draftConfig}
      onLangChange={onLangChange}
      onThemeChange={onThemeChange}
      onWebInspectorChange={onWebInspectorChange}
      onDraftChange={onDraftChange}
    />
  ) : (
    renderCliView(activeAdapter)
  );
}
