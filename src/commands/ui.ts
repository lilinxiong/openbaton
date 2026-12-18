import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import {
  createCliAdapterRegistrySnapshot,
  getCliAdapter,
  type CliAdapterProvider,
  type CliId,
} from "../adapters/registry.js";
import {
  loadConfig,
  MAX_SUBAGENTS,
  normalizeConfig,
  saveConfig,
  validateSubagents,
  type Config,
} from "../lib/config.js";
import { buildInsightsReport } from "../lib/insights.js";
import { normalizeUiTabAlias } from "./ui-daemon.js";
import type { BuildInsightsOptions, InsightsReport } from "../lib/insights-types.js";
import { resolveDirectoryOpener } from "../lib/fs-utils.js";
import { syncHostAutoTrigger } from "../lib/hosts.js";
import { discoverLiveCatalog } from "../lib/native.js";
import { batonHomeDir, packageRoot } from "../lib/paths.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
} from "../lib/proxy.js";
import {
  applySelfUpdate,
  checkForUpdate,
  detectInstallMethod,
  LOCAL_CHECKOUT_UPDATE_HINT,
  resolveUpdatedBatonBinary,
  type ApplySelfUpdateOptions,
  type ApplyUpdateResult,
  type CheckForUpdateOptions,
  type UpdateCheckResult,
  type UpdateProgressEvent,
  type UpdateStage,
} from "../lib/self-update.js";
import { renderUiPage, uiDistDir } from "../ui/page.js";
import { initProject } from "./init.js";
import { createMrRouteHandler } from "./ui-mr-routes.js";
import { createPluginsRouteHandler } from "./ui-plugins-routes.js";
import { createProvidersRouteHandler } from "./ui-providers-routes.js";
import type { CliRunnerOverride, ReviewFetchLike } from "../lib/mr/engines.js";
import type { PluginSubprocessRunner } from "../lib/plugins/coderabbit.js";
import {
  buildStatePayload,
  HttpError,
  isRecord,
  loadSavedConfigOptional,
  loadUiPrefs,
  parseInsightsHostParam,
  parseInsightsRangeParam,
  readOptionalJsonBody,
  readPackageVersion,
  resolveDraftEffectiveProxy,
  resolveValidatedCli,
  safeTokenEquals,
  saveUiPrefs,
  sendError,
  sendHtml,
  sendJson,
  type UiPrefs,
} from "./ui-prefs.js";

const DEFAULT_UI_IDLE_GRACE_MS = 3000;
const DEFAULT_UI_HEARTBEAT_MS = 15_000;
const DEFAULT_UI_RESTART_TIMEOUT_MS = 15_000;
const RELEASES_URL = "https://github.com/lilinxiong/openbaton/releases";
const MAX_UPDATE_LOG_LINES = 2000;

interface UiUpdateJob {
  id: string;
  status: "running" | "completed" | "failed";
  stage: UpdateStage;
  message: string;
  startedAt: string;
  finishedAt: string | null;
  targetVersion: string | null;
  logs: string[];
  result: ApplyUpdateResult | null;
  error: string | null;
}

export interface RestartUiServerResult {
  url: string;
}

function canSelfUpdateMethod(method: UpdateCheckResult["installMethod"]): boolean {
  return method === "npm-global" || method === "bun-global" || method === "pnpm-global";
}

function snapshotUpdateJob(job: UiUpdateJob | null): UiUpdateJob | null {
  if (!job) return null;
  return {
    ...job,
    logs: [...job.logs],
  };
}

function appendJobLog(job: UiUpdateJob, line: string): void {
  if (!line) return;
  job.logs.push(line);
  if (job.logs.length > MAX_UPDATE_LOG_LINES) {
    job.logs.splice(0, job.logs.length - MAX_UPDATE_LOG_LINES);
  }
}

