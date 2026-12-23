import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { CliAdapterProvider } from "../adapters/registry.js";
import { one, parseFlags } from "../lib/args.js";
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
import { packageRoot } from "../lib/paths.js";
import { redactProxyCredentials } from "../lib/proxy.js";
import type { CodedError, WritableLike } from "../types.js";
import { isRecord } from "./ui-prefs.js";
import { startUiServer, type UiServer } from "./ui.js";

export const DEFAULT_UI_STARTUP_GRACE_MS = 15_000;
const DEFAULT_UI_LAUNCH_BUFFER_MS = 15_000;
export const DEFAULT_UI_BACKGROUND_HANDSHAKE_MS =
  MACOS_APP_BUILD_TIMEOUT_MS + DEFAULT_UI_STARTUP_GRACE_MS + DEFAULT_UI_LAUNCH_BUFFER_MS;

interface ParsedUiArgs {
  browser?: string;
  port?: number;
  foreground?: boolean;
  serverOnly?: boolean;
  autoShutdown?: boolean;
  tab?: string;
  mr?: string;
}

export interface UiCommandOptions {
  cwd?: string;
  stdout?: WritableLike;
  stderr?: WritableLike;
  stdin?: NodeJS.ReadableStream | string;
  env?: NodeJS.ProcessEnv;
  version?: string;
  adapterProvider?: CliAdapterProvider;
  idleGraceMs?: number;
  startupGraceMs?: number;
  heartbeatIntervalMs?: number;
  initialTab?: string;
  initialMrUrl?: string;
  launchAppWindow?: (url: string, options?: LaunchAppWindowOptions) => LaunchAppWindowResult;
  spawnBackgroundImpl?: typeof spawn;
}

type UiDaemonIpcMessage =
  | { type: "baton_ui_ready"; origin: string; browser: string }
  | { type: "baton_ui_error"; message: string; code?: string };

const UI_TAB_ALIASES: Record<string, string> = {
  mr: "__mr__",
  providers: "__providers__",
  plugins: "__plugins__",
  insights: "__insights__",
  traces: "__traces__",
  trace: "__traces__",
  settings: "__settings__",
  about: "__about__",
};

