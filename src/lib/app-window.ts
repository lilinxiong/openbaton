import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { CodedError } from "../types.js";
import { batonHomeDir, hostHome } from "./paths.js";
import { ensureMacOsAppBundle } from "./macos-app.js";

export const UI_BROWSER_NOT_FOUND = "UI_BROWSER_NOT_FOUND";
export const DEFAULT_APP_WINDOW_SIZE = "980,720";

export interface ChromiumBrowserMatch {
  executable: string;
  source: "option" | "env" | "candidate";
}

export interface ResolveChromiumBrowserOptions {
  browser?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  existsSync?: (target: string) => boolean;
}

export interface LaunchAppWindowOptions extends ResolveChromiumBrowserOptions {
  userDataDir?: string;
  windowSize?: string;
  detached?: boolean;
  spawnImpl?: typeof spawn;
  useNativeMacApp?: boolean;
}

export interface LaunchAppWindowResult {
  browser: string;
  source: ChromiumBrowserMatch["source"] | "macos-native";
  args: string[];
  userDataDir: string;
  child: ChildProcess;
}

const LINUX_CANDIDATES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "brave-browser",
] as const;

function pathModuleFor(platform: NodeJS.Platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function defaultExists(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function browserNotFoundError(
  platform: NodeJS.Platform,
  configured?: { value: string; source: "option" | "env" },
): CodedError {
  const supported =
    platform === "darwin"
      ? "Google Chrome, Microsoft Edge, Brave Browser, Chromium, Vivaldi"
      : platform === "win32"
        ? "Microsoft Edge, Google Chrome, Brave Browser"
        : LINUX_CANDIDATES.join(", ");
  const prefix = configured
    ? configured.source === "option"
      ? `Specified browser executable was not found: ${configured.value}. `
      : `BATON_UI_BROWSER was not found: ${configured.value}. `
    : "No supported Chromium-family browser was found. ";
  const err = new Error(
    `${UI_BROWSER_NOT_FOUND}: ${prefix}Baton UI requires a Chromium-family browser supporting --app standalone window mode (normal browser tab fallback is disabled). Supported on ${platform}: ${supported}. Install one or set BATON_UI_BROWSER=/path/to/browser.`,
  ) as CodedError;
  err.code = UI_BROWSER_NOT_FOUND;
  return err;
}

function hasPathSeparator(value: string, platform: NodeJS.Platform): boolean {
  return value.includes("/") || (platform === "win32" && value.includes("\\"));
}

function resolveMacAppBundle(
  target: string,
  exists: (candidate: string) => boolean,
): string | null {
  const normalized = target.replace(/\/+$/, "");
  if (!normalized) return null;
  if (exists(normalized)) return normalized;
  if (normalized.toLowerCase().endsWith(".app")) {
    const base = path.posix.basename(normalized);
    const appName = base.slice(0, -4);
    if (appName) {
      const bundled = path.posix.join(normalized, "Contents", "MacOS", appName);
      if (exists(bundled)) return bundled;
    }
  }
  return null;
}

function resolveCommandOnPath(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (candidate: string) => boolean,
): string | null {
  const pathApi = pathModuleFor(platform);
  const rawPath =
    platform === "win32"
      ? (env.PATH ?? env.Path ?? "")
      : (env.PATH ?? "/usr/local/bin:/usr/bin:/bin");
  const dirs = rawPath
    .split(pathApi.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  const names =
    platform === "win32" && !pathApi.extname(command)
      ? [command, `${command}.exe`]
      : [command];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = pathApi.join(dir, name);
      if (exists(candidate)) return candidate;
    }
  }
  return null;
}

function resolveExplicitBrowser(
  raw: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  exists: (candidate: string) => boolean,
): string | null {
  const value = raw.trim();
  if (!value) return null;
  if (hasPathSeparator(value, platform)) {
    if (platform === "darwin") return resolveMacAppBundle(value, exists);
    return exists(value) ? value : null;
  }
  return resolveCommandOnPath(value, env, platform, exists);
}

function macCandidates(env: NodeJS.ProcessEnv): string[] {
  const home = hostHome(env);
  const bundles = [
    ["Google Chrome.app", "Google Chrome"],
    ["Microsoft Edge.app", "Microsoft Edge"],
    ["Brave Browser.app", "Brave Browser"],
    ["Chromium.app", "Chromium"],
    ["Vivaldi.app", "Vivaldi"],
  ] as const;
  const candidates: string[] = [];
  for (const [bundle, binary] of bundles) {
    candidates.push(path.posix.join("/Applications", bundle, "Contents", "MacOS", binary));
    if (home) {
      candidates.push(path.posix.join(home, "Applications", bundle, "Contents", "MacOS", binary));
    }
  }
  return candidates;
}

function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const win = path.win32;
  const home = hostHome(env);
  const programFiles = env.PROGRAMFILES || env.ProgramFiles || "C:\\Program Files";
  const programFilesX86 = env["PROGRAMFILES(X86)"] || env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const localAppData =
    env.LOCALAPPDATA ||
    env.LocalAppData ||
    (home ? win.join(home, "AppData", "Local") : "");
  const roots = [...new Set([programFiles, programFilesX86, localAppData].filter(Boolean))];
  const x86FirstRoots = [...new Set([programFilesX86, programFiles, localAppData].filter(Boolean))];

  const candidates: string[] = [];
  for (const root of x86FirstRoots) {
    candidates.push(win.join(root, "Microsoft", "Edge", "Application", "msedge.exe"));
  }
  for (const root of roots) {
    candidates.push(win.join(root, "Google", "Chrome", "Application", "chrome.exe"));
  }
  for (const root of roots) {
    candidates.push(win.join(root, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
  }
  return candidates;
}

export function listChromiumCandidates(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (platform === "darwin") return macCandidates(env);
  if (platform === "win32") return windowsCandidates(env);
  return [...LINUX_CANDIDATES];
}

export function resolveChromiumBrowser(
  options: ResolveChromiumBrowserOptions = {},
): ChromiumBrowserMatch {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const exists = options.existsSync || defaultExists;

  const explicitOption = String(options.browser || "").trim();
  if (explicitOption) {
    const resolved = resolveExplicitBrowser(explicitOption, env, platform, exists);
    if (!resolved) {
      throw browserNotFoundError(platform, { value: explicitOption, source: "option" });
    }
    return { executable: resolved, source: "option" };
  }

  const fromEnv = String(env.BATON_UI_BROWSER || "").trim();
  if (fromEnv) {
    const resolved = resolveExplicitBrowser(fromEnv, env, platform, exists);
    if (!resolved) {
      throw browserNotFoundError(platform, { value: fromEnv, source: "env" });
    }
    return { executable: resolved, source: "env" };
  }

  if (platform === "darwin" || platform === "win32") {
    for (const candidate of listChromiumCandidates(platform, env)) {
      if (exists(candidate)) {
        return { executable: candidate, source: "candidate" };
      }
    }
    if (platform === "win32") {
      for (const command of ["msedge.exe", "chrome.exe", "brave.exe"]) {
        const found = resolveCommandOnPath(command, env, platform, exists);
        if (found) return { executable: found, source: "candidate" };
      }
    }
    throw browserNotFoundError(platform);
  }

  for (const command of LINUX_CANDIDATES) {
    const resolved = resolveCommandOnPath(command, env, platform, exists);
    if (resolved) return { executable: resolved, source: "candidate" };
  }

  throw browserNotFoundError(platform);
}

export function resolveUiProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), "ui-profile");
}