/** Spawns the newly installed UI server in server-only auto-shutdown mode for restart redirects. */
export async function spawnUpdatedUiServer(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  preferredBatonPath?: string | null;
  spawnImpl?: typeof spawn;
}): Promise<RestartUiServerResult> {
  const { cwd, env, preferredBatonPath, spawnImpl = spawn } = options;
  let batonBin =
    preferredBatonPath && fs.existsSync(preferredBatonPath) ? preferredBatonPath : null;
  if (!batonBin) {
    batonBin = resolveUpdatedBatonBinary({
      installMethod: detectInstallMethod({ env }),
      packageRoot: packageRoot(),
      env,
    });
  }
  if (!batonBin) {
    const devEntry = path.join(packageRoot(), "bin", "baton.ts");
    if (fs.existsSync(devEntry)) batonBin = devEntry;
  }
  if (!batonBin) {
    throw new Error("Unable to locate Baton executable to start updated UI server");
  }

  const isScript = /\.(m?js|ts)$/i.test(batonBin);
  const command = isScript ? process.execPath : batonBin;
  const args = isScript
    ? [...process.execArgv, batonBin, "ui", "--server-only", "--port", "0", "--auto-shutdown"]
    : ["ui", "--server-only", "--port", "0", "--auto-shutdown"];
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);

  return await new Promise<RestartUiServerResult>((resolve, reject) => {
    const child = spawnImpl(command, args, {
      cwd,
      env,
      detached: true,
      shell: isWinCmd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let outBuf = "";
    let stderrTail = "";

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
    };

    const finish = (error: Error | null, result?: RestartUiServerResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {
          // ignore
        }
        reject(error);
        return;
      }
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      (child.stderr as { unref?: () => void } | null)?.unref?.();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
      resolve(result!);
    };

    const timer = setTimeout(() => {
      const suffix = stderrTail.trim() ? `: ${redactProxyCredentials(stderrTail.trim())}` : "";
      finish(new Error(`Timed out waiting for restarted OpenBaton UI server${suffix}`));
    }, DEFAULT_UI_RESTART_TIMEOUT_MS);

    const onError = (err: Error) => {
      finish(err);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = stderrTail.trim()
        ? redactProxyCredentials(stderrTail.trim())
        : `code=${code ?? "null"}, signal=${signal ?? "null"}`;
      finish(new Error(`Restarted OpenBaton UI server exited before ready (${detail})`));
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4096);
    });

    child.stdout?.on("data", (chunk: string) => {
      outBuf += chunk;
      let idx = outBuf.indexOf("\n");
      while (idx !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (isRecord(parsed) && parsed.type === "baton_ui_ready" && typeof parsed.url === "string" && parsed.url) {
              finish(null, { url: parsed.url });
              return;
            }
          } catch {
            // ignore non-JSON stdout line
          }
        }
        idx = outBuf.indexOf("\n");
      }
    });

    child.once("error", onError);
    child.once("exit", onExit);
  });
}

export {
  DEFAULT_UI_BACKGROUND_HANDSHAKE_MS,
  DEFAULT_UI_STARTUP_GRACE_MS,
  normalizeUiTabAlias,
  parseUiArgs,
  runUi,
  type UiCommandOptions,
} from "./ui-daemon.js";

export interface PickDirectoryRequest {
  prompt?: string;
  defaultPath?: string;
}

export interface PickDirectoryResult {
  ok: boolean;
  cancelled: boolean;
  supported?: boolean;
  path: string | null;
  error?: string;
}

function normalizePickedDirectoryPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function runPickerProcess(
  command: string,
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string; enoent?: boolean }> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });

    child.once("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      resolve({
        status: null,
        stdout,
        stderr: err.message,
        enoent: err.code === "ENOENT",
      });
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      resolve({ status: code, stdout, stderr });
    });
  });
}

/**
 * Open a native OS folder selection dialog (Finder via osascript on macOS,
 * zenity/kdialog on Linux) without shell interpolation.
 */
