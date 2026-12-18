import fs from "node:fs";
import path from "node:path";
import { isRecord } from "../../types.js";
import { resolveTrustedExecutable } from "../fs-utils.js";
import { hostHome, packageRoot as defaultPackageRoot } from "../paths.js";
import { normalizeVersionString } from "./semver.js";
import {
  PACKAGE_NAME,
  type DetectInstallMethodOptions,
  type InstallMethod,
} from "./types.js";

export function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function normalizePathForMatch(targetPath: string, platform: NodeJS.Platform): string {
  const forward = targetPath.replaceAll("\\", "/").replace(/\/+$/, "");
  return platform === "win32" ? forward.toLowerCase() : forward;
}

function isPathUnder(
  candidate: string | undefined,
  baseDir: string | undefined,
  platform: NodeJS.Platform,
): boolean {
  if (!candidate || !baseDir) return false;
  const normCandidate = normalizePathForMatch(candidate, platform);
  const normBase = normalizePathForMatch(baseDir, platform);
  if (!normCandidate || !normBase) return false;
  return normCandidate === normBase || normCandidate.startsWith(`${normBase}/`);
}

function hasGitMarker(dirPath: string): boolean {
  try {
    return fs.existsSync(path.join(dirPath, ".git"));
  } catch {
    return false;
  }
}

