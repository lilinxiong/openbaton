import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_WIN32_PATHEXT = [".EXE", ".CMD", ".BAT", ".COM"] as const;

function getEnvVar(
  env: NodeJS.ProcessEnv,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (env[key] !== undefined) {
    return env[key];
  }
  if (platform !== "win32") {
    return undefined;
  }
  const lowerKey = key.toLowerCase();
  for (const [entryKey, entryValue] of Object.entries(env)) {
    if (entryKey.toLowerCase() === lowerKey && entryValue !== undefined) {
      return entryValue;
    }
  }
  return undefined;
}

function normalizeComparePath(resolvedPath: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? resolvedPath.toLowerCase() : resolvedPath;
}

function tryRealpath(targetPath: string): string | null {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return null;
  }
}

function buildExcludedDirSet(
  excludeDirs: readonly string[] | undefined,
  platform: NodeJS.Platform,
): string[] {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const normalized = new Set<string>();
  const rawDirs = [process.cwd(), ...(excludeDirs ?? [])];

  for (const rawDir of rawDirs) {
    if (!rawDir || !rawDir.trim()) {
      continue;
    }
    normalized.add(normalizeComparePath(pathMod.resolve(rawDir), platform));
    const real = tryRealpath(rawDir);
    if (real) {
      normalized.add(normalizeComparePath(pathMod.resolve(real), platform));
    }
  }

  return Array.from(normalized);
}

function isExcludedPath(
  targetPath: string,
  excludedDirs: readonly string[],
  platform: NodeJS.Platform,
): boolean {
  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const candidates = [normalizeComparePath(pathMod.resolve(targetPath), platform)];
  const real = tryRealpath(targetPath);
  if (real) {
    candidates.push(normalizeComparePath(pathMod.resolve(real), platform));
  }

  for (const cand of candidates) {
    for (const excl of excludedDirs) {
      if (cand === excl) {
        return true;
      }
      const prefix = excl.endsWith(pathMod.sep) ? excl : `${excl}${pathMod.sep}`;
      if (cand.startsWith(prefix)) {
        return true;
      }
    }
  }

  return false;
}

function isTrustedRegularFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function parseWin32PathExt(env: NodeJS.ProcessEnv): string[] {
  const rawPathExt = getEnvVar(env, "PATHEXT", "win32");
  const source = rawPathExt && rawPathExt.trim() !== "" ? rawPathExt : DEFAULT_WIN32_PATHEXT.join(";");
  const parsed = source
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith(".") ? ext : `.${ext}`));
  return parsed.length > 0 ? parsed : [...DEFAULT_WIN32_PATHEXT];
}

function probeWin32Directory(
  dir: string,
  candidateNames: readonly string[],
  excludedDirs: readonly string[],
): string | null {
  if (process.platform === "win32") {
    for (const candidateName of candidateNames) {
      const candidate = path.win32.join(dir, candidateName);
      if (!path.win32.isAbsolute(candidate) || isExcludedPath(candidate, excludedDirs, "win32")) {
        continue;
      }
      if (isTrustedRegularFile(candidate, "win32")) {
        return candidate;
      }
    }
    return null;
  }

  // On POSIX hosts running win32 tests, match directory entries case-insensitively and join with POSIX separators for fs checks.
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const exactSet = new Set(entries);
  const lowerMap = new Map<string, string>();
  for (const entry of entries) {
    const lower = entry.toLowerCase();
    if (!lowerMap.has(lower)) {
      lowerMap.set(lower, entry);
    }
  }

  for (const candidateName of candidateNames) {
    const matchedName = exactSet.has(candidateName)
      ? candidateName
      : lowerMap.get(candidateName.toLowerCase());
    if (!matchedName) {
      continue;
    }
    const candidate = path.join(dir, matchedName);
    if (!path.win32.isAbsolute(candidate) || isExcludedPath(candidate, excludedDirs, "win32")) {
      continue;
    }
    if (isTrustedRegularFile(candidate, "win32")) {
      return candidate;
    }
  }

  return null;
}

/**
 * Resolves a bare executable name to a trusted absolute file path outside `process.cwd()` and `excludeDirs`.
 */
