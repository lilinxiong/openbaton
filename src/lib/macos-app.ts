import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CodedError } from "../types.js";
import { writeFileAtomicSync } from "./fs-utils.js";
import { batonHomeDir, hostHome, packageRoot } from "./paths.js";
import { readInstalledVersion } from "./self-update.js";

export const MACOS_APP_SHELL_VERSION = "11";
export const MACOS_APP_NAME = "OpenBaton";
const MACOS_APP_MINIMUM_SYSTEM_VERSION = "26.0";
const MACOS_APP_MINIMUM_DARWIN_MAJOR = 25; // macOS Tahoe
export const MACOS_APP_BUILD_TIMEOUT_MS = 300_000;

export interface MacOsAppBundleResult {
  appDir: string;
  executable: string;
  rebuilt: boolean;
}

export interface EnsureMacOsAppOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  darwinRelease?: string;
  logoPath?: string;
  appDir?: string;
  version?: string;
}

export interface MacOsLauncherMetadata {
  version: number;
  packageRoot: string;
  cliEntry: string;
  runtimePath: string | null;
  nodePath: string | null;
  bunPath: string | null;
  batonPath: string | null;
  installPathEnv: string;
}

export interface InstallMacOsAppOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  darwinRelease?: string;
  logoPath?: string;
  version?: string;
}

export interface InstallMacOsAppResult {
  appDir: string;
  executable: string;
  launcherPath: string;
  rebuilt: boolean;
}

export interface UninstallMacOsAppOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
}

export interface UninstallMacOsAppResult {
  appDir: string;
  removed: boolean;
}

export interface OpenMacOsAppOptions {
  dir?: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  darwinRelease?: string;
  openImpl?: (appDir: string, env: NodeJS.ProcessEnv) => void;
}

export interface OpenMacOsAppResult {
  appDir: string;
  executable: string;
}

const swiftSourceDir = path.join(packageRoot(), "templates", "macos-app");

export const SWIFT_APP_SOURCE_FILES = Object.freeze([
  "main.swift",
  "ShellEnvironmentResolver.swift",
  "RingLogBuffer.swift",
  "BatonWindow.swift",
  "OpenBatonApp.swift",
  "AppDelegate+Menus.swift",
  "AppDelegate+Backend.swift",
  "AppDelegate+WebView.swift",
  "AuthLoginWindowController.swift",
]);

const swiftPackageFiles = ["Package.swift", "Package.resolved"].map((name) => ({
  name,
  contents: fs.readFileSync(path.join(swiftSourceDir, name), "utf8"),
}));

const swiftSources = SWIFT_APP_SOURCE_FILES.map((name) => ({
  name,
  contents: fs.readFileSync(path.join(swiftSourceDir, name), "utf8"),
}));

export const SWIFT_APP_SOURCE: string = swiftSources.map(({ contents }) => contents).join("\n");