export function buildAppWindowArgs(
  url: string,
  options: { userDataDir?: string; env?: NodeJS.ProcessEnv; windowSize?: string } = {},
): string[] {
  const trimmedUrl = String(url || "").trim();
  if (!trimmedUrl) {
    throw new Error("App window URL must be a non-empty string");
  }
  const userDataDir = options.userDataDir || resolveUiProfileDir(options.env);
  const windowSize = options.windowSize || DEFAULT_APP_WINDOW_SIZE;
  return [
    `--app=${trimmedUrl}`,
    `--user-data-dir=${userDataDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    `--window-size=${windowSize}`,
  ];
}

export function launchAppWindow(
  url: string,
  options: LaunchAppWindowOptions = {},
): LaunchAppWindowResult {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const spawnImpl = options.spawnImpl || spawn;
  const windowSize = options.windowSize || DEFAULT_APP_WINDOW_SIZE;
  const trimmedUrl = String(url || "").trim();
  if (!trimmedUrl) {
    throw new Error("App window URL must be a non-empty string");
  }

  const hasExplicitBrowser =
    Boolean(String(options.browser || "").trim()) ||
    Boolean(String(env.BATON_UI_BROWSER || "").trim());
  const allowNativeMacApp =
    options.useNativeMacApp ??
    (platform === "darwin" &&
      !hasExplicitBrowser &&
      options.existsSync === undefined &&
      options.spawnImpl === undefined);

  if (allowNativeMacApp) {
    const bundle = ensureMacOsAppBundle({ env, platform });
    if (bundle) {
      const args = ["--url", trimmedUrl, "--window-size", windowSize];
      const child = spawnImpl(bundle.executable, args, {
        env,
        stdio: "ignore",
        detached: options.detached ?? false,
      });
      return {
        browser: bundle.appDir,
        source: "macos-native",
        args,
        userDataDir: bundle.appDir,
        child,
      };
    }
  }

  const resolved = resolveChromiumBrowser({
    browser: options.browser,
    env,
    platform,
    existsSync: options.existsSync,
  });
  const userDataDir = options.userDataDir || resolveUiProfileDir(env);
  const args = buildAppWindowArgs(trimmedUrl, {
    userDataDir,
    env,
    windowSize,
  });
  const child = spawnImpl(resolved.executable, args, {
    env,
    stdio: "ignore",
    detached: options.detached ?? false,
  });
  return {
    browser: resolved.executable,
    source: resolved.source,
    args,
    userDataDir,
    child,
  };
}