export function resolveTrustedExecutable(
  name: string,
  options?: {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    excludeDirs?: readonly string[];
    fallbackPaths?: readonly string[];
    directExecutableOnly?: boolean;
  },
): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;

  if (
    !name ||
    name.trim() === "" ||
    name === "." ||
    name === ".." ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    (platform === "win32" && name.includes(":"))
  ) {
    return null;
  }

  const pathMod = platform === "win32" ? path.win32 : path.posix;
  const pathDelimiter = platform === "win32" ? ";" : ":";
  const excludedDirs = buildExcludedDirSet(options?.excludeDirs, platform);
  const envPath = getEnvVar(env, "PATH", platform);
  const rawPath = envPath !== undefined ? envPath : platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin";

  const rawPathExts = platform === "win32" ? parseWin32PathExt(env) : [];
  const directExts = new Set([".exe", ".com"]);
  const pathExts =
    platform === "win32"
      ? options?.directExecutableOnly
        ? (() => {
            const filtered = rawPathExts.filter((ext) => directExts.has(ext.toLowerCase()));
            return filtered.length ? filtered : [".EXE", ".COM"];
          })()
        : rawPathExts
      : [];
  const lowerName = name.toLowerCase();
  const hasKnownExt =
    platform === "win32" && pathExts.some((ext) => lowerName.endsWith(ext.toLowerCase()));
  const win32CandidateNames =
    platform === "win32"
      ? hasKnownExt
        ? [name, ...pathExts.map((ext) => `${name}${ext}`)]
        : pathExts.map((ext) => `${name}${ext}`)
      : [];

  for (const rawEntry of rawPath.split(pathDelimiter)) {
    let entry = rawEntry;
    if (platform === "win32" && entry.startsWith('"') && entry.endsWith('"') && entry.length >= 2) {
      entry = entry.slice(1, -1);
    }
    if (!entry || !entry.trim() || entry === "." || entry === "..") {
      continue;
    }
    if (!pathMod.isAbsolute(entry) || isExcludedPath(entry, excludedDirs, platform)) {
      continue;
    }

    if (platform === "win32") {
      const matched = probeWin32Directory(entry, win32CandidateNames, excludedDirs);
      if (matched) {
        return matched;
      }
      continue;
    }

    const candidate = path.posix.join(entry, name);
    if (
      path.posix.isAbsolute(candidate) &&
      !isExcludedPath(candidate, excludedDirs, platform) &&
      isTrustedRegularFile(candidate, platform)
    ) {
      return candidate;
    }
  }

  for (const rawFallback of options?.fallbackPaths ?? []) {
    if (!rawFallback || !rawFallback.trim() || !pathMod.isAbsolute(rawFallback)) {
      continue;
    }
    const candidate =
      process.platform !== "win32" && platform === "win32" && rawFallback.startsWith("/")
        ? path.posix.normalize(rawFallback)
        : pathMod.resolve(rawFallback);
    if (
      pathMod.isAbsolute(candidate) &&
      !isExcludedPath(candidate, excludedDirs, platform) &&
      isTrustedRegularFile(candidate, platform)
    ) {
      return candidate;
    }
  }

  return null;
}

/**
 * Resolves the platform directory opener executable without searching the current working directory.
 */
export function resolveDirectoryOpener(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  excludeDirs?: readonly string[];
}): string | null {
  const platform = options?.platform ?? process.platform;
  const env = options?.env ?? process.env;
  const excludeDirs = options?.excludeDirs;

  if (platform === "win32") {
    const excludedDirs = buildExcludedDirSet(excludeDirs, "win32");
    const rawSystemRoot = getEnvVar(env, "SystemRoot", "win32");
    const systemRoot =
      rawSystemRoot && rawSystemRoot.trim() !== "" ? rawSystemRoot.trim() : "C:\\Windows";
    if (!path.win32.isAbsolute(systemRoot) || isExcludedPath(systemRoot, excludedDirs, "win32")) {
      return null;
    }
    const opener = path.win32.join(systemRoot, "explorer.exe");
    if (!path.win32.isAbsolute(opener) || isExcludedPath(opener, excludedDirs, "win32")) {
      return null;
    }
    return opener;
  }

  if (platform === "darwin") {
    const excludedDirs = buildExcludedDirSet(excludeDirs, "darwin");
    const defaultMacOpener = "/usr/bin/open";
    if (
      !isExcludedPath(defaultMacOpener, excludedDirs, "darwin") &&
      isTrustedRegularFile(defaultMacOpener, "darwin")
    ) {
      return defaultMacOpener;
    }
    return resolveTrustedExecutable("open", { env, platform, excludeDirs });
  }

  return resolveTrustedExecutable("xdg-open", { env, platform, excludeDirs });
}

/**
 * Atomically writes UTF-8 text content to `filePath` via a sibling temp file and rename.
 */
export function writeFileAtomicSync(
  filePath: string,
  content: string,
  options?: { dirMode?: number; fileMode?: number },
): void {
  const dirMode = options?.dirMode ?? 0o700;
  const fileMode = options?.fileMode ?? 0o600;
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: dirMode });
  const tempPath = `${filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
  try {
    fs.writeFileSync(tempPath, content, { encoding: "utf8", mode: fileMode });
    fs.renameSync(tempPath, filePath);
  } finally {
    if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
  }
}
