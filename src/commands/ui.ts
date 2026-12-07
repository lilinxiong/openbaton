import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { CliModel } from "../adapters/contract.js";
import {
  createCliAdapterRegistrySnapshot,
  getCliAdapter,
  parseCliId,
  type CliAdapterProvider,
  type CliId,
} from "../adapters/registry.js";
import {
  launchAppWindow,
  resolveChromiumBrowser,
  type LaunchAppWindowOptions,
  type LaunchAppWindowResult,
} from "../lib/app-window.js";
import {
  isMacOsNativeShellAvailable,
  MACOS_APP_BUILD_TIMEOUT_MS,
} from "../lib/macos-app.js";
import {
  loadConfig,
  MAX_SUBAGENTS,
  normalizeConfig,
  saveConfig,
  validateSubagents,
  type Config,
} from "../lib/config.js";
import {
  loadUiModelCache,
  trySaveUiModelCacheEntry,
  type CachedCliModelCatalog,
} from "../lib/model-cache.js";
import { batonHomeDir, configPath, packageRoot } from "../lib/paths.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  normalizeCliProxy,
  normalizeGlobalProxy,
  redactProxyCredentials,
  resolveEffectiveProxyFromParts,
  type CliProxySettings,
  type GlobalProxySettings,
} from "../lib/proxy.js";
import type { CodedError, UnknownRecord, WritableLike } from "../types.js";
import { buildInsightsReport } from "../lib/insights.js";
import type {
  BuildInsightsOptions,
  InsightsHostFilter,
  InsightsRange,
  InsightsReport,
} from "../lib/insights-types.js";
import { renderUiPage } from "../ui/page.js";
import { initProject } from "./init.js";

export const DEFAULT_UI_IDLE_GRACE_MS = 3000;
export const DEFAULT_UI_STARTUP_GRACE_MS = 15_000;
export const DEFAULT_UI_HEARTBEAT_MS = 15_000;
export const DEFAULT_UI_LAUNCH_BUFFER_MS = 15_000;
export const DEFAULT_UI_BACKGROUND_HANDSHAKE_MS =
  MACOS_APP_BUILD_TIMEOUT_MS + DEFAULT_UI_STARTUP_GRACE_MS + DEFAULT_UI_LAUNCH_BUFFER_MS;
const MAX_JSON_BODY_BYTES = 1024 * 1024;

export interface UiAdapterSummary {
  id: string;
  display_name: string;
  supports_subagent_test: boolean;
}

export type { CachedCliModelCatalog };

export type UiTheme = "system" | "light" | "dark";

export const ALLOWED_INSIGHTS_REFRESH_SECS = [0, 15, 30, 60, 300] as const;
export const ALLOWED_INSIGHTS_PAGE_SIZES = [5, 10, 20, 50] as const;

export interface UiPrefs {
  lang?: "zh-CN" | "en";
  theme?: UiTheme;
  insightsRefreshSec?: number;
  insightsPageSize?: number;
  lastActiveTab?: string;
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

export interface StartUiServerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  port?: number;
  token?: string;
  version?: string;
  adapterProvider?: CliAdapterProvider;
  insightsProvider?: (options: BuildInsightsOptions) => InsightsReport | Promise<InsightsReport>;
  idleGraceMs?: number;
  heartbeatIntervalMs?: number;
  autoShutdown?: boolean;
}

export interface UiServer {
  readonly server: http.Server;
  readonly port: number;
  readonly token: string;
  readonly origin: string;
  readonly url: string;
  readonly clientCount: () => number;
  readonly hasHadSseClient: () => boolean;
  readonly onSseConnect: (listener: () => void) => () => void;
  readonly close: () => Promise<void>;
  readonly waitForClose: () => Promise<void>;
}

export interface ParsedUiArgs {
  browser?: string;
  port?: number;
  foreground?: boolean;
}

