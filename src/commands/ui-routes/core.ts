import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Hono } from "hono";
import { createCliAdapterRegistrySnapshot } from "../../adapters/registry.js";
import { loadConfig, normalizeConfig, saveConfig, type Config } from "../../lib/config.js";
import { resolveDirectoryOpener } from "../../lib/fs-utils.js";
import { syncHostAutoTrigger } from "../../lib/hosts.js";
import { buildInsightsReport } from "../../lib/insights.js";
import type { BuildInsightsOptions, InsightsReport } from "../../lib/insights-types.js";
import { batonHomeDir, packageRoot } from "../../lib/paths.js";
import { hasProxyUrlFields } from "../../lib/proxy.js";
import { renderUiPage, uiDistDir } from "../../ui/page.js";
import { initProject } from "../init.js";
import { normalizeUiTabAlias } from "../ui-daemon.js";
import {
  buildStatePayload,
  HttpError,
  isRecord,
  loadSavedConfigOptional,
  loadUiPrefs,
  parseInsightsHostParam,
  parseInsightsRangeParam,
  safeTokenEquals,
  saveUiPrefs,
  type UiPrefs,
} from "../ui-prefs.js";
import type { PickDirectoryRequest, PickDirectoryResult } from "../ui.js";
import {
  assertMethod,
  disallowOtherMethods,
  jsonResponse,
  htmlResponse,
  readOptionalJsonBodyFromContext,
  type UiHonoEnv,
} from "./shared.js";

const textEncoder = new TextEncoder();

export interface SseClientHandle {
  send: (eventName: string, data: unknown) => void;
  close: () => void;
}

export interface CoreRoutesDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  token: string;
  version: string;
  initialTab?: string;
  initialMrUrl?: string;
  adapterProvider?: import("../../adapters/registry.js").CliAdapterProvider;
  insightsProvider?: (options: BuildInsightsOptions) => InsightsReport | Promise<InsightsReport>;
  pickDirectoryFn: (options: PickDirectoryRequest) => Promise<PickDirectoryResult> | PickDirectoryResult;
  expectedOrigin: () => string;
  isClosing: () => boolean;
  sseClients: Set<SseClientHandle>;
  sseConnectListeners: Set<() => void>;
  onFirstSseClient: () => void;
  clearIdleTimer: () => void;
  scheduleIdleShutdown: () => void;
}

