/** @jsxImportSource preact */
import { useRef, useState } from "preact/hooks";
import { cancelSubagentProbe, discoverModels, startSubagentProbe } from "../api";
import { formatFetchedAt } from "../i18n";
import type {
  BatonConfig,
  CliModel,
  CliProfileSettings,
  CliProxyMode,
  CliProxySettings,
  DiscoverModelsRequest,
  GlobalProxySettings,
  ModelCatalogState,
  ModelPoolKey,
  ProxyFields,
  SubagentProbeState,
  TranslateFn,
  UiAdapterSummary,
  UiCliProfile,
  UiCliProxy,
  UiDraftConfig,
  UiGlobalProxy,
  UiLang,
  UiTheme,
  WatchdogIntervalSec,
  WorkModePoolKey,
} from "../types";

export const WATCHDOG_INTERVAL_OPTIONS = [0, 60, 90, 120, 180, 300] as const;
export const DEFAULT_WATCHDOG_INTERVAL_SEC = 90 as const;

export const WORK_MODE_POOLS: ReadonlyArray<{
  key: WorkModePoolKey;
  title: string;
  descKey: string;
  shortKey: string;
}> = [
  { key: "execution_models", title: "execution", descKey: "poolExecDesc", shortKey: "poolExecShort" },
  { key: "implementation_models", title: "implementation", descKey: "poolImplDesc", shortKey: "poolImplShort" },
  { key: "investigation_models", title: "investigation", descKey: "poolInvDesc", shortKey: "poolInvShort" },
  { key: "review_models", title: "review", descKey: "poolReviewDesc", shortKey: "poolReviewShort" },
];

export const FALLBACK_POOL: {
  key: ModelPoolKey;
  title: string;
  descKey: string;
  shortKey: string;
} = {
  key: "fallback_models",
  title: "fallback_models",
  descKey: "poolFallbackDesc",
  shortKey: "poolFallbackShort",
};

const ALL_MODEL_POOLS: ReadonlyArray<{
  key: ModelPoolKey;
  title: string;
  descKey: string;
  shortKey: string;
}> = [...WORK_MODE_POOLS, FALLBACK_POOL];

const WATCHDOG_OPTION_I18N_KEY: Record<WatchdogIntervalSec, string> = {
  0: "watchdogOption0",
  60: "watchdogOption60",
  90: "watchdogOption90",
  120: "watchdogOption120",
  180: "watchdogOption180",
  300: "watchdogOption300",
};

const ALLOWED_PROXY_SCHEMES = ["http:", "https:", "socks4:", "socks5:", "socks5h:"];
const PROXY_URL_FIELDS = [
  ["http_proxy", "HTTP Proxy"],
  ["https_proxy", "HTTPS Proxy"],
  ["all_proxy", "ALL Proxy"],
] as const;

type ProxyFieldKey = "http_proxy" | "https_proxy" | "all_proxy" | "no_proxy";
type DragSource =
  | { type: "catalog"; cli: string; modelId: string }
  | { type: "pool"; cli: string; poolKey: ModelPoolKey; index: number; modelId: string };

const trimStr = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

function uniqueStrings(arr: unknown): string[] {
  return Array.isArray(arr) ? Array.from(new Set(arr.map((v) => trimStr(v)).filter(Boolean))) : [];
}

function readProxyFields(src: Record<string, unknown>) {
  return {
    http_proxy: trimStr(src.http_proxy),
    https_proxy: trimStr(src.https_proxy),
    all_proxy: trimStr(src.all_proxy),
    no_proxy: trimStr(src.no_proxy),
  };
}

function pickNonEmptyProxyFields(src: Required<ProxyFields>): ProxyFields {
  const out: ProxyFields = {};
  for (const key of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const) {
    const v = trimStr(src[key]);
    if (v) out[key] = v;
  }
  return out;
}

export function normalizeCliProxy(raw: unknown): UiCliProxy {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const mode: CliProxyMode = src.mode === "custom" || src.mode === "direct" ? src.mode : "inherit";
  return { mode, ...readProxyFields(src) };
}

export function normalizeWatchdogIntervalSec(value: unknown): WatchdogIntervalSec {
  return typeof value === "number" && (WATCHDOG_INTERVAL_OPTIONS as readonly number[]).includes(value)
    ? (value as WatchdogIntervalSec)
    : DEFAULT_WATCHDOG_INTERVAL_SEC;
}

