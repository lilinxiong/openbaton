import type {
  BatonConfig,
  CliProfileSettings,
  CliProxyMode,
  CliProxySettings,
  DiscoverModelsRequest,
  GlobalProxySettings,
  ModelPoolKey,
  ProxyFields,
  TranslateFn,
  UiAdapterSummary,
  UiCliProfile,
  UiCliProxy,
  UiDraftConfig,
  UiGlobalProxy,
  WatchdogIntervalSec,
  WorkModePoolKey,
} from "../types";
import { hasGlobalProxyUrl, trimStr, validateProxyUrl } from "../components/ProxyFieldsForm";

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

export const ALL_MODEL_POOLS: ReadonlyArray<{
  key: ModelPoolKey;
  title: string;
  descKey: string;
  shortKey: string;
}> = [...WORK_MODE_POOLS, FALLBACK_POOL];

export const WATCHDOG_OPTION_I18N_KEY: Record<WatchdogIntervalSec, string> = {
  0: "watchdogOption0",
  60: "watchdogOption60",
  90: "watchdogOption90",
  120: "watchdogOption120",
  180: "watchdogOption180",
  300: "watchdogOption300",
};

const PROXY_URL_FIELDS = [
  ["http_proxy", "HTTP Proxy"],
  ["https_proxy", "HTTPS Proxy"],
  ["all_proxy", "ALL Proxy"],
] as const;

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

export function serializeCliProxyDraft(cliProxy: UiCliProxy): CliProxySettings {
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

export function isMaxSubagentsInvalid(maxVal: number | ""): boolean {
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