/** Normalize friendly CLI/bootstrap tab names (`mr`, `plugins`, `insights`, `settings`, `about`) to internal tab IDs. */
export function normalizeUiTabAlias(raw: string): string {
  const trimmed = raw.trim();
  return UI_TAB_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

export function parseUiArgs(args: string[]): ParsedUiArgs {
  const flags = parseFlags(
    args,
    ["browser", "port", "tab", "mr"],
    ["foreground", "server-only", "auto-shutdown"],
  );
  const rawBrowser = one(flags, "browser");
  let browser: string | undefined;
  if (rawBrowser !== undefined) {
    browser = rawBrowser.trim();
    if (!browser) throw new Error("--browser must not be empty");
  }
  const serverOnly = Boolean(flags["server-only"]);
  if (serverOnly && browser !== undefined) {
    throw new Error("--server-only cannot be combined with --browser");
  }
  const autoShutdown = Boolean(flags["auto-shutdown"]);
  if (autoShutdown && !serverOnly) {
    throw new Error("--auto-shutdown requires --server-only");
  }
  const rawPort = one(flags, "port");
  let port: number | undefined;
  if (rawPort !== undefined) {
    const trimmed = rawPort.trim();
    const parsed = Number(trimmed);
    if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65_535) {
      throw new Error("--port must be an integer from 0 to 65535");
    }
    port = parsed;
  }
  const rawTab = one(flags, "tab");
  let tab: string | undefined;
  if (rawTab !== undefined) {
    const trimmed = rawTab.trim();
    if (!trimmed) throw new Error("--tab must not be empty");
    tab = normalizeUiTabAlias(trimmed);
  }
  const rawMr = one(flags, "mr");
  let mr: string | undefined;
  if (rawMr !== undefined) {
    mr = rawMr.trim();
    if (!mr) throw new Error("--mr must not be empty");
  }
  return {
    ...(browser !== undefined ? { browser } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(flags.foreground ? { foreground: true } : {}),
    ...(serverOnly ? { serverOnly: true } : {}),
    ...(autoShutdown ? { autoShutdown: true } : {}),
    ...(tab !== undefined ? { tab } : {}),
    ...(mr !== undefined ? { mr } : {}),
  };
}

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

function buildIpcError(message: string, code?: string): UiDaemonIpcMessage {
  return {
    type: "baton_ui_error",
    message: redactProxyCredentials(message),
    ...(code ? { code } : {}),
  };
}

function notifyIpcCaughtError(error: unknown): void {
  const err = error instanceof Error ? error : new Error(String(error));
  notifyIpc(buildIpcError(err.message, (err as CodedError).code), true);
}

function watchStartupGrace(
  uiServer: UiServer,
  startupGraceMs: number,
  callbacks?: {
    onConnect?: () => void;
    onTimeout?: () => void;
  },
): { clear: () => void; dispose: () => void } {
  let timer: NodeJS.Timeout | null = null;
  const clear = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
  const unsubscribe = uiServer.onSseConnect(() => {
    clear();
    callbacks?.onConnect?.();
  });
  if (uiServer.hasHadSseClient()) {
    clear();
    callbacks?.onConnect?.();
  } else {
    timer = setTimeout(() => {
      timer = null;
      if (!uiServer.hasHadSseClient() && uiServer.clientCount() === 0) {
        callbacks?.onTimeout?.();
        void uiServer.close();
      }
    }, startupGraceMs);
    timer.unref?.();
  }
  return {
    clear,
    dispose: () => {
      clear();
      unsubscribe();
    },
  };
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
    ...(parsed.tab ? ["--tab", parsed.tab] : []),
    ...(parsed.mr ? ["--mr", parsed.mr] : []),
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

function shouldWatchStdinStream(
  stdinOption: UiCommandOptions["stdin"],
): NodeJS.ReadableStream | null {
  if (stdinOption !== undefined && typeof stdinOption !== "string" && stdinOption !== process.stdin) {
    return stdinOption;
  }
  if (process.stdin.isTTY) {
    return process.stdin;
  }
  try {
    const stat = fs.fstatSync(0);
    if (stat.isFIFO() || stat.isSocket()) {
      return process.stdin;
    }
  } catch {
    // stdin fd unavailable
  }
  return null;
}

async function runUiServerOnly(
  parsed: ParsedUiArgs,
  options: UiCommandOptions,
): Promise<number> {
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const env = options.env || process.env;
  const autoShutdown = Boolean(parsed.autoShutdown);

  const initialMrUrl = parsed.mr ?? options.initialMrUrl;
  const rawInitialTab = parsed.tab ?? (options.initialTab?.trim() || undefined);
  const initialTab =
    (rawInitialTab ? normalizeUiTabAlias(rawInitialTab) : undefined) ??
    (initialMrUrl ? "__mr__" : undefined);

  const uiServer = await startUiServer({
    cwd,
    env,
    port: parsed.port,
    version: options.version,
    adapterProvider: options.adapterProvider,
    idleGraceMs: options.idleGraceMs,
    heartbeatIntervalMs: options.heartbeatIntervalMs,
    autoShutdown,
    ...(initialTab ? { initialTab } : {}),
    ...(initialMrUrl ? { initialMrUrl } : {}),
  });

  const shutdown = () => {
    void uiServer.close();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  const startupGrace = autoShutdown
    ? watchStartupGrace(uiServer, options.startupGraceMs ?? DEFAULT_UI_STARTUP_GRACE_MS)
    : null;

  const watchedStdin = autoShutdown ? null : shouldWatchStdinStream(options.stdin);
  if (watchedStdin) {
    const readable = watchedStdin as NodeJS.ReadableStream & {
      readableEnded?: boolean;
      destroyed?: boolean;
      resume?: () => void;
    };
    watchedStdin.once("end", shutdown);
    watchedStdin.once("close", shutdown);
    watchedStdin.once("error", shutdown);
    readable.resume?.();
    if (readable.readableEnded || readable.destroyed) {
      shutdown();
    }
  }

  const readyPayload = {
    type: "baton_ui_ready",
    origin: uiServer.origin,
    url: uiServer.url,
    port: uiServer.port,
    token: uiServer.token,
    pid: process.pid,
  };
  stdout.write(`${JSON.stringify(readyPayload)}\n`);

  try {
    await uiServer.waitForClose();
    return 0;
  } finally {
    startupGrace?.dispose();
    process.removeListener("SIGINT", shutdown);
    process.removeListener("SIGTERM", shutdown);
    if (watchedStdin) {
      watchedStdin.removeListener("end", shutdown);
      watchedStdin.removeListener("close", shutdown);
      watchedStdin.removeListener("error", shutdown);
      (watchedStdin as NodeJS.ReadableStream & { pause?: () => void }).pause?.();
    }
  }
}

export async function runUi(args: string[], options: UiCommandOptions = {}): Promise<number> {
  const parsed = parseUiArgs(args);
  const initialMrUrl = parsed.mr ?? (options.initialMrUrl?.trim() || undefined);
  const rawInitialTab = parsed.tab ?? (options.initialTab?.trim() || undefined);
  const initialTab =
    (rawInitialTab ? normalizeUiTabAlias(rawInitialTab) : undefined) ??
    (initialMrUrl ? "__mr__" : undefined);
  const effectiveParsed: ParsedUiArgs = {
    ...parsed,
    ...(initialTab ? { tab: initialTab } : {}),
    ...(initialMrUrl ? { mr: initialMrUrl } : {}),
  };
  if (effectiveParsed.serverOnly) {
    return runUiServerOnly(effectiveParsed, options);
  }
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
    effectiveParsed.foreground === true ||
    env.BATON_UI_FOREGROUND === "1" ||
    (hasInProcessOverrides && options.spawnBackgroundImpl === undefined);

  if (!runForeground) {
    return runUiBackground(effectiveParsed, {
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
      port: effectiveParsed.port,
      version: options.version,
      adapterProvider: options.adapterProvider,
      idleGraceMs: options.idleGraceMs,
      heartbeatIntervalMs: options.heartbeatIntervalMs,
      ...(initialTab ? { initialTab } : {}),
      ...(initialMrUrl ? { initialMrUrl } : {}),
    });
  } catch (error) {
    notifyIpcCaughtError(error);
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
    notifyIpcCaughtError(error);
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
    sendIpcOnce(buildIpcError(message, code));
  };

  let spawnError: Error | null = null;
  let earlyBrowserExitCode: number | null = null;
  let startupTimedOut = false;

  const startupGrace = watchStartupGrace(uiServer, startupGraceMs, {
    onConnect: () => {
      earlyBrowserExitCode = null;
      startupTimedOut = false;
      sendReadyOnce();
    },
    onTimeout: () => {
      if (isDaemonChild) {
        startupTimedOut = true;
        sendErrorOnce(
          `UI_STARTUP_TIMEOUT: OpenBaton UI did not connect within ${startupGraceMs}ms`,
          "UI_STARTUP_TIMEOUT",
        );
      }
    },
  });

  const onChildError = (err: Error) => {
    if (!uiServer.hasHadSseClient()) {
      spawnError = err;
      startupGrace.clear();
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
      startupGrace.clear();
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
    startupGrace.dispose();
    launched.child.removeListener("error", onChildError);
    launched.child.removeListener("exit", onChildExit);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}