function findCliBinaryPath(env: NodeJS.ProcessEnv): string | null {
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

/** Registers static asset, root HTML bootstrap, and `/api/events` SSE routes (pre-header-auth). */
export function registerPublicAndSseRoutes(
  app: Hono<UiHonoEnv>,
  deps: CoreRoutesDeps,
): void {
  const { env, token, version } = deps;

  const serveFavicon = () => {
    const logoFile = path.join(packageRoot(), "assets", "logo.png");
    try {
      const iconBytes = fs.readFileSync(logoFile);
      return new Response(iconBytes, {
        status: 200,
        headers: {
          "Content-Type": "image/png",
          "Cache-Control": "public, max-age=3600",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch {
      throw new HttpError(404, "Icon not found");
    }
  };

  app.get("/favicon.png", serveFavicon);
  disallowOtherMethods(app, "/favicon.png");
  app.get("/favicon.ico", serveFavicon);
  disallowOtherMethods(app, "/favicon.ico");

  app.get("/", (c) => {
    const queryToken = c.req.query("token") ?? null;
    if (!queryToken || !safeTokenEquals(queryToken, token)) {
      throw new HttpError(401, "Unauthorized: invalid or missing token");
    }
    const initialPrefs = loadUiPrefs(env);
    const effectiveTab =
      typeof deps.initialTab === "string" && deps.initialTab.trim()
        ? normalizeUiTabAlias(deps.initialTab)
        : initialPrefs.lastActiveTab;
    const effectiveMrUrl =
      typeof deps.initialMrUrl === "string" && deps.initialMrUrl.trim()
        ? deps.initialMrUrl.trim()
        : undefined;
    return htmlResponse(
      c,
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
  });
  disallowOtherMethods(app, "/");

  app.all("/assets/*", (c) => {
    assertMethod(c.req.method, "GET");
    const rel = c.req.path.slice("/assets/".length);
    if (!rel || rel.includes("..") || rel.includes("\\") || rel.includes("\0")) {
      throw new HttpError(404, "Asset not found");
    }
    const assetsRoot = path.resolve(uiDistDir(), "assets");
    const targetFile = path.resolve(assetsRoot, rel);
    if (
      !targetFile.startsWith(assetsRoot + path.sep) ||
      !fs.existsSync(targetFile) ||
      !fs.statSync(targetFile).isFile()
    ) {
      throw new HttpError(404, "Asset not found");
    }
    const ext = path.extname(targetFile).toLowerCase();
    const contentType =
      ext === ".js" || ext === ".mjs"
        ? "application/javascript; charset=utf-8"
        : ext === ".css"
          ? "text/css; charset=utf-8"
          : ext === ".svg"
            ? "image/svg+xml"
            : ext === ".png"
              ? "image/png"
              : ext === ".json"
                ? "application/json; charset=utf-8"
                : "application/octet-stream";
    return new Response(fs.readFileSync(targetFile), {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "public, max-age=31536000, immutable",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  app.all("/api/events", (c) => {
    assertMethod(c.req.method, "GET");
    const queryToken = c.req.query("token") ?? null;
    const headerToken = c.req.header("x-baton-token") ?? null;
    const presentedToken = queryToken !== null ? queryToken : headerToken;
    if (!presentedToken || !safeTokenEquals(presentedToken, token)) {
      throw new HttpError(401, "Unauthorized: invalid or missing token");
    }
    if (deps.isClosing()) {
      throw new HttpError(503, "Server is shutting down");
    }

    deps.clearIdleTimer();
    deps.onFirstSseClient();

    let closed = false;
    let clientHandle!: SseClientHandle;
    const reqSignal = c.req.raw.signal;
    const incoming = c.env?.incoming;
    const outgoing = c.env?.outgoing;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      reqSignal.removeEventListener("abort", cleanup);
      incoming?.off("close", cleanup);
      outgoing?.off("close", cleanup);
      outgoing?.off("error", cleanup);
      if (deps.sseClients.delete(clientHandle)) {
        deps.scheduleIdleShutdown();
      }
    };

    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        clientHandle = {
          send(eventName, data) {
            if (closed) return;
            try {
              ctrl.enqueue(
                textEncoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`),
              );
            } catch {
              cleanup();
            }
          },
          close() {
            cleanup();
            try {
              ctrl.close();
            } catch {
              // Ignore already-closed stream errors.
            }
          },
        };

        deps.sseClients.add(clientHandle);
        reqSignal.addEventListener("abort", cleanup, { once: true });
        incoming?.on("close", cleanup);
        outgoing?.on("close", cleanup);
        outgoing?.on("error", cleanup);

        clientHandle.send("lifecycle", { type: "connected" });

        for (const listener of deps.sseConnectListeners) {
          try {
            listener();
          } catch {
            // Listener errors must not break SSE setup.
          }
        }
      },
      cancel() {
        cleanup();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
}

/** Registers core authenticated `/api/*` routes. */
export function registerCoreApiRoutes(
  app: Hono<UiHonoEnv>,
  deps: CoreRoutesDeps,
): void {
  const { cwd, env, version } = deps;

  app.get("/api/state", (c) =>
    jsonResponse(c, 200, buildStatePayload(cwd, env, version, deps.adapterProvider)),
  );
  disallowOtherMethods(app, "/api/state");

  app.get("/api/about", (c) => {
    const home = batonHomeDir(env);
    const snapshot = createCliAdapterRegistrySnapshot(env);
    return jsonResponse(c, 200, {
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
      serverOrigin: deps.expectedOrigin(),
      platform: process.platform,
      arch: process.arch,
      runtime: process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`,
      cliPath: findCliBinaryPath(env),
      adapters: snapshot.adapters.map((adapter) => ({
        id: adapter.id,
        command: adapter.resolveCommand(env),
      })),
    });
  });
  disallowOtherMethods(app, "/api/about");

  app.post("/api/open-config-dir", async (c) => {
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
    return jsonResponse(c, 200, { ok: true, path: home });
  });
  disallowOtherMethods(app, "/api/open-config-dir");

  app.post("/api/pick-directory", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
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
    const result = await deps.pickDirectoryFn({
      ...(prompt ? { prompt } : {}),
      ...(defaultPath ? { defaultPath } : {}),
    });
    return jsonResponse(c, 200, result);
  });
  disallowOtherMethods(app, "/api/pick-directory");

  app.get("/api/insights", async (c) => {
    const range = parseInsightsRangeParam(c.req.query("range") ?? null);
    const host = parseInsightsHostParam(c.req.query("host") ?? null, env);
    const reportBuilder = deps.insightsProvider || buildInsightsReport;
    const report = await reportBuilder({ env, range, host });
    return jsonResponse(c, 200, report);
  });
  disallowOtherMethods(app, "/api/insights");

  app.post("/api/init", async (c) => {
    await initProject(cwd, { env });
    return jsonResponse(c, 200, buildStatePayload(cwd, env, version, deps.adapterProvider));
  });
  disallowOtherMethods(app, "/api/init");

  app.put("/api/ui-prefs", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
    if (!body) {
      throw new HttpError(400, "Invalid request body: expected JSON object");
    }
    const current = loadUiPrefs(env);
    const next = saveUiPrefs(env, {
      ...current,
      ...(body as UiPrefs),
    });
    return jsonResponse(c, 200, { ok: true, uiPrefs: next });
  });
  disallowOtherMethods(app, "/api/ui-prefs");

  app.put("/api/config", async (c) => {
    const body = await readOptionalJsonBodyFromContext(c);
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
    return jsonResponse(c, 200, { ok: true, config, configPath: file });
  });
  disallowOtherMethods(app, "/api/config");
}