export function findPackageRootFromBin(binPath: string): string | null {
  let current = path.dirname(binPath);
  for (let depth = 0; depth < 6; depth += 1) {
    const pkgFile = path.join(current, "package.json");
    if (fs.existsSync(pkgFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(pkgFile, "utf8")) as unknown;
        if (isRecord(parsed) && parsed.name === PACKAGE_NAME) {
          return current;
        }
      } catch {
        // continue walking
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/**
 * Detect how Baton was installed (`npm-global`, `bun-global`, `pnpm-global`, `local-checkout`, or `unknown`).
 */
export function detectInstallMethod(options: DetectInstallMethodOptions = {}): InstallMethod {
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const pkgRoot = path.resolve(options.packageRoot || defaultPackageRoot());
  const realPkgRoot = tryRealpath(pkgRoot) || pkgRoot;
  const binPath = options.binPath ? path.resolve(options.binPath) : undefined;
  const realBinPath = binPath ? tryRealpath(binPath) || binPath : undefined;

  // Check local git checkout first so `bun link` / `npm link` symlinks into a checkout
  // are always classified as local-checkout rather than global package-manager installs.
  if (hasGitMarker(pkgRoot) || hasGitMarker(realPkgRoot)) {
    return "local-checkout";
  }
  if (realBinPath) {
    const binPkgRoot = findPackageRootFromBin(realBinPath);
    if (binPkgRoot && hasGitMarker(binPkgRoot)) {
      return "local-checkout";
    }
  }

  const candidatePaths = [pkgRoot, realPkgRoot, binPath, realBinPath].filter(
    (item): item is string => Boolean(item),
  );

  // Bun global
  const bunInstallRoot = env.BUN_INSTALL?.trim() || path.join(hostHome(env), ".bun");
  const bunGlobalDir = path.join(bunInstallRoot, "install", "global");
  const bunBinDir = path.join(bunInstallRoot, "bin");
  for (const candidate of candidatePaths) {
    const norm = normalizePathForMatch(candidate, platform);
    if (
      isPathUnder(candidate, bunGlobalDir, platform) ||
      isPathUnder(candidate, bunBinDir, platform) ||
      norm.includes("/.bun/install/global/") ||
      norm.endsWith("/.bun/install/global") ||
      norm.includes("/.bun/bin/")
    ) {
      return "bun-global";
    }
  }

  // pnpm global
  const pnpmHome = env.PNPM_HOME?.trim();
  for (const candidate of candidatePaths) {
    const norm = normalizePathForMatch(candidate, platform);
    if (
      (pnpmHome && isPathUnder(candidate, pnpmHome, platform)) ||
      norm.includes("/pnpm/global/") ||
      norm.includes("/pnpm-global/") ||
      norm.includes("/.local/share/pnpm/") ||
      norm.includes("/library/pnpm/") ||
      norm.includes("/appdata/local/pnpm/")
    ) {
      return "pnpm-global";
    }
  }

  // npm global
  const npmPrefix = env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim();
  const pkgSuffix = normalizePathForMatch(`/node_modules/${PACKAGE_NAME}`, platform);
  for (const candidate of candidatePaths) {
    const norm = normalizePathForMatch(candidate, platform);
    if (
      (npmPrefix && isPathUnder(candidate, npmPrefix, platform)) ||
      norm.includes(`/lib${pkgSuffix}`) ||
      norm.includes(`/npm${pkgSuffix}`) ||
      norm.includes(`/appdata/roaming/npm${pkgSuffix}`) ||
      norm.includes(`/.npm-global${pkgSuffix}`) ||
      norm.includes(`/.npm-packages${pkgSuffix}`)
    ) {
      return "npm-global";
    }
  }

  return "unknown";
}

export function readInstalledVersion(pkgRoot: string, fallback = "0.0.0"): string {
  try {
    const pkgPath = path.join(pkgRoot, "package.json");
    if (!fs.existsSync(pkgPath)) return fallback;
    const raw = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as unknown;
    if (isRecord(raw) && typeof raw.version === "string" && raw.version.trim()) {
      return normalizeVersionString(raw.version);
    }
  } catch {
    // fallback below
  }
  return fallback;
}

function isExecutableOnDisk(candidate: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform !== "win32") {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function deriveNpmPrefixFromPackageRoot(pkgRoot: string): string | null {
  const oneUp = path.dirname(pkgRoot);
  const twoUp = path.dirname(oneUp);
  const nodeModulesDir =
    path.basename(twoUp) === "node_modules"
      ? twoUp
      : path.basename(oneUp) === "node_modules"
        ? oneUp
        : null;
  if (!nodeModulesDir) return null;
  const container = path.dirname(nodeModulesDir);
  return path.basename(container) === "lib" ? path.dirname(container) : container;
}

/**
 * Resolve the newly installed `baton` binary from the package manager's global bin, PATH, or package root.
 */
export function resolveUpdatedBatonBinary(options: {
  installMethod: InstallMethod;
  packageRoot: string;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  overridePath?: string;
}): string | null {
  if (options.overridePath) return options.overridePath;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const binNames = platform === "win32" ? ["baton.cmd", "baton.exe", "baton"] : ["baton"];
  const binDirs: string[] = [];

  if (options.installMethod === "bun-global") {
    const bunInstall = env.BUN_INSTALL?.trim() || path.join(hostHome(env), ".bun");
    binDirs.push(path.join(bunInstall, "bin"));
  } else if (options.installMethod === "pnpm-global") {
    const pnpmHome = env.PNPM_HOME?.trim();
    if (pnpmHome) binDirs.push(pnpmHome);
  } else if (options.installMethod === "npm-global") {
    const npmPrefixes = [
      env.NPM_CONFIG_PREFIX?.trim() || env.npm_config_prefix?.trim(),
      deriveNpmPrefixFromPackageRoot(options.packageRoot),
    ];
    for (const prefix of npmPrefixes) {
      if (prefix) {
        binDirs.push(platform === "win32" ? prefix : path.join(prefix, "bin"));
      }
    }
  }

  for (const dir of binDirs) {
    for (const name of binNames) {
      const candidate = path.join(dir, name);
      if (isExecutableOnDisk(candidate, platform)) {
        return candidate;
      }
    }
  }

  const fromPath = resolveTrustedExecutable("baton", { env, platform });
  if (fromPath) return fromPath;

  const distEntry = path.join(options.packageRoot, "dist", "bin", "baton.js");
  if (fs.existsSync(distEntry)) return distEntry;

  return null;
}