export function normalizeCliProfile(raw: unknown): UiCliProfile {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const rawMax = src.max_concurrent_subagents;
  const maxSubagents =
    typeof rawMax === "number" && Number.isInteger(rawMax) && rawMax >= 1 && rawMax <= 20
      ? rawMax
      : "";
  return {
    enabled: src.enabled === true,
    auto_trigger: src.auto_trigger === true,
    max_concurrent_subagents: maxSubagents,
    execution_models: uniqueStrings(src.execution_models),
    implementation_models: uniqueStrings(src.implementation_models),
    investigation_models: uniqueStrings(src.investigation_models),
    review_models: uniqueStrings(src.review_models),
    fallback_models: uniqueStrings(src.fallback_models),
    fallback_to_root: src.fallback_to_root === true,
    watchdog_interval_sec: normalizeWatchdogIntervalSec(src.watchdog_interval_sec),
    proxy: normalizeCliProxy(src.proxy),
  };
}

export function normalizeConfigForUi(
  raw: BatonConfig | null | undefined,
  adapters: UiAdapterSummary[],
): UiDraftConfig {
  const src = (raw && typeof raw === "object" ? raw : {}) as Partial<BatonConfig>;
  const rawProxy = (src.proxy && typeof src.proxy === "object" ? src.proxy : {}) as Record<string, unknown>;
  const cli: Record<string, UiCliProfile> = {};
  const rawCli = (src.cli && typeof src.cli === "object" ? src.cli : {}) as Record<string, unknown>;
  for (const key of Object.keys(rawCli)) cli[key] = normalizeCliProfile(rawCli[key]);
  for (const adapter of adapters) {
    if (!cli[adapter.id]) cli[adapter.id] = normalizeCliProfile({});
  }
  return {
    schema_version: typeof src.schema_version === "number" ? src.schema_version : 4,
    proxy: { enabled: rawProxy.enabled === true, ...readProxyFields(rawProxy) },
    cli,
  };
}

function serializeProxyDraft(proxy: UiGlobalProxy): GlobalProxySettings {
  return { enabled: proxy.enabled === true, ...pickNonEmptyProxyFields(proxy) };
}

function serializeCliProxyDraft(cliProxy: UiCliProxy): CliProxySettings {
  const mode = cliProxy.mode || "inherit";
  return mode === "custom" ? { mode: "custom", ...pickNonEmptyProxyFields(cliProxy) } : { mode };
}

export function serializeCliProfileDraft(profile: UiCliProfile): CliProfileSettings {
  const entry: CliProfileSettings = { enabled: profile.enabled === true };
  if (profile.auto_trigger === true) entry.auto_trigger = true;
  const maxVal = Number(profile.max_concurrent_subagents);
  if (profile.max_concurrent_subagents !== "" && Number.isInteger(maxVal)) {
    entry.max_concurrent_subagents = maxVal;
  }
  for (const pool of ALL_MODEL_POOLS) {
    if (profile[pool.key].length) entry[pool.key] = [...profile[pool.key]];
  }
  if (profile.fallback_to_root === true) entry.fallback_to_root = true;
  const watchdog = normalizeWatchdogIntervalSec(profile.watchdog_interval_sec);
  if (watchdog !== DEFAULT_WATCHDOG_INTERVAL_SEC) entry.watchdog_interval_sec = watchdog;
  const cp = serializeCliProxyDraft(profile.proxy);
  if (cp.mode !== "inherit") entry.proxy = cp;
  return entry;
}

export function serializeConfigForSave(uiConfig: UiDraftConfig): BatonConfig {
  const out: BatonConfig = { schema_version: uiConfig.schema_version || 4, cli: {} };
  const gp = serializeProxyDraft(uiConfig.proxy);
  if (gp.enabled || gp.http_proxy || gp.https_proxy || gp.all_proxy || gp.no_proxy) out.proxy = gp;

  for (const [id, profile] of Object.entries(uiConfig.cli)) {
    const entry = serializeCliProfileDraft(profile);
    if (
      entry.enabled ||
      entry.auto_trigger === true ||
      entry.max_concurrent_subagents !== undefined ||
      entry.execution_models ||
      entry.implementation_models ||
      entry.investigation_models ||
      entry.review_models ||
      entry.fallback_models ||
      entry.fallback_to_root === true ||
      entry.watchdog_interval_sec !== undefined ||
      entry.proxy
    ) {
      out.cli[id] = entry;
    }
  }
  return out;
}

export function isDraftDirty(saved: UiDraftConfig | null, draft: UiDraftConfig | null): boolean {
  if (!saved || !draft) return false;
  if (JSON.stringify(serializeConfigForSave(draft)) !== JSON.stringify(serializeConfigForSave(saved))) {
    return true;
  }
  for (const cliId of new Set([...Object.keys(draft.cli), ...Object.keys(saved.cli)])) {
    if (String(draft.cli[cliId]?.max_concurrent_subagents ?? "") !== String(saved.cli[cliId]?.max_concurrent_subagents ?? "")) {
      return true;
    }
  }
  return false;
}

