import crypto from "node:crypto";
import fs from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  createCliAdapterRegistrySnapshot,
  parseCliId,
  type CliAdapterProvider,
  type CliId,
} from "../adapters/registry.js";
import { loadConfig, type Config } from "../lib/config.js";
import type { InsightsHostFilter, InsightsRange } from "../lib/insights-types.js";
import { loadUiModelCache, type CachedCliModelCatalog } from "../lib/model-cache.js";
import { batonHomeDir, configPath, packageRoot } from "../lib/paths.js";
import {
  normalizeCliProxy,
  normalizeGlobalProxy,
  redactProxyCredentials,
  resolveEffectiveProxyFromParts,
  type CliProxySettings,
  type GlobalProxySettings,
} from "../lib/proxy.js";
import type { CodedError, UnknownRecord } from "../types.js";

const MAX_JSON_BODY_BYTES = 1024 * 1024;
const VALID_INSIGHTS_RANGES = new Set<InsightsRange>(["7d", "30d", "all"]);
const BASE_INSIGHTS_HOSTS = new Set<string>(["all", "codex", "agy"]);

export interface UiAdapterSummary {
  id: string;
  display_name: string;
  supports_subagent_test: boolean;
}

export type UiTheme = "system" | "light" | "dark";

export const ALLOWED_INSIGHTS_REFRESH_SECS = [0, 15, 30, 60, 300] as const;
export const ALLOWED_INSIGHTS_PAGE_SIZES = [5, 10, 20, 50] as const;

export interface UiPrefs {
  lang?: "zh-CN" | "en";
  theme?: UiTheme;
  insightsRefreshSec?: number;
  insightsPageSize?: number;
  lastActiveTab?: string;
  webInspector?: boolean;
}

export interface UiStatePayload {
  initialized: boolean;
  version: string;
  homeDir: string;
  configPath: string;
  config: Config | null;
  adapters: UiAdapterSummary[];
  uiPrefs: UiPrefs;
  modelCatalogCache: Record<string, CachedCliModelCatalog>;
}

/** HTTP error carrying an explicit status code for JSON error responses. */
export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function readPackageVersion(): string {
  try {
    const raw = JSON.parse(
      fs.readFileSync(path.join(packageRoot(), "package.json"), "utf8"),
    ) as UnknownRecord;
    if (typeof raw.version === "string" && raw.version.trim()) {
      return raw.version.trim();
    }
  } catch {
    // Fall back to release version if package.json cannot be read.
  }
  return "2.0.3";
}

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function safeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(`${JSON.stringify(payload)}\n`);
}

export function sendHtml(res: ServerResponse, status: number, html: string): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(html);
}

export function sendError(res: ServerResponse, status: number, error: unknown): void {
  const rawMessage = error instanceof Error ? error.message : String(error);
  sendJson(res, status, { error: redactProxyCredentials(rawMessage) });
}

export async function readOptionalJsonBody(req: IncomingMessage): Promise<UnknownRecord | undefined> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, "Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
  if (!isRecord(parsed)) {
    throw new HttpError(400, "Invalid request body: expected JSON object");
  }
  return parsed;
}

export function loadSavedConfigOptional(cwd: string, env: NodeJS.ProcessEnv): Config | null {
  try {
    return loadConfig(cwd, { env });
  } catch (error) {
    if ((error as CodedError)?.code === "BATON_NOT_INITIALIZED") {
      return null;
    }
    throw error;
  }
}

function uiPrefsPath(env: NodeJS.ProcessEnv): string {
  return path.join(batonHomeDir(env), "ui-prefs.json");
}

export function loadUiPrefs(env: NodeJS.ProcessEnv): UiPrefs {
  const file = uiPrefsPath(env);
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as UnknownRecord;
    if (isRecord(raw)) {
      const prefs: UiPrefs = {};
      if (raw.lang === "zh-CN" || raw.lang === "en") {
        prefs.lang = raw.lang;
      }
      if (raw.theme === "system" || raw.theme === "light" || raw.theme === "dark") {
        prefs.theme = raw.theme;
      }
      if (
        typeof raw.insightsRefreshSec === "number" &&
        (ALLOWED_INSIGHTS_REFRESH_SECS as readonly number[]).includes(raw.insightsRefreshSec)
      ) {
        prefs.insightsRefreshSec = raw.insightsRefreshSec;
      }
      if (
        typeof raw.insightsPageSize === "number" &&
        (ALLOWED_INSIGHTS_PAGE_SIZES as readonly number[]).includes(raw.insightsPageSize)
      ) {
        prefs.insightsPageSize = raw.insightsPageSize;
      }
      if (typeof raw.lastActiveTab === "string" && raw.lastActiveTab.trim() && raw.lastActiveTab.length <= 64) {
        prefs.lastActiveTab = raw.lastActiveTab.trim();
      }
      if (typeof raw.webInspector === "boolean") {
        prefs.webInspector = raw.webInspector;
      }
      return prefs;
    }
  } catch {
    // ignore malformed prefs file
  }
  return {};
}