export async function pickNativeDirectory(
  request: PickDirectoryRequest = {},
): Promise<PickDirectoryResult> {
  const prompt = request.prompt?.trim() || "Select repository or workspace directory";
  const rawDefault = request.defaultPath?.trim();
  const hasDefaultDir = Boolean(rawDefault && fs.existsSync(rawDefault));
  const resolvedDefault = hasDefaultDir ? path.resolve(rawDefault!) : undefined;

  if (process.platform === "darwin") {
    const script = resolvedDefault
      ? [
          "on run argv",
          "  set promptText to item 1 of argv",
          "  set defaultDir to POSIX file (item 2 of argv)",
          "  return POSIX path of (choose folder with prompt promptText default location defaultDir)",
          "end run",
        ].join("\n")
      : [
          "on run argv",
          "  return POSIX path of (choose folder with prompt (item 1 of argv))",
          "end run",
        ].join("\n");
    const args = resolvedDefault
      ? ["-e", script, "--", prompt, resolvedDefault]
      : ["-e", script, "--", prompt];
    const res = await runPickerProcess("osascript", args);
    if (res.enoent) {
      return {
        ok: false,
        supported: false,
        cancelled: false,
        path: null,
        error: "osascript executable not found",
      };
    }
    if (
      res.status === 1 &&
      (/-128\b/.test(res.stderr) || /user cancel(?:ed|led)/i.test(res.stderr))
    ) {
      return { ok: true, cancelled: true, path: null };
    }
    if (res.status === 0 && res.stdout.trim()) {
      return {
        ok: true,
        cancelled: false,
        path: normalizePickedDirectoryPath(res.stdout),
      };
    }
    return {
      ok: false,
      supported: true,
      cancelled: false,
      path: null,
      error: res.stderr.trim() || "Failed to open macOS Finder directory picker",
    };
  }

  if (process.platform === "linux") {
    const zenityArgs = [
      "--file-selection",
      "--directory",
      "--title",
      prompt,
      ...(resolvedDefault ? ["--filename", `${resolvedDefault}/`] : []),
    ];
    const zenityRes = await runPickerProcess("zenity", zenityArgs);
    if (!zenityRes.enoent) {
      if (zenityRes.status === 0 && zenityRes.stdout.trim()) {
        return {
          ok: true,
          cancelled: false,
          path: normalizePickedDirectoryPath(zenityRes.stdout),
        };
      }
      if (zenityRes.status === 1) {
        return { ok: true, cancelled: true, path: null };
      }
      return {
        ok: false,
        supported: true,
        cancelled: false,
        path: null,
        error: zenityRes.stderr.trim() || "zenity directory picker failed",
      };
    }

    const kdialogRes = await runPickerProcess("kdialog", [
      "--getexistingdirectory",
      resolvedDefault ?? os.homedir(),
      "--title",
      prompt,
    ]);
    if (!kdialogRes.enoent) {
      if (kdialogRes.status === 0 && kdialogRes.stdout.trim()) {
        return {
          ok: true,
          cancelled: false,
          path: normalizePickedDirectoryPath(kdialogRes.stdout),
        };
      }
      if (kdialogRes.status === 1) {
        return { ok: true, cancelled: true, path: null };
      }
      return {
        ok: false,
        supported: true,
        cancelled: false,
        path: null,
        error: kdialogRes.stderr.trim() || "kdialog directory picker failed",
      };
    }

    return {
      ok: false,
      supported: false,
      cancelled: false,
      path: null,
      error: "No supported directory picker (zenity or kdialog) found on Linux",
    };
  }

  return {
    ok: false,
    supported: false,
    cancelled: false,
    path: null,
    error: `Native directory picker is not supported on platform "${process.platform}"`,
  };
}

export interface StartUiServerOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  port?: number;
  token?: string;
  version?: string;
  adapterProvider?: CliAdapterProvider;
  insightsProvider?: (options: BuildInsightsOptions) => InsightsReport | Promise<InsightsReport>;
  checkForUpdateFn?: (options?: CheckForUpdateOptions) => Promise<UpdateCheckResult>;
  applySelfUpdateFn?: (options?: ApplySelfUpdateOptions) => Promise<ApplyUpdateResult>;
  restartServerFn?: (context: { cwd: string; env: NodeJS.ProcessEnv }) => Promise<RestartUiServerResult> | RestartUiServerResult;
  pickDirectoryFn?: (options: PickDirectoryRequest) => Promise<PickDirectoryResult> | PickDirectoryResult;
  idleGraceMs?: number;
  heartbeatIntervalMs?: number;
  autoShutdown?: boolean;
  initialTab?: string;
  initialMrUrl?: string;
  mrFetchImpl?: typeof fetch;
  mrCliRunnerOverride?: CliRunnerOverride;
  mrReviewFetchOverride?: ReviewFetchLike;
  pluginSubprocessRunner?: PluginSubprocessRunner;
  providerFetchOverride?: ReviewFetchLike;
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