export function hasGlobalProxyUrl(proxy: UiGlobalProxy | null | undefined): boolean {
  return Boolean(proxy && (trimStr(proxy.http_proxy) || trimStr(proxy.https_proxy) || trimStr(proxy.all_proxy)));
}

export function validateProxyUrl(value: string, label: string, t: TranslateFn): string | null {
  const trimmed = trimStr(value);
  if (!trimmed) return null;
  if (/[\r\n\s]/.test(trimmed)) return t("proxyErrWhitespace", { label });
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//.exec(trimmed);
  if (!schemeMatch) return t("proxyErrInvalidUrl", { label });
  if (!ALLOWED_PROXY_SCHEMES.includes(`${schemeMatch[1].toLowerCase()}:`)) return t("proxyErrScheme", { label });
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return t("proxyErrInvalidUrl", { label });
  }
  if (!parsed.hostname) return t("proxyErrNoHost", { label });
  if (parsed.hash) return t("proxyErrHash", { label });
  return null;
}

function isMaxSubagentsInvalid(maxVal: number | ""): boolean {
  return maxVal !== "" && (!Number.isInteger(Number(maxVal)) || Number(maxVal) < 1 || Number(maxVal) > 20);
}

export function validateDraftConfig(cfg: UiDraftConfig | null, t: TranslateFn): string[] {
  if (!cfg) return [];
  const errors: string[] = [];
  if (cfg.proxy.enabled && !hasGlobalProxyUrl(cfg.proxy)) errors.push(t("globalProxyRequiredError"));
  for (const [key, field] of PROXY_URL_FIELDS) {
    const err = validateProxyUrl(cfg.proxy[key], t("globalProxyLabel", { field }), t);
    if (err) errors.push(err);
  }
  for (const [cliId, profile] of Object.entries(cfg.cli)) {
    if (isMaxSubagentsInvalid(profile.max_concurrent_subagents)) errors.push(t("cliMaxSubagentsError", { cli: cliId }));
    if (profile.proxy.mode === "custom") {
      for (const [key, field] of PROXY_URL_FIELDS) {
        const err = validateProxyUrl(profile.proxy[key], `${cliId} ${field}`, t);
        if (err) errors.push(err);
      }
    }
  }
  return errors;
}

export function prepareCliProxyRequest(
  cliId: string,
  profile: UiCliProfile,
  draftConfig: UiDraftConfig,
  savedConfig: UiDraftConfig | null,
  t: TranslateFn,
): { error: string | null; body: DiscoverModelsRequest | null } {
  const mode = profile.proxy.mode || "inherit";
  const globalEnabled = draftConfig.proxy.enabled;
  if (mode === "inherit" && globalEnabled) {
    for (const [key, field] of PROXY_URL_FIELDS) {
      const err = validateProxyUrl(draftConfig.proxy[key], t("globalProxyLabel", { field }), t);
      if (err) return { error: err, body: null };
    }
  } else if (mode === "custom") {
    for (const [key, field] of PROXY_URL_FIELDS) {
      const err = validateProxyUrl(profile.proxy[key], `${cliId} ${field}`, t);
      if (err) return { error: err, body: null };
    }
  }
  const body: DiscoverModelsRequest = { cliProxy: serializeCliProxyDraft(profile.proxy) };
  if (mode === "inherit" && globalEnabled) body.proxy = serializeProxyDraft(draftConfig.proxy);
  else if (mode === "inherit" && savedConfig?.proxy.enabled) body.proxy = { enabled: false };
  return { error: null, body };
}

function ThemeIcon({ mode }: { mode: UiTheme }) {
  if (mode === "light") {
    return (
      <svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round">
        <circle cx="8" cy="8" r="3" />
        <path d="M8 1.8v1.4M8 12.8v1.4M1.8 8h1.4M12.8 8h1.4M3.6 3.6l1 1M11.4 11.4l1 1M12.4 3.6l-1 1M4.6 11.4l-1 1" />
      </svg>
    );
  }
  if (mode === "dark") {
    return (
      <svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
        <path d="M13.2 9.6A5.5 5.5 0 0 1 6.4 2.8a5.5 5.5 0 1 0 6.8 6.8Z" />
      </svg>
    );
  }
  return (
    <svg class="theme-seg-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round">
      <rect x="2" y="2.5" width="12" height="8.5" rx="1.5" />
      <path d="M5.5 13.5h5M8 11v2.5" />
    </svg>
  );
}