export function saveUiPrefs(env: NodeJS.ProcessEnv, prefs: UiPrefs): UiPrefs {
  const normalized: UiPrefs = {};
  if (prefs.lang !== undefined) {
    if (prefs.lang !== "zh-CN" && prefs.lang !== "en") {
      throw new HttpError(400, "Invalid lang: expected zh-CN or en");
    }
    normalized.lang = prefs.lang;
  }
  if (prefs.theme !== undefined) {
    if (prefs.theme !== "system" && prefs.theme !== "light" && prefs.theme !== "dark") {
      throw new HttpError(400, "Invalid theme: expected system, light, or dark");
    }
    normalized.theme = prefs.theme;
  }
  if (prefs.insightsRefreshSec !== undefined) {
    if (
      typeof prefs.insightsRefreshSec !== "number" ||
      !(ALLOWED_INSIGHTS_REFRESH_SECS as readonly number[]).includes(prefs.insightsRefreshSec)
    ) {
      throw new HttpError(400, "Invalid insightsRefreshSec: expected one of 0, 15, 30, 60, 300");
    }
    normalized.insightsRefreshSec = prefs.insightsRefreshSec;
  }
  if (prefs.insightsPageSize !== undefined) {
    if (
      typeof prefs.insightsPageSize !== "number" ||
      !(ALLOWED_INSIGHTS_PAGE_SIZES as readonly number[]).includes(prefs.insightsPageSize)
    ) {
      throw new HttpError(400, "Invalid insightsPageSize: expected one of 5, 10, 20, 50");
    }
    normalized.insightsPageSize = prefs.insightsPageSize;
  }
  if (prefs.lastActiveTab !== undefined) {
    if (typeof prefs.lastActiveTab !== "string" || !prefs.lastActiveTab.trim() || prefs.lastActiveTab.length > 64) {
      throw new HttpError(400, "Invalid lastActiveTab: expected a non-empty string");
    }
    normalized.lastActiveTab = prefs.lastActiveTab.trim();
  }
  if (prefs.webInspector !== undefined) {
    if (typeof prefs.webInspector !== "boolean") {
      throw new HttpError(400, "Invalid webInspector: expected a boolean");
    }
    normalized.webInspector = prefs.webInspector;
  }
  const file = uiPrefsPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(temp, `${JSON.stringify(normalized, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(temp, file);
  } finally {
    if (fs.existsSync(temp)) fs.unlinkSync(temp);
  }
  return normalized;
}

export function buildStatePayload(
  cwd: string,
  env: NodeJS.ProcessEnv,
  version: string,
  adapterProvider?: CliAdapterProvider,
): UiStatePayload {
  const config = loadSavedConfigOptional(cwd, env);
  const snapshot = createCliAdapterRegistrySnapshot(env);
  const adapters: UiAdapterSummary[] = snapshot.discovered.map((item) => {
    const id = item.manifest.adapter.id;
    let supportsSubagentTest = Boolean(item.testSubagents);
    if (adapterProvider) {
      try {
        supportsSubagentTest = Boolean(adapterProvider(id).testSubagents);
      } catch {
        supportsSubagentTest = Boolean(item.testSubagents);
      }
    }
    return {
      id,
      display_name: item.manifest.adapter.display_name,
      supports_subagent_test: supportsSubagentTest,
    };
  });
  const allCache = loadUiModelCache(env);
  const modelCatalogCache: Record<string, CachedCliModelCatalog> = {};
  for (const adapter of adapters) {
    if (Object.prototype.hasOwnProperty.call(allCache, adapter.id)) {
      modelCatalogCache[adapter.id] = allCache[adapter.id];
    }
  }
  return {
    initialized: config !== null,
    version,
    homeDir: batonHomeDir(env),
    configPath: configPath(cwd, { env }),
    config,
    adapters,
    uiPrefs: loadUiPrefs(env),
    modelCatalogCache,
  };
}

export function resolveDraftEffectiveProxy(
  body: UnknownRecord | undefined,
  savedConfig: Config | null,
  cli: CliId,
) {
  let globalProxy: GlobalProxySettings | undefined = savedConfig?.proxy;
  let cliProxy: CliProxySettings | undefined = savedConfig?.cli?.[cli]?.proxy;

  if (body && body.proxy !== undefined && body.proxy !== null) {
    try {
      globalProxy = normalizeGlobalProxy(body.proxy);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  }
  if (body && body.cliProxy !== undefined && body.cliProxy !== null) {
    try {
      cliProxy = normalizeCliProxy(body.cliProxy, cli);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
  }
  return resolveEffectiveProxyFromParts(globalProxy, cliProxy);
}

export function parseInsightsRangeParam(raw: string | null): InsightsRange {
  if (raw === null || raw.trim() === "") return "7d";
  const normalized = raw.trim() as InsightsRange;
  if (!VALID_INSIGHTS_RANGES.has(normalized)) {
    throw new HttpError(400, "Invalid range parameter: expected 7d, 30d, or all");
  }
  return normalized;
}

export function parseInsightsHostParam(
  raw: string | null,
  env: NodeJS.ProcessEnv = process.env,
): InsightsHostFilter {
  if (raw === null || raw.trim() === "") return "all";
  const normalized = raw.trim().toLowerCase();
  if (BASE_INSIGHTS_HOSTS.has(normalized)) return normalized;
  const snapshot = createCliAdapterRegistrySnapshot(env);
  if (snapshot.adapters.some((adapter) => adapter.id === normalized)) {
    return normalized;
  }
  const allowed = [
    "all",
    ...new Set(["codex", "agy", ...snapshot.adapters.map((adapter) => adapter.id)]),
  ];
  throw new HttpError(400, `Invalid host parameter: expected ${allowed.join(", ")}`);
}

export function resolveValidatedCli(
  rawSegment: string,
  env: NodeJS.ProcessEnv,
): { cli: CliId; snapshot: ReturnType<typeof createCliAdapterRegistrySnapshot> } {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new HttpError(400, "Invalid CLI identifier encoding");
  }
  const snapshot = createCliAdapterRegistrySnapshot(env);
  try {
    const cli = parseCliId(decoded, env, snapshot);
    return { cli, snapshot };
  } catch (error) {
    throw new HttpError(404, error instanceof Error ? error.message : String(error));
  }
}