export interface UiCommandOptions {
  cwd?: string;
  stdout?: WritableLike;
  stderr?: WritableLike;
  env?: NodeJS.ProcessEnv;
  version?: string;
  adapterProvider?: CliAdapterProvider;
  idleGraceMs?: number;
  startupGraceMs?: number;
  heartbeatIntervalMs?: number;
  launchAppWindow?: (url: string, options?: LaunchAppWindowOptions) => LaunchAppWindowResult;
  spawnBackgroundImpl?: typeof spawn;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function readPackageVersion(): string {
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

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeTokenEquals(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(`${JSON.stringify(payload)}\n`);
}

function sendHtml(res: ServerResponse, status: number, html: string): void {
  if (res.writableEnded) return;
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(html);
}

function sendError(res: ServerResponse, status: number, error: unknown): void {
  const rawMessage = error instanceof Error ? error.message : String(error);
  sendJson(res, status, { error: redactProxyCredentials(rawMessage) });
}

async function readOptionalJsonBody(req: IncomingMessage): Promise<UnknownRecord | undefined> {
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

function loadSavedConfigOptional(cwd: string, env: NodeJS.ProcessEnv): Config | null {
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

function loadUiPrefs(env: NodeJS.ProcessEnv): UiPrefs {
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
      return prefs;
    }
  } catch {
    // ignore malformed prefs file
  }
  return {};
}

function saveUiPrefs(env: NodeJS.ProcessEnv, prefs: UiPrefs): UiPrefs {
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

function buildStatePayload(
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

function resolveDraftEffectiveProxy(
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

const VALID_INSIGHTS_RANGES = new Set<InsightsRange>(["7d", "30d", "all"]);
const VALID_INSIGHTS_HOSTS = new Set<InsightsHostFilter>(["all", "codex", "agy"]);

function parseInsightsRangeParam(raw: string | null): InsightsRange {
  if (raw === null || raw.trim() === "") return "7d";
  const normalized = raw.trim() as InsightsRange;
  if (!VALID_INSIGHTS_RANGES.has(normalized)) {
    throw new HttpError(400, "Invalid range parameter: expected 7d, 30d, or all");
  }
  return normalized;
}

function parseInsightsHostParam(raw: string | null): InsightsHostFilter {
  if (raw === null || raw.trim() === "") return "all";
  const normalized = raw.trim() as InsightsHostFilter;
  if (!VALID_INSIGHTS_HOSTS.has(normalized)) {
    throw new HttpError(400, "Invalid host parameter: expected all, codex, or agy");
  }
  return normalized;
}

function resolveValidatedCli(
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

export function parseUiArgs(args: string[]): ParsedUiArgs {
  let browser: string | undefined;
  let port: number | undefined;
  let foreground = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) {
      throw new Error(`unknown argument: ${arg}`);
    }
    const key = arg.slice(2);
    if (key === "foreground") {
      foreground = true;
      continue;
    }
    if (key !== "browser" && key !== "port") {
      throw new Error(`unknown option: ${arg}`);
    }
    const next = args[index + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`${arg} requires a value`);
    }
    index += 1;

    if (key === "browser") {
      const trimmed = next.trim();
      if (!trimmed) {
        throw new Error("--browser must not be empty");
      }
      browser = trimmed;
    } else {
      const trimmed = next.trim();
      const parsed = Number(trimmed);
      if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65_535) {
        throw new Error("--port must be an integer from 0 to 65535");
      }
      port = parsed;
    }
  }

  return {
    ...(browser !== undefined ? { browser } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(foreground ? { foreground: true } : {}),
  };
}

export async function startUiServer(options: StartUiServerOptions = {}): Promise<UiServer> {
  const cwd = options.cwd || process.cwd();
  const env = options.env || process.env;
  const requestedPort = options.port ?? 0;
  if (!Number.isSafeInteger(requestedPort) || requestedPort < 0 || requestedPort > 65_535) {
    throw new Error("--port must be an integer from 0 to 65535");
  }
  const token = options.token || crypto.randomBytes(32).toString("hex");
  const version = options.version || readPackageVersion();
  const idleGraceMs = options.idleGraceMs ?? DEFAULT_UI_IDLE_GRACE_MS;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_UI_HEARTBEAT_MS;
  const autoShutdown = options.autoShutdown ?? true;

  const sseClients = new Set<ServerResponse>();
  const sseConnectListeners = new Set<() => void>();
  const activeProbes = new Map<
    CliId,
    { controller: AbortController; finalized: boolean }
  >();

  let boundPort = requestedPort;
  let hadSseClient = false;
  let idleTimer: NodeJS.Timeout | null = null;
  let heartbeatTimer: NodeJS.Timeout | null = null;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let resolveClosed!: () => void;
  const closedPromise = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });

  function clearIdleTimer(): void {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown(): void {
    if (!autoShutdown || closing || !hadSseClient || sseClients.size > 0) return;
    clearIdleTimer();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!closing && sseClients.size === 0) {
        void close();
      }
    }, idleGraceMs);
    idleTimer.unref?.();
  }

  function writeSseEvent(res: ServerResponse, eventName: string, data: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  function broadcastSse(eventName: string, data: unknown): void {
    for (const client of sseClients) {
      try {
        writeSseEvent(client, eventName, data);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      if (error instanceof HttpError) {
        sendError(res, error.status, error.message);
      } else {
        sendError(res, 500, error);
      }
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const expectedHost = `127.0.0.1:${boundPort}`;
    const expectedOrigin = `http://${expectedHost}`;

    if (req.headers.host !== expectedHost) {
      sendJson(res, 403, { error: "Forbidden: invalid Host header" });
      return;
    }
    if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) {
      sendJson(res, 403, { error: "Forbidden: invalid Origin header" });
      return;
    }

    const url = new URL(req.url || "/", expectedOrigin);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (pathname === "/favicon.png" || pathname === "/favicon.ico") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const logoFile = path.join(packageRoot(), "assets", "logo.png");
      try {
        const iconBytes = fs.readFileSync(logoFile);
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(iconBytes);
      } catch {
        sendJson(res, 404, { error: "Icon not found" });
      }
      return;
    }

    if (pathname === "/") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const queryToken = url.searchParams.get("token");
      if (!queryToken || !safeTokenEquals(queryToken, token)) {
        sendJson(res, 401, { error: "Unauthorized: invalid or missing token" });
        return;
      }
      const initialPrefs = loadUiPrefs(env);
      sendHtml(
        res,
        200,
        renderUiPage({
          token,
          version,
          initialLang: initialPrefs.lang,
          initialTheme: initialPrefs.theme,
          initialInsightsRefreshSec: initialPrefs.insightsRefreshSec,
          initialInsightsPageSize: initialPrefs.insightsPageSize,
          initialActiveTab: initialPrefs.lastActiveTab,
        }),
      );
      return;
    }

    if (!pathname.startsWith("/api/")) {
      sendJson(res, 404, { error: "Not found" });
      return;
    }

    if (pathname === "/api/events") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const queryToken = url.searchParams.get("token");
      const headerToken = typeof req.headers["x-baton-token"] === "string" ? req.headers["x-baton-token"] : null;
      const presentedToken = queryToken !== null ? queryToken : headerToken;
      if (!presentedToken || !safeTokenEquals(presentedToken, token)) {
        sendJson(res, 401, { error: "Unauthorized: invalid or missing token" });
        return;
      }
      if (closing) {
        sendJson(res, 503, { error: "Server is shutting down" });
        return;
      }

      clearIdleTimer();
      hadSseClient = true;
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
      });
      sseClients.add(res);
      writeSseEvent(res, "lifecycle", { type: "connected" });

      for (const listener of sseConnectListeners) {
        try {
          listener();
        } catch {
          // Listener errors must not break SSE setup.
        }
      }

      const cleanup = () => {
        if (!sseClients.delete(res)) return;
        scheduleIdleShutdown();
      };
      req.on("close", cleanup);
      res.on("close", cleanup);
      res.on("error", cleanup);
      return;
    }

    const headerToken = req.headers["x-baton-token"];
    if (typeof headerToken !== "string" || !safeTokenEquals(headerToken, token)) {
      sendJson(res, 401, { error: "Unauthorized: invalid or missing X-Baton-Token" });
      return;
    }

    if (pathname === "/api/state") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      sendJson(res, 200, buildStatePayload(cwd, env, version, options.adapterProvider));
      return;
    }

    if (pathname === "/api/insights") {
      if (method !== "GET") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const range = parseInsightsRangeParam(url.searchParams.get("range"));
      const host = parseInsightsHostParam(url.searchParams.get("host"));
      const reportBuilder = options.insightsProvider || buildInsightsReport;
      const report = await reportBuilder({ env, range, host });
      sendJson(res, 200, report);
      return;
    }

    if (pathname === "/api/init") {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      await initProject(cwd, { env });
      sendJson(res, 200, buildStatePayload(cwd, env, version, options.adapterProvider));
      return;
    }

    if (pathname === "/api/ui-prefs") {
      if (method !== "PUT") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const body = await readOptionalJsonBody(req);
      const current = loadUiPrefs(env);
      const next = saveUiPrefs(env, {
        ...current,
        ...(body.lang !== undefined ? { lang: body.lang as UiPrefs["lang"] } : {}),
        ...(body.theme !== undefined ? { theme: body.theme as UiPrefs["theme"] } : {}),
        ...(body.insightsRefreshSec !== undefined
          ? { insightsRefreshSec: Number(body.insightsRefreshSec) }
          : {}),
        ...(body.insightsPageSize !== undefined
          ? { insightsPageSize: Number(body.insightsPageSize) }
          : {}),
        ...(body.lastActiveTab !== undefined
          ? { lastActiveTab: String(body.lastActiveTab) }
          : {}),
      });
      sendJson(res, 200, { ok: true, uiPrefs: next });
      return;
    }

    if (pathname === "/api/config") {
      if (method !== "PUT") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const body = await readOptionalJsonBody(req);
      if (!body || !isRecord(body.config)) {
        throw new HttpError(400, "Invalid request body: expected { config }");
      }
      let normalized: Config;
      try {
        normalized = normalizeConfig(body.config);
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      if (normalized.proxy?.enabled && !hasProxyUrlFields(normalized.proxy)) {
        throw new HttpError(
          400,
          "Global proxy is enabled, so at least one of http_proxy, https_proxy, or all_proxy must be configured",
        );
      }
      let file: string;
      try {
        file = saveConfig(cwd, body.config, { env });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      const config = loadConfig(cwd, { env });
      sendJson(res, 200, { ok: true, config, configPath: file });
      return;
    }

    if (pathname.startsWith("/api/models/")) {
      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }
      const rawCli = pathname.slice("/api/models/".length);
      if (!rawCli || rawCli.includes("/")) {
        throw new HttpError(404, "Not found");
      }
      const { cli, snapshot } = resolveValidatedCli(rawCli, env);
      const body = await readOptionalJsonBody(req);
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const effectiveProxy = resolveDraftEffectiveProxy(body, savedConfig, cli);
      const discoveryEnv = applyProxyEnv(env, effectiveProxy);
      const adapter = (options.adapterProvider || ((id: CliId) => getCliAdapter(id, env, snapshot)))(cli);
      let catalog;
      try {
        catalog = await adapter.discoverModels({ cwd, env: discoveryEnv });
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
      if ((catalog.cli && catalog.cli !== cli) || (catalog.adapter_id && catalog.adapter_id !== cli)) {
        throw new HttpError(502, `CATALOG_HOST_MISMATCH: requested ${cli}`);
      }
      const fetchedAt = new Date().toISOString();
      trySaveUiModelCacheEntry(env, cli, {
        version: catalog.version ?? null,
        models: catalog.models,
        fetchedAt,
      });
      sendJson(res, 200, {
        cli,
        version: catalog.version ?? null,
        models: catalog.models,
        fetchedAt,
      });
      return;
    }

    if (pathname.startsWith("/api/test-subagents/")) {
      const rawCli = pathname.slice("/api/test-subagents/".length);
      if (!rawCli || rawCli.includes("/")) {
        throw new HttpError(404, "Not found");
      }
      const { cli, snapshot } = resolveValidatedCli(rawCli, env);

      if (method === "DELETE") {
        const active = activeProbes.get(cli);
        if (!active) {
          sendJson(res, 200, { ok: true, cli, cancelled: false, status: "idle" });
          return;
        }
        active.controller.abort();
        if (!active.finalized) {
          active.finalized = true;
          activeProbes.delete(cli);
          broadcastSse("subagent_test", { cli, status: "cancelled" });
        }
        sendJson(res, 200, { ok: true, cli, cancelled: true, status: "cancelled" });
        return;
      }

      if (method !== "POST") {
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      const adapter = (options.adapterProvider || ((id: CliId) => getCliAdapter(id, env, snapshot)))(cli);
      if (!adapter.testSubagents) {
        throw new HttpError(400, `${cli} does not support subagent capacity testing`);
      }
      if (activeProbes.has(cli)) {
        throw new HttpError(409, `Subagent test is already running for ${cli}`);
      }

      const body = await readOptionalJsonBody(req);
      if (closing) {
        throw new HttpError(503, "Server is shutting down");
      }
      if (activeProbes.has(cli)) {
        throw new HttpError(409, `Subagent test is already running for ${cli}`);
      }
      const savedConfig = loadSavedConfigOptional(cwd, env);
      const effectiveProxy = resolveDraftEffectiveProxy(body, savedConfig, cli);
      const probeEnv = applyProxyEnv(env, effectiveProxy);
      const controller = new AbortController();
      const entry = { controller, finalized: false };
      activeProbes.set(cli, entry);

      broadcastSse("subagent_test", { cli, status: "running" });

      void adapter
        .testSubagents({ cwd, env: probeEnv, signal: controller.signal })
        .then((result) => {
          if (activeProbes.get(cli) === entry) {
            activeProbes.delete(cli);
          }
          if (entry.finalized) return;
          entry.finalized = true;
          if (controller.signal.aborted) {
            broadcastSse("subagent_test", { cli, status: "cancelled" });
            return;
          }
          validateSubagents(result.capacity);
          if (result.ceiling_reached !== (result.capacity === MAX_SUBAGENTS)) {
            throw new Error("invalid test ceiling");
          }
          broadcastSse("subagent_test", {
            cli,
            status: "completed",
            capacity: result.capacity,
            ceiling_reached: result.ceiling_reached,
          });
        })
        .catch((error) => {
          if (activeProbes.get(cli) === entry) {
            activeProbes.delete(cli);
          }
          if (entry.finalized) return;
          entry.finalized = true;
          const rawMessage = error instanceof Error ? error.message : String(error);
          if (
            controller.signal.aborted ||
            rawMessage.includes("SUBAGENT_TEST_CANCELLED") ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            broadcastSse("subagent_test", { cli, status: "cancelled" });
            return;
          }
          broadcastSse("subagent_test", {
            cli,
            status: "failed",
            error: redactProxyCredentials(rawMessage),
          });
        });

      sendJson(res, 202, { ok: true, cli, status: "running" });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  }

  async function close(): Promise<void> {
    if (closePromise) return closePromise;
    closing = true;
    closePromise = (async () => {
      clearIdleTimer();
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
      for (const [cli, active] of activeProbes) {
        active.controller.abort();
        if (!active.finalized) {
          active.finalized = true;
          broadcastSse("subagent_test", { cli, status: "cancelled" });
        }
      }
      activeProbes.clear();
      broadcastSse("lifecycle", { type: "closing" });
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // Ignore already-closed stream errors.
        }
      }
      sseClients.clear();
      sseConnectListeners.clear();

      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      resolveClosed();
    })();
    return closePromise;
  }

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      const addr = server.address() as AddressInfo | null;
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to determine bound UI server port"));
        return;
      }
      boundPort = addr.port;
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(requestedPort, "127.0.0.1");
  });

  if (heartbeatIntervalMs > 0) {
    heartbeatTimer = setInterval(() => {
      broadcastSse("heartbeat", { type: "heartbeat", ts: Date.now() });
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  }

  const origin = `http://127.0.0.1:${boundPort}`;
  const url = `${origin}/?token=${encodeURIComponent(token)}`;

  return {
    server,
    port: boundPort,
    token,
    origin,
    url,
    clientCount: () => sseClients.size,
    hasHadSseClient: () => hadSseClient,
    onSseConnect: (listener) => {
      sseConnectListeners.add(listener);
      return () => {
        sseConnectListeners.delete(listener);
      };
    },
    close,
    waitForClose: () => closedPromise,
  };
}

type UiDaemonIpcMessage =
  | { type: "baton_ui_ready"; origin: string; browser: string }
  | { type: "baton_ui_error"; message: string; code?: string };

function notifyIpc(message: UiDaemonIpcMessage, disconnectAfter = false): void {
  if (typeof process.send !== "function") return;
  try {
    process.send(message, undefined, undefined, () => {
      if (disconnectAfter) {
        try {
          process.disconnect?.();
        } catch {
          // IPC channel already closed
        }
      }
    });
  } catch {
    // Parent already disconnected
  }
}

function resolveBatonEntryScript(): string {
  const built = path.join(packageRoot(), "dist", "bin", "baton.js");
  if (fs.existsSync(built)) return built;
  const source = path.join(packageRoot(), "bin", "baton.ts");
  if (fs.existsSync(source)) return source;
  return built;
}

function runUiBackground(
  parsed: ParsedUiArgs,
  options: {
    cwd: string;
    stdout: WritableLike;
    env: NodeJS.ProcessEnv;
    spawnImpl: typeof spawn;
  },
): Promise<number> {
  // Validate browser synchronously before spawning a background daemon so
  // missing/invalid browsers fail closed immediately with UI_BROWSER_NOT_FOUND.
  // On macOS without explicit --browser / BATON_UI_BROWSER, allow native OpenBaton.app.
  const hasExplicitBrowser =
    Boolean(parsed.browser) || Boolean(String(options.env.BATON_UI_BROWSER || "").trim());
  if (hasExplicitBrowser || !isMacOsNativeShellAvailable(options.env)) {
    resolveChromiumBrowser({ browser: parsed.browser, env: options.env });
  }

  const entry = resolveBatonEntryScript();
  const childArgs = [
    ...process.execArgv,
    entry,
    "ui",
    "--foreground",
    ...(parsed.browser ? ["--browser", parsed.browser] : []),
    ...(parsed.port !== undefined ? ["--port", String(parsed.port)] : []),
  ];

  return new Promise<number>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = options.spawnImpl(process.execPath, childArgs, {
        cwd: options.cwd,
        env: options.env,
        detached: true,
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
    } catch (error) {
      reject(error);
      return;
    }

    let settled = false;
    const finish = (error: Error | null, code = 0) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeListener("message", onMessage);
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
      if (error) reject(error);
      else resolve(code);
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
      const err = new Error(
        "UI_BACKGROUND_TIMEOUT: timed out waiting for OpenBaton UI background server",
      ) as CodedError;
      err.code = "UI_BACKGROUND_TIMEOUT";
      finish(err);
    }, DEFAULT_UI_BACKGROUND_HANDSHAKE_MS);

    const onMessage = (raw: unknown) => {
      if (!isRecord(raw)) return;
      if (raw.type === "baton_ui_ready") {
        const origin = typeof raw.origin === "string" ? raw.origin : "";
        const browser = typeof raw.browser === "string" ? raw.browser : "";
        options.stdout.write(`OpenBaton UI listening at ${origin}/ (browser: ${browser}, background)\n`);
        try {
          child.disconnect?.();
        } catch {
          // ignore
        }
        child.unref?.();
        finish(null, 0);
        return;
      }
      if (raw.type === "baton_ui_error") {
        const err = new Error(typeof raw.message === "string" ? raw.message : "OpenBaton UI failed to start") as CodedError;
        if (typeof raw.code === "string") err.code = raw.code;
        finish(err);
      }
    };

    const onError = (error: Error) => {
      finish(error);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const err = new Error(
        `UI_BACKGROUND_EXITED: OpenBaton UI background process exited before ready (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      ) as CodedError;
      err.code = "UI_BACKGROUND_EXITED";
      finish(err);
    };

    child.on("message", onMessage);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

export async function runUi(args: string[], options: UiCommandOptions = {}): Promise<number> {
  const parsed = parseUiArgs(args);
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const env = options.env || process.env;

  const hasInProcessOverrides =
    options.launchAppWindow !== undefined ||
    options.adapterProvider !== undefined ||
    options.idleGraceMs !== undefined ||
    options.startupGraceMs !== undefined ||
    options.heartbeatIntervalMs !== undefined;
  const runForeground =
    parsed.foreground === true ||
    env.BATON_UI_FOREGROUND === "1" ||
    (hasInProcessOverrides && options.spawnBackgroundImpl === undefined);

  if (!runForeground) {
    return runUiBackground(parsed, {
      cwd,
      stdout,
      env,
      spawnImpl: options.spawnBackgroundImpl || spawn,
    });
  }

  const startupGraceMs = options.startupGraceMs ?? DEFAULT_UI_STARTUP_GRACE_MS;
  const launchImpl = options.launchAppWindow || launchAppWindow;
  const isDaemonChild = typeof process.send === "function";

  let uiServer: UiServer;
  try {
    uiServer = await startUiServer({
      cwd,
      env,
      port: parsed.port,
      version: options.version,
      adapterProvider: options.adapterProvider,
      idleGraceMs: options.idleGraceMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
    });
  } catch (error) {
    const err = error instanceof Error ? error : new Error(String(error));
    notifyIpc({ type: "baton_ui_error", message: redactProxyCredentials(err.message), code: (err as CodedError).code }, true);
    throw error;
  }

  let launched: LaunchAppWindowResult;
  try {
    launched = launchImpl(uiServer.url, {
      browser: parsed.browser,
      env,
      detached: isDaemonChild,
    });
    if (isDaemonChild) {
      launched.child.unref?.();
    }
  } catch (error) {
    await uiServer.close();
    const err = error instanceof Error ? error : new Error(String(error));
    notifyIpc({ type: "baton_ui_error", message: redactProxyCredentials(err.message), code: (err as CodedError).code }, true);
    throw error;
  }

  if (!isDaemonChild) {
    stdout.write(`OpenBaton UI listening at ${uiServer.origin}/ (browser: ${launched.browser})\n`);
  }

  let ipcSettled = false;
  const sendIpcOnce = (message: UiDaemonIpcMessage) => {
    if (!isDaemonChild || ipcSettled) return;
    ipcSettled = true;
    notifyIpc(message, true);
  };
  const sendReadyOnce = () => {
    sendIpcOnce({ type: "baton_ui_ready", origin: uiServer.origin, browser: launched.browser });
  };
  const sendErrorOnce = (message: string, code?: string) => {
    sendIpcOnce({
      type: "baton_ui_error",
      message: redactProxyCredentials(message),
      ...(code ? { code } : {}),
    });
  };

  let startupGraceTimer: NodeJS.Timeout | null = null;
  let spawnError: Error | null = null;
  let earlyBrowserExitCode: number | null = null;
  let startupTimedOut = false;

  const clearStartupGrace = () => {
    if (startupGraceTimer) {
      clearTimeout(startupGraceTimer);
      startupGraceTimer = null;
    }
  };

  const unsubscribeSse = uiServer.onSseConnect(() => {
    earlyBrowserExitCode = null;
    startupTimedOut = false;
    clearStartupGrace();
    sendReadyOnce();
  });

  if (uiServer.hasHadSseClient()) {
    earlyBrowserExitCode = null;
    clearStartupGrace();
    sendReadyOnce();
  } else {
    startupGraceTimer = setTimeout(() => {
      startupGraceTimer = null;
      if (!uiServer.hasHadSseClient() && uiServer.clientCount() === 0) {
        if (isDaemonChild) {
          startupTimedOut = true;
          sendErrorOnce(
            `UI_STARTUP_TIMEOUT: OpenBaton UI did not connect within ${startupGraceMs}ms`,
            "UI_STARTUP_TIMEOUT",
          );
        }
        void uiServer.close();
      }
    }, startupGraceMs);
    startupGraceTimer.unref?.();
  }

  const onChildError = (err: Error) => {
    if (!uiServer.hasHadSseClient()) {
      spawnError = err;
      clearStartupGrace();
      const errCode = (err as CodedError).code || "UI_LAUNCH_ERROR";
      const message = err.message
        ? (err.message.startsWith(`${errCode}:`) ? err.message : `${errCode}: ${err.message}`)
        : `${errCode}: Failed to launch OpenBaton UI window`;
      sendErrorOnce(message, errCode);
      void uiServer.close();
    }
  };

  const onChildExit = (code: number | null, signal: NodeJS.Signals | null) => {
    if (uiServer.hasHadSseClient() || uiServer.clientCount() > 0) return;
    if ((code !== null && code !== 0) || signal !== null) {
      earlyBrowserExitCode = code && code > 0 ? code : 1;
      clearStartupGrace();
      const detail = signal !== null ? `signal=${signal}` : `code=${code}`;
      sendErrorOnce(
        `UI_LAUNCHER_EXIT: OpenBaton UI launcher (${launched.browser}) exited before ready (${detail})`,
        "UI_LAUNCHER_EXIT",
      );
      void uiServer.close();
    }
  };

  const onSignal = () => {
    if (isDaemonChild && !uiServer.hasHadSseClient()) {
      sendErrorOnce(
        "UI_STARTUP_INTERRUPTED: OpenBaton UI background server was interrupted before ready",
        "UI_STARTUP_INTERRUPTED",
      );
    }
    void uiServer.close();
  };

  launched.child.on("error", onChildError);
  launched.child.on("exit", onChildExit);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    await uiServer.waitForClose();
    if (spawnError) throw spawnError;
    if (earlyBrowserExitCode !== null) return earlyBrowserExitCode;
    if (startupTimedOut) return 1;
    return 0;
  } finally {
    clearStartupGrace();
    unsubscribeSse();
    launched.child.removeListener("error", onChildError);
    launched.child.removeListener("exit", onChildExit);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