/** Shared 4-field proxy form used by Global Proxy and Per-CLI Custom Proxy. */
function ProxyFieldsForm({
  idPrefix,
  values,
  t,
  onChange,
  showSchemeHint,
}: {
  idPrefix: string;
  values: Required<ProxyFields>;
  t: TranslateFn;
  onChange: (key: ProxyFieldKey, value: string) => void;
  showSchemeHint?: boolean;
}) {
  const httpErr = validateProxyUrl(values.http_proxy, "HTTP Proxy", t);
  const httpsErr = validateProxyUrl(values.https_proxy, "HTTPS Proxy", t);
  const allErr = validateProxyUrl(values.all_proxy, "ALL Proxy", t);
  return (
    <div class="form-grid">
      <div class="field">
        <div class="field-label-row">
          <label class="field-label" for={`${idPrefix}-http`}>HTTP Proxy</label>
        </div>
        <input
          id={`${idPrefix}-http`}
          class={`input mono ${httpErr ? "invalid" : ""}`}
          type="text"
          placeholder="http://127.0.0.1:7890"
          value={values.http_proxy}
          onInput={(e) => onChange("http_proxy", (e.currentTarget as HTMLInputElement).value)}
        />
        {httpErr && <div class="field-error">{httpErr}</div>}
      </div>
      <div class="field">
        <div class="field-label-row">
          <label class="field-label" for={`${idPrefix}-https`}>HTTPS Proxy</label>
          <button type="button" id={`${idPrefix}-sync-https`} class="btn btn-sm" onClick={() => onChange("https_proxy", values.http_proxy)}>
            {t("syncHttpHttps")}
          </button>
        </div>
        <input
          id={`${idPrefix}-https`}
          class={`input mono ${httpsErr ? "invalid" : ""}`}
          type="text"
          placeholder="http://127.0.0.1:7890"
          value={values.https_proxy}
          onInput={(e) => onChange("https_proxy", (e.currentTarget as HTMLInputElement).value)}
        />
        {httpsErr && <div class="field-error">{httpsErr}</div>}
      </div>
      <div class="field">
        <div class="field-label-row">
          <label class="field-label" for={`${idPrefix}-all`}>ALL Proxy</label>
        </div>
        <input
          id={`${idPrefix}-all`}
          class={`input mono ${allErr ? "invalid" : ""}`}
          type="text"
          placeholder="socks5h://127.0.0.1:7891"
          value={values.all_proxy}
          onInput={(e) => onChange("all_proxy", (e.currentTarget as HTMLInputElement).value)}
        />
        {allErr && <div class="field-error">{allErr}</div>}
      </div>
      <div class="field">
        <div class="field-label-row">
          <label class="field-label" for={`${idPrefix}-no`}>NO_PROXY</label>
        </div>
        <input
          id={`${idPrefix}-no`}
          class="input mono"
          type="text"
          placeholder="localhost,127.0.0.1,.local"
          value={values.no_proxy}
          onInput={(e) => onChange("no_proxy", (e.currentTarget as HTMLInputElement).value)}
        />
      </div>
      {showSchemeHint && (
        <div class="field full">
          <div class="field-hint">{t("supportedSchemes")}</div>
        </div>
      )}
    </div>
  );
}

export interface WorkspaceViewProps {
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
  onModelsChange: (cliId: string, updater: (prev: ModelCatalogState | undefined) => ModelCatalogState) => void;
  onProbeChange: (cliId: string, next: SubagentProbeState) => void;
}

