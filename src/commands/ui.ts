import crypto from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { getRequestListener } from "@hono/node-server";
import type { CliAdapterProvider, CliId } from "../adapters/registry.js";
import type { BuildInsightsOptions, InsightsReport } from "../lib/insights-types.js";
import type { CliRunnerOverride, ReviewFetchLike } from "../lib/mr/engines.js";
import type { PluginSubprocessRunner } from "../lib/plugins/coderabbit.js";
import type {
  ApplySelfUpdateOptions,
  ApplyUpdateResult,
  CheckForUpdateOptions,
  UpdateCheckResult,
} from "../lib/self-update.js";
import { registerTraceRoutes } from "./ui-routes/traces.js";
import { registerMrRoutes } from "./ui-mr-routes.js";
import { createPluginsRouteHandler } from "./ui-plugins-routes.js";
import {
  HttpError,
  readPackageVersion,
  safeTokenEquals,
  sendError,
} from "./ui-prefs.js";
import { createProvidersRouteHandler } from "./ui-providers-routes.js";
import {
  registerCliAndUpdateRoutes,
  spawnUpdatedUiServer,
  type RestartUiServerResult,
} from "./ui-routes/cli-update.js";
import {
  registerCoreApiRoutes,
  registerPublicAndSseRoutes,
  type CoreRoutesDeps,
  type SseClientHandle,
} from "./ui-routes/core.js";
import {
  pickNativeDirectory,
  type PickDirectoryRequest,
  type PickDirectoryResult,
} from "./ui-routes/directory-picker.js";
import { bridgeNodeRouteHandler, createUiHonoApp } from "./ui-routes/shared.js";

const DEFAULT_UI_IDLE_GRACE_MS = 3000;
const DEFAULT_UI_HEARTBEAT_MS = 15_000;

export {
  DEFAULT_UI_BACKGROUND_HANDSHAKE_MS,
  DEFAULT_UI_STARTUP_GRACE_MS,
  normalizeUiTabAlias,
  parseUiArgs,
  runUi,
  type UiCommandOptions,
} from "./ui-daemon.js";
export {
  pickNativeDirectory,
  spawnUpdatedUiServer,
  type PickDirectoryRequest,
  type PickDirectoryResult,
  type RestartUiServerResult,
};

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

  const sseClients = new Set<SseClientHandle>();
  const sseConnectListeners = new Set<() => void>();
  const activeProbes = new Map<
    CliId,
    { controller: AbortController; finalized: boolean }
  >();
  const activeStreamControllers = new Set<AbortController>();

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

  function broadcastSse(eventName: string, data: unknown): void {
    for (const client of sseClients) {
      client.send(eventName, data);
    }
  }

  const app = createUiHonoApp();

  const coreDeps: CoreRoutesDeps = {
    cwd,
    env,
    token,
    version,
    initialTab: options.initialTab,
    initialMrUrl: options.initialMrUrl,
    adapterProvider: options.adapterProvider,
    insightsProvider: options.insightsProvider,
    pickDirectoryFn: options.pickDirectoryFn ?? pickNativeDirectory,
    expectedOrigin: () => `http://127.0.0.1:${boundPort}`,
    isClosing: () => closing,
    sseClients,
    sseConnectListeners,
    onFirstSseClient: () => {
      hadSseClient = true;
    },
    clearIdleTimer,
    scheduleIdleShutdown,
  };

  registerPublicAndSseRoutes(app, coreDeps);

  app.use("/api/*", async (c, next) => {
    if (c.req.path === "/api/events") {
      return await next();
    }
    const headerToken = c.req.header("x-baton-token");
    if (typeof headerToken !== "string" || !safeTokenEquals(headerToken, token)) {
      throw new HttpError(401, "Unauthorized: invalid or missing X-Baton-Token");
    }
    return await next();
  });

  registerCoreApiRoutes(app, coreDeps);
  registerTraceRoutes(app, env, activeStreamControllers);
  registerCliAndUpdateRoutes(app, {
    cwd,
    env,
    version,
    adapterProvider: options.adapterProvider,
    checkForUpdateFn: options.checkForUpdateFn,
    applySelfUpdateFn: options.applySelfUpdateFn,
    restartServerFn: options.restartServerFn,
    activeProbes,
    isClosing: () => closing,
    broadcastSse,
    closeServer: () => close(),
  });

  const handleProvidersApiRoute = createProvidersRouteHandler({
    cwd,
    env,
    fetchOverride: options.providerFetchOverride,
  });
  const providersBridge = bridgeNodeRouteHandler(handleProvidersApiRoute);
  app.all("/api/providers", providersBridge);
  app.all("/api/providers/*", providersBridge);

  registerMrRoutes(app, {
    cwd,
    env,
    activeAbortControllers: activeStreamControllers,
    isClosing: () => closing,
    fetchImpl: options.mrFetchImpl,
    cliRunnerOverride: options.mrCliRunnerOverride,
    reviewFetchOverride: options.mrReviewFetchOverride,
  });

  const handlePluginsApiRoute = createPluginsRouteHandler({
    cwd,
    env,
    broadcastSse: (eventName, data) => broadcastSse(eventName, data),
    activeAbortControllers: activeStreamControllers,
    isClosing: () => closing,
    subprocessRunner: options.pluginSubprocessRunner,
  });
  const pluginsBridge = bridgeNodeRouteHandler(handlePluginsApiRoute);
  app.all("/api/plugins", pluginsBridge);
  app.all("/api/plugins/*", pluginsBridge);

  const requestListener = getRequestListener(app.fetch, {
    overrideGlobalObjects: false,
  });

  const server = http.createServer((req, res) => {
    const expectedHost = `127.0.0.1:${boundPort}`;
    const expectedOrigin = `http://${expectedHost}`;
    if (req.headers.host !== expectedHost) {
      sendError(res, 403, "Forbidden: invalid Host header");
      return;
    }
    if (req.headers.origin !== undefined && req.headers.origin !== expectedOrigin) {
      sendError(res, 403, "Forbidden: invalid Origin header");
      return;
    }
    void requestListener(req, res).catch((error) => {
      if (!res.headersSent && !res.writableEnded) {
        if (error instanceof HttpError) {
          sendError(res, error.status, error.message);
        } else {
          sendError(res, 500, error);
        }
      }
    });
  });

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
      for (const controller of activeStreamControllers) {
        controller.abort(new Error("Server is shutting down"));
      }
      activeStreamControllers.clear();
      broadcastSse("lifecycle", { type: "closing" });
      for (const client of [...sseClients]) {
        client.close();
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