function renderInfoPlist(shortVersion: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleDisplayName</key>
  <string>${MACOS_APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${MACOS_APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>dev.openbaton.ui</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${MACOS_APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>${shortVersion}</string>
  <key>CFBundleVersion</key>
  <string>${MACOS_APP_SHELL_VERSION}</string>
  <key>LSMinimumSystemVersion</key>
  <string>${MACOS_APP_MINIMUM_SYSTEM_VERSION}</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
`;
}

function codedError(code: string, message: string): CodedError {
  const err = new Error(`${code}: ${message}`) as CodedError;
  err.code = code;
  return err;
}

function assertDarwinPlatform(platform: NodeJS.Platform, action: string): void {
  if (platform !== "darwin") {
    throw codedError(
      "MACOS_APP_UNSUPPORTED_PLATFORM",
      `${action} is only supported on darwin (got ${platform})`,
    );
  }
}

function supportsNativeMacOsShell(darwinRelease = process.platform === "darwin" ? os.release() : undefined): boolean {
  // Darwin releases are relevant only on macOS; a caller may supply one for platform simulation.
  return darwinRelease === undefined || Number(darwinRelease.split(".")[0]) >= MACOS_APP_MINIMUM_DARWIN_MAJOR;
}

function assertSupportedMacOsVersion(darwinRelease?: string): void {
  if (!supportsNativeMacOsShell(darwinRelease)) {
    throw codedError(
      "MACOS_APP_UNSUPPORTED_VERSION",
      `OpenBaton.app requires macOS ${MACOS_APP_MINIMUM_SYSTEM_VERSION} or newer.`,
    );
  }
}

function bundleExecutablePath(appDir: string): string {
  return path.join(appDir, "Contents", "MacOS", MACOS_APP_NAME);
}

export function resolveMacOsAppBundleDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), `${MACOS_APP_NAME}.app`);
}

export function resolveMacOsAppBinary(env: NodeJS.ProcessEnv = process.env): string {
  return bundleExecutablePath(resolveMacOsAppBundleDir(env));
}

export function defaultMacOsApplicationsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(hostHome(env), "Applications");
}

export function resolveInstalledMacOsAppBundleDir(
  env: NodeJS.ProcessEnv = process.env,
  dir?: string,
): string {
  const baseDir = dir ? path.resolve(dir) : defaultMacOsApplicationsDir(env);
  return path.join(baseDir, `${MACOS_APP_NAME}.app`);
}

export function resolveInstalledMacOsAppBinary(
  env: NodeJS.ProcessEnv = process.env,
  dir?: string,
): string {
  return bundleExecutablePath(resolveInstalledMacOsAppBundleDir(env, dir));
}

function findExecutable(names: readonly string[], env: NodeJS.ProcessEnv): string | null {
  for (const name of names) {
    if (name.startsWith("/")) {
      try {
        if (fs.statSync(name).isFile()) return name;
      } catch {
        // continue
      }
      continue;
    }
    const rawPath = env.PATH || "/usr/bin:/bin:/usr/local/bin";
    for (const dir of rawPath.split(":").filter(Boolean)) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  return null;
}

export function isMacOsNativeShellAvailable(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  darwinRelease?: string,
): boolean {
  if (platform !== "darwin" || !supportsNativeMacOsShell(darwinRelease)) return false;
  if (fs.existsSync(resolveMacOsAppBinary(env))) return true;
  return findExecutable(["/usr/bin/swift", "swift"], env) !== null;
}

export function buildMacOsLauncherMetadata(env: NodeJS.ProcessEnv = process.env): MacOsLauncherMetadata {
  const root = packageRoot();
  const distEntry = path.join(root, "dist", "bin", "baton.js");
  const srcEntry = path.join(root, "bin", "baton.ts");
  const cliEntry = fs.existsSync(distEntry)
    ? distEntry
    : fs.existsSync(srcEntry)
      ? srcEntry
      : distEntry;

  let runtimePath: string | null = null;
  try {
    if (process.execPath && fs.statSync(process.execPath).isFile()) {
      runtimePath = process.execPath;
    }
  } catch {
    runtimePath = null;
  }

  return {
    version: 1,
    packageRoot: root,
    cliEntry,
    runtimePath,
    nodePath: findExecutable(["node", "/opt/homebrew/bin/node", "/usr/local/bin/node"], env),
    bunPath: findExecutable(
      ["bun", path.join(hostHome(env), ".bun", "bin", "bun"), "/opt/homebrew/bin/bun", "/usr/local/bin/bun"],
      env,
    ),
    batonPath: findExecutable(["baton"], env),
    installPathEnv: env.PATH || "",
  };
}

function writeLauncherMetadataIfChanged(resourcesDir: string, metadata: MacOsLauncherMetadata): string {
  const launcherPath = path.join(resourcesDir, "launcher.json");
  const nextJson = `${JSON.stringify(metadata, null, 2)}\n`;
  try {
    if (fs.existsSync(launcherPath) && fs.readFileSync(launcherPath, "utf8") === nextJson) {
      return launcherPath;
    }
  } catch {
    // rewrite below
  }
  writeFileAtomicSync(launcherPath, nextJson, { dirMode: 0o755, fileMode: 0o644 });
  return launcherPath;
}

function computeShellStamp(logoFile: string, infoPlist: string): string {
  const hash = crypto.createHash("sha256");
  hash.update(MACOS_APP_SHELL_VERSION);
  hash.update("\0");
  for (const { name, contents } of [...swiftPackageFiles, ...swiftSources]) {
    hash.update(name);
    hash.update("\0");
    hash.update(contents);
    hash.update("\0");
  }
  hash.update("\0");
  hash.update(infoPlist);
  try {
    const stat = fs.statSync(logoFile);
    hash.update(`\0logo:${stat.size}:${Math.trunc(stat.mtimeMs)}`);
  } catch {
    hash.update("\0logo:none");
  }
  return hash.digest("hex");
}

function buildIcnsIcon(logoFile: string, outputIcns: string, env: NodeJS.ProcessEnv): boolean {
  const sips = findExecutable(["/usr/bin/sips", "sips"], env);
  const iconutil = findExecutable(["/usr/bin/iconutil", "iconutil"], env);
  if (!sips || !iconutil || !fs.existsSync(logoFile)) return false;

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbaton-icon-"));
  const iconsetDir = path.join(tempDir, "AppIcon.iconset");
  fs.mkdirSync(iconsetDir, { recursive: true });
  try {
    const sizes: Array<[number, string]> = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
      [1024, "icon_512x512@2x.png"],
    ];
    for (const [size, filename] of sizes) {
      execFileSync(sips, ["-z", String(size), String(size), logoFile, "--out", path.join(iconsetDir, filename)], {
        stdio: "ignore",
        timeout: 15_000,
      });
    }
    execFileSync(iconutil, ["-c", "icns", iconsetDir, "-o", outputIcns], {
      stdio: "ignore",
      timeout: 15_000,
    });
    return fs.existsSync(outputIcns);
  } catch {
    return false;
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function buildMacOsAppBundleStrict(options: EnsureMacOsAppOptions = {}): InstallMacOsAppResult {
  const platform = options.platform || process.platform;
  assertDarwinPlatform(platform, "macOS app bundle");
  assertSupportedMacOsVersion(options.darwinRelease);

  const env = options.env || process.env;
  const appDir = options.appDir || resolveMacOsAppBundleDir(env);
  const executable = bundleExecutablePath(appDir);
  const resourcesDir = path.join(appDir, "Contents", "Resources");
  const stampFile = path.join(resourcesDir, "shell-stamp.txt");
  const logoFile = options.logoPath || path.join(packageRoot(), "assets", "logo.png");
  const shortVersion = options.version || readInstalledVersion(packageRoot(), "1.0");
  const infoPlist = renderInfoPlist(shortVersion);
  const expectedStamp = computeShellStamp(logoFile, infoPlist);
  const launcherMetadata = buildMacOsLauncherMetadata(env);

  if (fs.existsSync(executable) && fs.existsSync(stampFile)) {
    try {
      if (fs.readFileSync(stampFile, "utf8").trim() === expectedStamp) {
        const launcherPath = writeLauncherMetadataIfChanged(resourcesDir, launcherMetadata);
        return { appDir, executable, launcherPath, rebuilt: false };
      }
    } catch {
      // Rebuild below
    }
  }

  const swift = findExecutable(["/usr/bin/swift", "swift"], env);
  if (!swift) {
    throw codedError("MACOS_APP_SWIFTC_MISSING", "Swift was not found (install Swift 6.2 or newer with the macOS 26 SDK or newer via Xcode or Command Line Tools)");
  }

  const parentDir = path.dirname(appDir);
  fs.mkdirSync(parentDir, { recursive: true });
  const stageDir = `${appDir}.tmp-${process.pid}-${crypto.randomUUID().slice(0, 8)}`;
  const sourceDir = fs.mkdtempSync(path.join(os.tmpdir(), "openbaton-ui-"));

  try {
    const contentsDir = path.join(stageDir, "Contents");
    const macOsDir = path.join(contentsDir, "MacOS");
    const stageResourcesDir = path.join(contentsDir, "Resources");
    fs.mkdirSync(macOsDir, { recursive: true });
    fs.mkdirSync(stageResourcesDir, { recursive: true });

    fs.writeFileSync(path.join(contentsDir, "Info.plist"), infoPlist, "utf8");
    if (fs.existsSync(logoFile)) {
      fs.copyFileSync(logoFile, path.join(stageResourcesDir, "logo.png"));
      buildIcnsIcon(logoFile, path.join(stageResourcesDir, "AppIcon.icns"), env);
    }
    writeLauncherMetadataIfChanged(stageResourcesDir, launcherMetadata);

    for (const { name, contents } of [...swiftPackageFiles, ...swiftSources]) {
      fs.writeFileSync(path.join(sourceDir, name), contents, "utf8");
    }
    const stageExecutable = bundleExecutablePath(stageDir);
    const compileResult = spawnSync(
      swift,
      ["build", "--package-path", sourceDir, "--configuration", "release", "--disable-automatic-resolution"],
      {
        encoding: "utf8",
        timeout: MACOS_APP_BUILD_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...env, MACOSX_DEPLOYMENT_TARGET: MACOS_APP_MINIMUM_SYSTEM_VERSION },
      },
    );
    if (compileResult.error) {
      throw codedError("MACOS_APP_BUILD_FAILED", `SwiftPM execution failed: ${compileResult.error.message}`);
    }
    if (compileResult.status !== 0) {
      const detail = [compileResult.stdout, compileResult.stderr].filter(Boolean).join("\n").trim();
      throw codedError(
        "MACOS_APP_BUILD_FAILED",
        `SwiftPM build failed (exit ${compileResult.status ?? "null"}). Swift 6.2 or newer, the macOS 26 SDK or newer, and access to the locked dependencies are required.${detail ? `\n${detail}` : ""}`,
      );
    }
    fs.copyFileSync(path.join(sourceDir, ".build", "release", MACOS_APP_NAME), stageExecutable);

    fs.chmodSync(stageExecutable, 0o755);
    fs.writeFileSync(path.join(stageResourcesDir, "shell-stamp.txt"), `${expectedStamp}\n`, "utf8");

    if (fs.existsSync(appDir)) {
      fs.rmSync(appDir, { recursive: true, force: true });
    }
    fs.renameSync(stageDir, appDir);
    return {
      appDir,
      executable,
      launcherPath: path.join(resourcesDir, "launcher.json"),
      rebuilt: true,
    };
  } finally {
    fs.rmSync(sourceDir, { recursive: true, force: true });
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

/**
 * Ensure ~/.baton/OpenBaton.app is built and up-to-date on macOS.
 * Returns null if the platform/version is unsupported or Swift is unavailable (caller falls back to Chromium --app).
 */
export function ensureMacOsAppBundle(options: EnsureMacOsAppOptions = {}): MacOsAppBundleResult | null {
  try {
    const result = buildMacOsAppBundleStrict(options);
    return {
      appDir: result.appDir,
      executable: result.executable,
      rebuilt: result.rebuilt,
    };
  } catch {
    return null;
  }
}

/**
 * Build and install OpenBaton.app into ~/Applications (or an explicit --dir).
 * Throws a coded error on non-darwin platforms or when SwiftPM compilation fails.
 */
export function installMacOsAppBundle(options: InstallMacOsAppOptions = {}): InstallMacOsAppResult {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const appDir = resolveInstalledMacOsAppBundleDir(env, options.dir);
  return buildMacOsAppBundleStrict({
    env,
    platform,
    darwinRelease: options.darwinRelease,
    logoPath: options.logoPath,
    version: options.version,
    appDir,
  });
}

/** Uninstall OpenBaton.app from ~/Applications (or an explicit --dir). */
export function uninstallMacOsAppBundle(options: UninstallMacOsAppOptions = {}): UninstallMacOsAppResult {
  const platform = options.platform || process.platform;
  assertDarwinPlatform(platform, "macOS app uninstall");
  const env = options.env || process.env;
  const appDir = resolveInstalledMacOsAppBundleDir(env, options.dir);
  if (!fs.existsSync(appDir)) {
    return { appDir, removed: false };
  }
  fs.rmSync(appDir, { recursive: true, force: true });
  return { appDir, removed: true };
}

/** Open an installed OpenBaton.app via macOS LaunchServices (`open`). */
export function openMacOsAppBundle(options: OpenMacOsAppOptions = {}): OpenMacOsAppResult {
  const platform = options.platform || process.platform;
  assertDarwinPlatform(platform, "macOS app open");
  // LaunchServices checks compatibility against the selected installed bundle.
  const env = options.env || process.env;
  const candidates = options.dir
    ? [resolveInstalledMacOsAppBundleDir(env, options.dir)]
    : [
        resolveInstalledMacOsAppBundleDir(env),
        path.join("/Applications", `${MACOS_APP_NAME}.app`),
      ];

  let matchedAppDir: string | null = null;
  let matchedExecutable: string | null = null;
  for (const candidate of candidates) {
    const bin = bundleExecutablePath(candidate);
    if (fs.existsSync(candidate) && fs.existsSync(bin)) {
      matchedAppDir = candidate;
      matchedExecutable = bin;
      break;
    }
  }

  if (!matchedAppDir || !matchedExecutable) {
    const primary = candidates[0];
    throw codedError(
      "MACOS_APP_NOT_INSTALLED",
      `${MACOS_APP_NAME}.app is not installed at ${primary}. Run 'baton app install' first.`,
    );
  }

  if (options.openImpl) {
    options.openImpl(matchedAppDir, env);
  } else {
    const openBin = findExecutable(["/usr/bin/open", "open"], env) || "open";
    execFileSync(openBin, [matchedAppDir], { stdio: "ignore", env, timeout: 15_000 });
  }

  return { appDir: matchedAppDir, executable: matchedExecutable };
}