export default function WorkspaceView(props: WorkspaceViewProps) {
  const {
    token, lang, theme, webInspector, t, adapters, savedConfig, draftConfig,
    activeTab, modelsByCli, probeByCli, onLangChange, onThemeChange, onWebInspectorChange,
    onDraftChange, onModelsChange, onProbeChange,
  } = props;

  const [catalogSearchByCli, setCatalogSearchByCli] = useState<Record<string, string>>({});
  const [dragOverPool, setDragOverPool] = useState<ModelPoolKey | null>(null);
  const [dragOverItemKey, setDragOverItemKey] = useState<string | null>(null);
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const dragSourceRef = useRef<DragSource | null>(null);

  const activeAdapter = adapters.find((a) => a.id === activeTab);
  const isSettingsTab = activeTab === "__settings__" || !activeAdapter;

  const updateCliProfile = (cliId: string, updater: (prev: UiCliProfile) => UiCliProfile) => {
    onDraftChange((prev) => ({
      ...prev,
      cli: { ...prev.cli, [cliId]: updater(prev.cli[cliId] || normalizeCliProfile({})) },
    }));
  };

  const handleRefreshModels = async (cliId: string) => {
    if (modelsByCli[cliId]?.loading) return;
    const profile = draftConfig.cli[cliId] || normalizeCliProfile({});
    const { error: validationError, body } = prepareCliProxyRequest(cliId, profile, draftConfig, savedConfig, t);
    if (validationError || !body) {
      onModelsChange(cliId, (prev) => ({
        loading: false,
        version: prev?.version ?? null,
        models: prev?.models ?? [],
        error: validationError,
        fetchedAt: prev?.fetchedAt ?? null,
      }));
      return;
    }
    onModelsChange(cliId, (prev) => ({
      loading: true,
      version: prev?.version ?? null,
      models: prev?.models ?? [],
      error: null,
      fetchedAt: prev?.fetchedAt ?? null,
    }));
    try {
      const res = await discoverModels(token, cliId, body);
      onModelsChange(cliId, () => ({
        loading: false,
        version: res.version || null,
        models: Array.isArray(res.models) ? res.models : [],
        error: null,
        fetchedAt: res.fetchedAt || new Date().toISOString(),
      }));
    } catch (err) {
      onModelsChange(cliId, (prev) => ({
        loading: false,
        version: prev?.version ?? null,
        models: prev?.models ?? [],
        error: err instanceof Error ? err.message : String(err),
        fetchedAt: prev?.fetchedAt ?? null,
      }));
    }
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

  const renderGlobalProxySummary = (): string => {
    const gp = draftConfig.proxy;
    if (!gp.enabled) return t("globalProxyDisabledSummary");
    const parts: string[] = [];
    if (gp.http_proxy) parts.push(`HTTP=${gp.http_proxy}`);
    if (gp.https_proxy) parts.push(`HTTPS=${gp.https_proxy}`);
    if (gp.all_proxy) parts.push(`ALL=${gp.all_proxy}`);
    if (gp.no_proxy) parts.push(`NO_PROXY=${gp.no_proxy}`);
    return parts.length ? t("globalProxyInheritSummary", { parts: parts.join(" · ") }) : t("globalProxyEmptySummary");
  };

  const renderSettingsView = () => {
    const proxy = draftConfig.proxy;
    const missingGlobalUrl = Boolean(proxy.enabled && !hasGlobalProxyUrl(proxy));
    const hasInspectorBridge =
      typeof window !== "undefined" && Boolean(window.webkit?.messageHandlers?.openbatonInspector);
    return (
      <div class="content-container">
        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">{t("settingsTitle")}</h2>
              <div class="card-subtitle">{t("settingsSubtitle")}</div>
            </div>
          </div>
          <div class="pref-rows">
            <div class="pref-row">
              <span class="pref-row-label">{t("themeLabel")}</span>
              <div class="theme-segmented" role="group" aria-label={t("themeLabel")}>
                {([["system", "themeSystem"], ["light", "themeLight"], ["dark", "themeDark"]] as const).map(([mode, labelKey]) => (
                  <button
                    key={mode}
                    type="button"
                    class={`theme-seg-btn ${theme === mode ? "active" : ""}`}
                    data-ui-theme={mode}
                    onClick={() => onThemeChange(mode)}
                  >
                    <ThemeIcon mode={mode} />
                    <span>{t(labelKey)}</span>
                  </button>
                ))}
              </div>
            </div>
            <div class="pref-row">
              <label class="pref-row-label" for="ui-lang-select">{t("languageLabel")}</label>
              <div class="theme-segmented" role="group" aria-label={t("languageLabel")}>
                {([["zh-CN", "langZh"], ["en", "langEn"]] as const).map(([code, labelKey]) => (
                  <button
                    key={code}
                    type="button"
                    class={`theme-seg-btn ${lang === code ? "active" : ""}`}
                    data-ui-lang={code}
                    onClick={() => onLangChange(code)}
                  >
                    {t(labelKey)}
                  </button>
                ))}
              </div>
            </div>
            {hasInspectorBridge && (
              <div class="pref-row">
                <div style={{ flex: "1 1 260px", minWidth: 0 }}>
                  <label class="pref-row-label" for="ui-web-inspector">{t("webInspectorLabel")}</label>
                  <div class="field-hint" style={{ marginTop: "4px" }}>{t("webInspectorHint")}</div>
                </div>
                <label class="toggle">
                  <input
                    type="checkbox"
                    id="ui-web-inspector"
                    checked={webInspector}
                    onChange={(e) => onWebInspectorChange((e.currentTarget as HTMLInputElement).checked)}
                  />
                  <span class="toggle-track"><span class="toggle-thumb" /></span>
                  <span>{webInspector ? t("enabled") : t("disabled")}</span>
                </label>
              </div>
            )}
          </div>
          <div class="field-hint" style={{ marginTop: "8px" }}>{t("languageHint")}</div>
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h2 class="card-title">{t("globalProxyTitle")}</h2>
              <div class="card-subtitle">{t("globalProxySubtitle")}</div>
            </div>
            <label class="toggle">
              <input
                type="checkbox"
                id="global-proxy-enabled"
                checked={proxy.enabled}
                onChange={(e) =>
                  onDraftChange((prev) => ({
                    ...prev,
                    proxy: { ...prev.proxy, enabled: (e.currentTarget as HTMLInputElement).checked },
                  }))
                }
              />
              <span class="toggle-track"><span class="toggle-thumb" /></span>
              <span>{proxy.enabled ? t("enabled") : t("disabled")}</span>
            </label>
          </div>
          <div class="notice info" style={{ marginBottom: "14px" }}>
            <div><strong>{t("proxyScopeLabel")}</strong>{t("proxyScopeBody")}</div>
          </div>
          {missingGlobalUrl && (
            <div id="gp-required-error" class="notice error" style={{ marginBottom: "12px" }}>
              {t("globalProxyRequiredError")}
            </div>
          )}
          <ProxyFieldsForm
            idPrefix="gp"
            values={proxy}
            t={t}
            showSchemeHint
            onChange={(key, value) =>
              onDraftChange((prev) => ({ ...prev, proxy: { ...prev.proxy, [key]: value } }))
            }
          />
        </div>
      </div>
    );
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
    const maxInvalid = isMaxSubagentsInvalid(profile.max_concurrent_subagents);
    const cliProxy = profile.proxy;
    const hasConfiguredWorkMode = WORK_MODE_POOLS.some((pool) => profile[pool.key].length > 0);
    const probeNoticeClass =
      probe.status === "completed" ? "success" : probe.status === "failed" ? "error" : probe.status === "cancelled" ? "warning" : "info";
    const catalogLoaded = Boolean(modelState.fetchedAt);

    const renderPoolBox = (pool: { key: ModelPoolKey; title: string; descKey: string; shortKey: string }) => {
      const selectedIds = profile[pool.key];
      const isFallbackPool = pool.key === "fallback_models";
      return (
        <div
          key={pool.key}
          id={isFallbackPool ? "pool-fallback-models" : undefined}
          class={`pool-box ${dragOverPool === pool.key ? "pool-drop-active" : ""}`}
          style={isFallbackPool ? { borderStyle: "dashed" } : undefined}
          onDragOver={(e) => {
            const src = dragSourceRef.current;
            if (!src || src.cli !== cliId) return;
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = src.type === "pool" && src.poolKey === pool.key ? "move" : "copy";
            if (dragOverPool !== pool.key) setDragOverPool(pool.key);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverPool((prev) => (prev === pool.key ? null : prev));
          }}
          onDrop={(e) => {
            const src = dragSourceRef.current;
            if (!src || src.cli !== cliId) return;
            e.preventDefault();
            clearDragMarkers();
            if (src.type === "catalog" || src.poolKey !== pool.key) insertPoolItem(cliId, pool.key, src.modelId);
            else if (selectedIds.length > 1) movePoolItem(cliId, pool.key, src.index, selectedIds.length - 1);
          }}
        >
          <div class="pool-header">
            <div>
              <div class="pool-title">
                <span class="mono">{pool.title}</span>
                {isFallbackPool && <span class="badge">{t("poolFallbackTitle")}</span>}
                <span class="badge">{t("poolCount", { count: selectedIds.length })}</span>
              </div>
              <div class="pool-desc">{t(pool.descKey)}</div>
            </div>
          </div>
          {selectedIds.length ? (
            <div class="pool-list">
              {selectedIds.map((modelId, index) => {
                const info = modelMap.get(modelId);
                const displayName = info?.display_name && info.display_name !== modelId ? info.display_name : "";
                const itemKey = `${pool.key}:${index}:${modelId}`;
                return (
                  <div
                    key={`${pool.key}:${modelId}`}
                    class={`pool-item ${draggingKey === itemKey ? "dragging" : ""} ${dragOverItemKey === itemKey ? "drag-over" : ""}`}
                    draggable
                    onDragStart={(e) => {
                      dragSourceRef.current = { type: "pool", cli: cliId, poolKey: pool.key, index, modelId };
                      setDraggingKey(itemKey);
                      if (e.dataTransfer) {
                        e.dataTransfer.effectAllowed = "copyMove";
                        e.dataTransfer.setData("text/plain", modelId);
                      }
                    }}
                    onDragEnd={clearDragMarkers}
                    onDragOver={(e) => {
                      const src = dragSourceRef.current;
                      if (!src || src.cli !== cliId) return;
                      e.preventDefault();
                      if (e.dataTransfer) e.dataTransfer.dropEffect = src.type === "pool" && src.poolKey === pool.key ? "move" : "copy";
                      if (dragOverItemKey !== itemKey) setDragOverItemKey(itemKey);
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOverItemKey((prev) => (prev === itemKey ? null : prev));
                    }}
                    onDrop={(e) => {
                      const src = dragSourceRef.current;
                      if (!src || src.cli !== cliId) return;
                      e.preventDefault();
                      e.stopPropagation();
                      clearDragMarkers();
                      if (src.type === "pool" && src.poolKey === pool.key) movePoolItem(cliId, pool.key, src.index, index);
                      else insertPoolItem(cliId, pool.key, src.modelId, index);
                    }}
                  >
                    <div class="pool-item-left">
                      <span class="drag-handle" title={t("poolDragHint")}>⋮⋮</span>
                      <span class="priority-rank mono">#{index + 1}</span>
                      <div class="model-name-wrap">
                        <span class="model-id">{modelId}</span>
                        {displayName && <span class="model-display">{displayName}</span>}
                        {catalogLoaded && !info && (
                          <span class="badge warn" title={t("poolMissingTitle")}>{t("poolMissingBadge")}</span>
                        )}
                      </div>
                    </div>
                    <div class="pool-item-actions">
                      <button type="button" class="btn btn-icon" disabled={index === 0} title={t("moveUp")} onClick={() => movePoolItem(cliId, pool.key, index, index - 1)}>↑</button>
                      <button type="button" class="btn btn-icon" disabled={index === selectedIds.length - 1} title={t("moveDown")} onClick={() => movePoolItem(cliId, pool.key, index, index + 1)}>↓</button>
                      <button type="button" class="btn btn-icon btn-danger" title={t("remove")} onClick={() => removePoolItem(cliId, pool.key, index)}>×</button>
                    </div>
                  </div>
                );
              })}
            </div>
          ) : (
            <div class="pool-empty">{t("poolEmpty", { short: t(pool.shortKey) })}</div>
          )}
        </div>
      );
    };

    return (
      <div class="content-container">
        <div class="card">
          <div class="card-header" style={{ marginBottom: 0 }}>
            <div>
              <h2 class="card-title">
                <span>{adapter.display_name || cliId}</span>
                <span class="version-pill mono">{cliId}</span>
                {modelState.version && <span class="version-pill mono">CLI {modelState.version}</span>}
              </h2>
              <div class="card-subtitle">
                {modelState.fetchedAt
                  ? t("cliLoadedModels", { count: visibleModels.length, time: formatFetchedAt(modelState.fetchedAt, lang) })
                  : t("cliClickRefresh")}
              </div>
            </div>
            <div class="header-actions">
              <button type="button" class="btn" id="btn-refresh-models" disabled={modelState.loading} onClick={() => void handleRefreshModels(cliId)}>
                {modelState.loading ? t("refreshingModels") : t("refreshModels")}
              </button>
              <label class="toggle">
                <input
                  type="checkbox"
                  id="cli-enabled"
                  checked={profile.enabled}
                  onChange={(e) =>
                    updateCliProfile(cliId, (prev) => ({
                      ...prev,
                      enabled: (e.currentTarget as HTMLInputElement).checked,
                    }))
                  }
                />
                <span class="toggle-track"><span class="toggle-thumb" /></span>
                <span>{profile.enabled ? t("enabled") : t("disabled")}</span>
              </label>
            </div>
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
                <span>{t("autoTriggerTitle")}</span>
                <span class="badge mono">auto_trigger</span>
              </div>
              <div class="card-subtitle">{t("autoTriggerDesc")}</div>
              {!profile.enabled ? (
                <div class="field-hint" id="cli-auto-trigger-hint" style={{ marginTop: "4px" }}>
                  {t("autoTriggerRequiresEnabledHint")}
                </div>
              ) : !hasConfiguredWorkMode ? (
                <div class="field-hint" id="cli-auto-trigger-hint" style={{ marginTop: "4px" }}>
                  {t("autoTriggerRequiresPoolHint")}
                </div>
              ) : null}
            </div>
            <label
              class="toggle"
              style={!profile.enabled ? { opacity: 0.52, cursor: "not-allowed" } : undefined}
            >
              <input
                type="checkbox"
                id="cli-auto-trigger"
                aria-label={t("autoTriggerTitle")}
                checked={profile.auto_trigger}
                disabled={!profile.enabled}
                onChange={(e) =>
                  updateCliProfile(cliId, (prev) => ({
                    ...prev,
                    auto_trigger: (e.currentTarget as HTMLInputElement).checked,
                  }))
                }
              />
              <span class="toggle-track"><span class="toggle-thumb" /></span>
              <span>{profile.auto_trigger ? t("autoTriggerEnabled") : t("autoTriggerDisabled")}</span>
            </label>
          </div>
          {modelState.error && (
            <div class="notice error" style={{ marginTop: "12px" }}>{t("modelDiscoverFailed", { err: modelState.error })}</div>
          )}
        </div>

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">
                <span>{t("capacityTitle")}</span>
                <span class="badge mono">max_concurrent_subagents</span>
              </h3>
              <div class="card-subtitle">{t("capacitySubtitle")}</div>
            </div>
          </div>
          <div class="capacity-row">
            <input
              id="cli-max-subagents"
              type="number" min={1} max={20} step={1} placeholder="3"
              class={`input capacity-input mono ${maxInvalid ? "invalid" : ""}`}
              value={profile.max_concurrent_subagents === "" ? "" : String(profile.max_concurrent_subagents)}
              onInput={(e) => {
                const val = trimStr((e.currentTarget as HTMLInputElement).value);
                const parsed = Number(val);
                updateCliProfile(cliId, (prev) => ({
                  ...prev,
                  max_concurrent_subagents: val === "" ? "" : Number.isFinite(parsed) ? parsed : (val as unknown as number),
                }));
              }}
            />
            {adapter.supports_subagent_test ? (
              probe.status === "running" ? (
                <button type="button" id="btn-cancel-probe" class="btn btn-danger" onClick={() => void handleCancelProbe(cliId)}>
                  {t("cancelProbe")}
                </button>
              ) : (
                <button type="button" id="btn-start-probe" class="btn" onClick={() => void handleStartProbe(cliId)}>
                  {t("startProbe")}
                </button>
              )
            ) : (
              <span class="field-hint">{t("probeUnsupported")}</span>
            )}
          </div>
          {maxInvalid && <div id="cli-max-subagents-error" class="field-error" style={{ marginTop: "6px" }}>{t("maxSubagentsError")}</div>}
          {probe.status !== "idle" && probe.message && (
            <div class={`notice ${probeNoticeClass}`} style={{ marginTop: "10px" }}>{probe.message}</div>
          )}
        </div>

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
                <button type="button" id="btn-catalog-refresh" class="btn btn-sm" disabled={modelState.loading} onClick={() => void handleRefreshModels(cliId)}>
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
                    <button type="button" class="btn btn-sm" onClick={() => void handleRefreshModels(cliId)}>{t("catalogRetry")}</button>
                  </div>
                ) : !visibleModels.length ? (
                  <div class="catalog-empty">
                    <div style={{ marginBottom: "8px" }}>{t("catalogEmpty")}</div>
                    <button type="button" class="btn btn-sm" onClick={() => void handleRefreshModels(cliId)}>{t("catalogFetchNow")}</button>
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

        <div class="card">
          <div class="card-header">
            <div>
              <h3 class="card-title">{t("cliProxyTitle")}</h3>
              <div class="card-subtitle">{t("cliProxySubtitle")}</div>
            </div>
            <button type="button" id="btn-test-proxy-refresh" class="btn btn-sm" disabled={modelState.loading} onClick={() => void handleRefreshModels(cliId)}>
              {modelState.loading ? t("testProxyRefreshing") : t("testProxyRefresh")}
            </button>
          </div>
          <div style={{ marginBottom: "12px" }}>
            <div class="segmented" role="radiogroup" aria-label={t("cliProxyTitle")}>
              {([["inherit", "proxyModeInherit"], ["custom", "proxyModeCustom"], ["direct", "proxyModeDirect"]] as const).map(([mode, labelKey]) => (
                <button
                  key={mode}
                  type="button"
                  class={cliProxy.mode === mode ? "active" : ""}
                  onClick={() => updateCliProfile(cliId, (prev) => ({ ...prev, proxy: { ...prev.proxy, mode } }))}
                >
                  {t(labelKey)}
                </button>
              ))}
            </div>
          </div>
          {cliProxy.mode === "inherit" ? (
            <div class="notice">{renderGlobalProxySummary()}</div>
          ) : cliProxy.mode === "direct" ? (
            <div class="notice warning">{t("proxyDirectNotice")}</div>
          ) : (
            <ProxyFieldsForm
              idPrefix="cp"
              values={cliProxy}
              t={t}
              onChange={(key, value) =>
                updateCliProfile(cliId, (prev) => ({ ...prev, proxy: { ...prev.proxy, [key]: value } }))
              }
            />
          )}
        </div>
      </div>
    );
  };

  return isSettingsTab ? renderSettingsView() : renderCliView(activeAdapter);
}