/** Starts the local HTTP/SSE UI server and returns its lifecycle handle. */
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
  const activeMrAbortControllers = new Set<AbortController>();
  let currentUpdateJob: UiUpdateJob | null = null;
  const handleMrApiRoute = createMrRouteHandler({
    cwd,
    env,
    activeAbortControllers: activeMrAbortControllers,
    isClosing: () => closing,
    fetchImpl: options.mrFetchImpl,
    cliRunnerOverride: options.mrCliRunnerOverride,
    reviewFetchOverride: options.mrReviewFetchOverride,
  });
  const handlePluginsApiRoute = createPluginsRouteHandler({
    cwd,
    env,
    broadcastSse: (eventName, data) => broadcastSse(eventName, data),
    activeAbortControllers: activeMrAbortControllers,
    isClosing: () => closing,
    subprocessRunner: options.pluginSubprocessRunner,
  });
  const handleProvidersApiRoute = createProvidersRouteHandler({
    cwd,
    env,
    fetchOverride: options.providerFetchOverride,
  });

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

  function assertMethod(method: string, expected: string): void {
    if (method !== expected) {
      throw new HttpError(405, "Method not allowed");
    }
  }

  function resolveCliRoute(pathname: string, prefix: string) {
    const rawCli = pathname.slice(prefix.length);
    if (!rawCli || rawCli.includes("/")) {
      throw new HttpError(404, "Not found");
    }
    const { cli, snapshot } = resolveValidatedCli(rawCli, env);
    const adapter = (options.adapterProvider || ((id: CliId) => getCliAdapter(id, env, snapshot)))(cli);
    return { cli, adapter };
  }

  function findCliBinaryPath(): string | null {
    const pathEntries = (env.PATH || "").split(path.delimiter).filter(Boolean);
    const exeNames = process.platform === "win32" ? ["baton.cmd", "baton.exe", "baton"] : ["baton"];
    for (const dir of pathEntries) {
      for (const name of exeNames) {
        const candidate = path.join(dir, name);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // ignore inaccessible PATH entry
        }
      }
    }
    return null;
  }

  function finalizeUpdateJob(
    job: UiUpdateJob,
    outcome: {
      ok: boolean;
      message: string;
      result: ApplyUpdateResult | null;
      error: string | null;
    },
  ): void {
    const finishedAt = new Date().toISOString();
    job.status = outcome.ok ? "completed" : "failed";
    job.stage = job.status;
    job.message = redactProxyCredentials(outcome.message);
    job.finishedAt = finishedAt;
    job.result = outcome.result;
    job.error = outcome.error ? redactProxyCredentials(outcome.error) : null;
    if (outcome.result) {
      job.targetVersion =
        outcome.result.installedVersion ?? outcome.result.targetVersion ?? job.targetVersion;
      if (Array.isArray(outcome.result.logs) && outcome.result.logs.length > 0) {
        job.logs = outcome.result.logs
          .slice(-MAX_UPDATE_LOG_LINES)
          .map((line) => redactProxyCredentials(line));
      }
    } else {
      appendJobLog(job, job.message);
    }
    broadcastSse("update", {
      jobId: job.id,
      status: job.status,
      stage: job.stage,
      message: job.message,
      currentVersion: version,
      targetVersion: job.targetVersion,
      result: job.result,
      error: job.error,
      timestamp: finishedAt,
    });
  }

  function handleStaticRequest(
    pathname: string,
    method: string,
    url: URL,
    res: ServerResponse,
  ): boolean {
    if (pathname === "/favicon.png" || pathname === "/favicon.ico") {
      assertMethod(method, "GET");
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
        throw new HttpError(404, "Icon not found");
      }
      return true;
    }

    if (pathname === "/") {
      assertMethod(method, "GET");
      const queryToken = url.searchParams.get("token");
      if (!queryToken || !safeTokenEquals(queryToken, token)) {
        throw new HttpError(401, "Unauthorized: invalid or missing token");
      }
      const initialPrefs = loadUiPrefs(env);
      const effectiveTab =
        typeof options.initialTab === "string" && options.initialTab.trim()
          ? normalizeUiTabAlias(options.initialTab)
          : initialPrefs.lastActiveTab;
      const effectiveMrUrl =
        typeof options.initialMrUrl === "string" && options.initialMrUrl.trim()
          ? options.initialMrUrl.trim()
          : undefined;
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
          initialActiveTab: effectiveTab,
          initialWebInspector: initialPrefs.webInspector,
          initialMrUrl: effectiveMrUrl,
        }),
      );
      return true;
    }

    if (pathname.startsWith("/assets/")) {
      assertMethod(method, "GET");
      const rel = pathname.slice("/assets/".length);
      if (!rel || rel.includes("..") || rel.includes("\\") || rel.includes("\0")) {
        throw new HttpError(404, "Asset not found");
      }
      const assetsRoot = path.resolve(uiDistDir(), "assets");
      const targetFile = path.resolve(assetsRoot, rel);
      if (!targetFile.startsWith(assetsRoot + path.sep) || !fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
        throw new HttpError(404, "Asset not found");
      }
      const ext = path.extname(targetFile).toLowerCase();
      const contentType =
        ext === ".js" || ext === ".mjs" ? "application/javascript; charset=utf-8"
          : ext === ".css" ? "text/css; charset=utf-8"
          : ext === ".svg" ? "image/svg+xml"
          : ext === ".png" ? "image/png"
          : ext === ".json" ? "application/json; charset=utf-8"
          : "application/octet-stream";
      res.writeHead(200, {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(fs.readFileSync(targetFile));
      return true;
    }

    return false;
  }

  function handleEventsStream(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    url: URL,
  ): void {
    assertMethod(method, "GET");
    const queryToken = url.searchParams.get("token");
    const headerToken = typeof req.headers["x-baton-token"] === "string" ? req.headers["x-baton-token"] : null;
    const presentedToken = queryToken !== null ? queryToken : headerToken;
    if (!presentedToken || !safeTokenEquals(presentedToken, token)) {
      throw new HttpError(401, "Unauthorized: invalid or missing token");
    }
    if (closing) {
      throw new HttpError(503, "Server is shutting down");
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
  }

  async function handleCoreApiRoute(
    pathname: string,
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
    expectedOrigin: string,
  ): Promise<boolean> {
    if (pathname === "/api/state") {
      assertMethod(method, "GET");
      sendJson(res, 200, buildStatePayload(cwd, env, version, options.adapterProvider));
      return true;
    }

    if (pathname === "/api/about") {
      assertMethod(method, "GET");
      const home = batonHomeDir(env);
      const snapshot = createCliAdapterRegistrySnapshot(env);
      sendJson(res, 200, {
        name: "OpenBaton",
        packageName: "@zhouliuya/openbaton",
        version,
        license: "MIT",
        homepage: "https://github.com/lilinxiong/openbaton",
        issuesUrl: "https://github.com/lilinxiong/openbaton/issues",
        docsUrlEn: "https://github.com/lilinxiong/openbaton#readme",
        docsUrlZh: "https://github.com/lilinxiong/openbaton/blob/main/README.zh.md",
        licenseUrl: "https://github.com/lilinxiong/openbaton/blob/main/LICENSE",
        configDir: home,
        configFile: path.join(home, "config.toml"),
        dispatchesFile: path.join(home, "dispatches.jsonl"),
        resultsFile: path.join(home, "results.jsonl"),
        serverOrigin: expectedOrigin,
        platform: process.platform,
        arch: process.arch,
        runtime: process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`,
        cliPath: findCliBinaryPath(),
        adapters: snapshot.adapters.map((adapter) => ({
          id: adapter.id,
          command: adapter.resolveCommand(env),
        })),
      });
      return true;
    }

    if (pathname === "/api/open-config-dir") {
      assertMethod(method, "POST");
      const home = batonHomeDir(env);
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      const opener = resolveDirectoryOpener({
        env,
        excludeDirs: [cwd, home, process.cwd()],
      });
      if (!opener) {
        throw new HttpError(
          500,
          "Failed to open config directory: unable to resolve trusted directory opener executable",
        );
      }
      try {
        await new Promise<void>((resolve, reject) => {
          const child = spawn(opener, [home], { detached: true, stdio: "ignore" });
          child.once("error", reject);
          child.once("spawn", () => {
            child.unref();
            resolve();
          });
        });
      } catch (error) {
        throw new HttpError(
          500,
          `Failed to open config directory with ${opener}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      sendJson(res, 200, { ok: true, path: home });
      return true;
    }

    if (pathname === "/api/pick-directory") {
      assertMethod(method, "POST");
      const body = await readOptionalJsonBody(req);
      if (body && body.prompt !== undefined && body.prompt !== null && typeof body.prompt !== "string") {
        throw new HttpError(400, "prompt must be a string");
      }
      if (
        body &&
        body.defaultPath !== undefined &&
        body.defaultPath !== null &&
        typeof body.defaultPath !== "string"
      ) {
        throw new HttpError(400, "defaultPath must be a string");
      }
      const prompt =
        typeof body?.prompt === "string" && body.prompt.trim()
          ? body.prompt.trim()
          : undefined;
      const defaultPath =
        typeof body?.defaultPath === "string" && body.defaultPath.trim()
          ? body.defaultPath.trim()
          : undefined;
      const picker = options.pickDirectoryFn ?? pickNativeDirectory;
      const result = await picker({
        ...(prompt ? { prompt } : {}),
        ...(defaultPath ? { defaultPath } : {}),
      });
      sendJson(res, 200, result);
      return true;
    }

    if (pathname === "/api/insights") {
      assertMethod(method, "GET");
      const range = parseInsightsRangeParam(url.searchParams.get("range"));
      const host = parseInsightsHostParam(url.searchParams.get("host"), env);
      const reportBuilder = options.insightsProvider || buildInsightsReport;
      const report = await reportBuilder({ env, range, host });
      sendJson(res, 200, report);
      return true;
    }

    if (pathname === "/api/init") {
      assertMethod(method, "POST");
      await initProject(cwd, { env });
      sendJson(res, 200, buildStatePayload(cwd, env, version, options.adapterProvider));
      return true;
    }

    if (pathname === "/api/ui-prefs") {
      assertMethod(method, "PUT");
      const body = await readOptionalJsonBody(req);
      if (!body) {
        throw new HttpError(400, "Invalid request body: expected JSON object");
      }
      const current = loadUiPrefs(env);
      const next = saveUiPrefs(env, {
        ...current,
        ...(body as UiPrefs),
      });
      sendJson(res, 200, { ok: true, uiPrefs: next });
      return true;
    }

    if (pathname === "/api/config") {
      assertMethod(method, "PUT");
      const body = await readOptionalJsonBody(req);
      if (!body || !isRecord(body.config)) {
        throw new HttpError(400, "Invalid request body: expected { config }");
      }
      const existing = loadSavedConfigOptional(cwd, env);
      const nextRawConfig = {
        ...body.config,
        ...(existing?.providers !== undefined && body.config.providers === undefined
          ? { providers: existing.providers }
          : {}),
        ...(existing?.mr !== undefined && body.config.mr === undefined ? { mr: existing.mr } : {}),
        ...(existing?.plugins !== undefined && body.config.plugins === undefined
          ? { plugins: existing.plugins }
          : {}),
        ...(existing?.third_party_disclaimer_accepted_at !== undefined &&
        body.config.third_party_disclaimer_accepted_at === undefined
          ? { third_party_disclaimer_accepted_at: existing.third_party_disclaimer_accepted_at }
          : {}),
        ...(existing?.cloud_allowed_hosts !== undefined && body.config.cloud_allowed_hosts === undefined
          ? { cloud_allowed_hosts: existing.cloud_allowed_hosts }
          : {}),
      };
      let normalized: Config;
      try {
        normalized = normalizeConfig(nextRawConfig);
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
        file = saveConfig(cwd, nextRawConfig, { env });
      } catch (error) {
        throw new HttpError(400, error instanceof Error ? error.message : String(error));
      }
      const config = loadConfig(cwd, { env });
      syncHostAutoTrigger(cwd, config, { env });
      sendJson(res, 200, { ok: true, config, configPath: file });
      return true;
    }

    return false;
  }

  async function handleCliApiRoute(
    pathname: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (pathname.startsWith("/api/models/")) {
      assertMethod(method, "POST");
      const { cli, adapter } = resolveCliRoute(pathname, "/api/models/");
      const body = await readOptionalJsonBody(req);
      const effectiveProxy = resolveDraftEffectiveProxy(
        body,
        loadSavedConfigOptional(cwd, env),
        cli,
      );
      let catalog;
      let fetchedAt: string;
      try {
        ({ catalog, fetchedAt } = await discoverLiveCatalog({
          host: cli,
          cwd,
          env,
          adapter,
          effectiveProxy,
          persistCache: true,
        }));
      } catch (error) {
        throw new HttpError(502, error instanceof Error ? error.message : String(error));
      }
      sendJson(res, 200, {
        cli,
        version: catalog.version ?? null,
        models: catalog.models,
        fetchedAt,
      });
      return true;
    }

    if (pathname.startsWith("/api/test-subagents/")) {
      const { cli, adapter } = resolveCliRoute(pathname, "/api/test-subagents/");

      if (method === "DELETE") {
        const active = activeProbes.get(cli);
        if (!active) {
          sendJson(res, 200, { ok: true, cli, cancelled: false, status: "idle" });
          return true;
        }
        active.controller.abort();
        if (!active.finalized) {
          active.finalized = true;
          activeProbes.delete(cli);
          broadcastSse("subagent_test", { cli, status: "cancelled" });
        }
        sendJson(res, 200, { ok: true, cli, cancelled: true, status: "cancelled" });
        return true;
      }

      assertMethod(method, "POST");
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
      const effectiveProxy = resolveDraftEffectiveProxy(
        body,
        loadSavedConfigOptional(cwd, env),
        cli,
      );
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
      return true;
    }

    return false;
  }

  async function handleUpdateApiRoute(
    pathname: string,
    method: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    if (pathname === "/api/update/check") {
      assertMethod(method, "GET");
      const forceParam = url.searchParams.get("force");
      const force = forceParam === "1" || forceParam === "true";
      const requestedVersion = url.searchParams.get("version")?.trim() || undefined;
      const checkFn = options.checkForUpdateFn || checkForUpdate;
      let checkResult: UpdateCheckResult;
      try {
        checkResult = await checkFn({
          cwd,
          env,
          currentVersion: version,
          ...(force ? { force: true } : {}),
          ...(requestedVersion ? { version: requestedVersion } : {}),
        });
      } catch (error) {
        const message = redactProxyCredentials(
          error instanceof Error ? error.message : String(error),
        );
        throw new HttpError(message.startsWith("Invalid ") ? 400 : 502, message);
      }
      sendJson(res, 200, {
        ...checkResult,
        canSelfUpdate: canSelfUpdateMethod(checkResult.installMethod),
        localCheckoutHint: LOCAL_CHECKOUT_UPDATE_HINT,
        releasesUrl: RELEASES_URL,
        job: snapshotUpdateJob(currentUpdateJob),
      });
      return true;
    }

    if (pathname === "/api/update/apply") {
      assertMethod(method, "POST");
      const rejectIfBusy = (): boolean => {
        if (closing) {
          throw new HttpError(503, "Server is shutting down");
        }
        if (currentUpdateJob?.status === "running") {
          sendJson(res, 409, {
            error: "Self-update is already running",
            job: snapshotUpdateJob(currentUpdateJob),
          });
          return true;
        }
        return false;
      };
      if (rejectIfBusy()) return true;
      const body = await readOptionalJsonBody(req);
      if (rejectIfBusy()) return true;
      const requestedVersion =
        typeof body?.version === "string" && body.version.trim()
          ? body.version.trim()
          : undefined;
      const force = body?.force === true;

      const startedAt = new Date().toISOString();
      const job: UiUpdateJob = {
        id: crypto.randomUUID(),
        status: "running",
        stage: "checking",
        message: "Starting OpenBaton update...",
        startedAt,
        finishedAt: null,
        targetVersion: requestedVersion || null,
        logs: [],
        result: null,
        error: null,
      };
      currentUpdateJob = job;

      broadcastSse("update", {
        jobId: job.id,
        status: "running",
        stage: job.stage,
        message: job.message,
        currentVersion: version,
        targetVersion: job.targetVersion,
        timestamp: startedAt,
      });

      const applyFn = options.applySelfUpdateFn || applySelfUpdate;
      void applyFn({
        cwd,
        env,
        currentVersion: version,
        ...(requestedVersion ? { version: requestedVersion } : {}),
        ...(force ? { force: true } : {}),
        onProgress: (event: UpdateProgressEvent) => {
          const cleanMessage = redactProxyCredentials(event.message || "");
          const cleanLogLine = event.logLine ? redactProxyCredentials(event.logLine) : undefined;
          job.stage = event.stage;
          if (cleanMessage) job.message = cleanMessage;
          if (event.targetVersion !== undefined) {
            job.targetVersion = event.targetVersion ?? null;
          }
          if (cleanLogLine) {
            appendJobLog(job, cleanLogLine);
          } else if (cleanMessage && event.stage !== "completed" && event.stage !== "failed") {
            appendJobLog(job, cleanMessage);
          }
          if (event.stage !== "completed" && event.stage !== "failed") {
            broadcastSse("update", {
              jobId: job.id,
              status: "running",
              stage: event.stage,
              message: cleanMessage,
              ...(cleanLogLine ? { logLine: cleanLogLine } : {}),
              ...(event.stream ? { stream: event.stream } : {}),
              currentVersion: event.currentVersion || version,
              targetVersion: event.targetVersion ?? job.targetVersion,
              timestamp: event.timestamp || new Date().toISOString(),
            });
          }
        },
      })
        .then((result) => {
          finalizeUpdateJob(job, {
            ok: result.ok,
            message: result.message,
            result,
            error: result.ok ? null : result.error || result.message,
          });
        })
        .catch((error) => {
          const errMsg = error instanceof Error ? error.message : String(error);
          finalizeUpdateJob(job, { ok: false, message: errMsg, result: null, error: errMsg });
        });

      sendJson(res, 202, { started: true, job: snapshotUpdateJob(job) });
      return true;
    }

    if (pathname === "/api/update/restart") {
      assertMethod(method, "POST");
      if (closing) {
        throw new HttpError(503, "Server is shutting down");
      }
      if (currentUpdateJob?.status === "running") {
        throw new HttpError(409, "Cannot restart while self-update is running");
      }
      let restarted: RestartUiServerResult;
      try {
        restarted = options.restartServerFn
          ? await options.restartServerFn({ cwd, env })
          : await spawnUpdatedUiServer({
              cwd,
              env,
              preferredBatonPath: currentUpdateJob?.result?.newBatonPath,
            });
      } catch (error) {
        throw new HttpError(
          500,
          redactProxyCredentials(error instanceof Error ? error.message : String(error)),
        );
      }
      if (!restarted || typeof restarted.url !== "string" || !restarted.url) {
        throw new HttpError(500, "Restarted UI server did not return a valid URL");
      }

      sendJson(res, 200, { ok: true, mode: "redirect", url: restarted.url });
      const scheduleClose = () => {
        const timer = setTimeout(() => {
          void close();
        }, 150);
        timer.unref?.();
      };
      if (res.writableFinished) {
        scheduleClose();
      } else {
        res.once("finish", scheduleClose);
      }
      return true;
    }

    return false;
  }

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const expectedHost = `127.0.0.1:${boundPort}`;
    const expectedOrigin = `http://${expectedHost}`;

    if (req.headers.host !== expectedHost) {
      throw new HttpError(403, "Forbidden: invalid Host header");
    }
    if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) {
      throw new HttpError(403, "Forbidden: invalid Origin header");
    }

    const url = new URL(req.url || "/", expectedOrigin);
    const pathname = url.pathname;
    const method = (req.method || "GET").toUpperCase();

    if (handleStaticRequest(pathname, method, url, res)) return;

    if (!pathname.startsWith("/api/")) {
      throw new HttpError(404, "Not found");
    }

    if (pathname === "/api/events") {
      handleEventsStream(req, res, method, url);
      return;
    }

    const headerToken = req.headers["x-baton-token"];
    if (typeof headerToken !== "string" || !safeTokenEquals(headerToken, token)) {
      throw new HttpError(401, "Unauthorized: invalid or missing X-Baton-Token");
    }

    if (await handleCoreApiRoute(pathname, method, url, req, res, expectedOrigin)) return;
    if (await handleCliApiRoute(pathname, method, req, res)) return;
    if (await handleProvidersApiRoute(pathname, method, req, res)) return;
    if (await handleMrApiRoute(pathname, method, req, res)) return;
    if (await handlePluginsApiRoute(pathname, method, req, res)) return;
    if (await handleUpdateApiRoute(pathname, method, url, req, res)) return;

    throw new HttpError(404, "Not found");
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
      for (const controller of activeMrAbortControllers) {
        controller.abort(new Error("Server is shutting down"));
      }
      activeMrAbortControllers.clear();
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
