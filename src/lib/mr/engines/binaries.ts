import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { VERSION_PROBE_TIMEOUT_MS } from "./types.js";

export function isExecutableFile(filePath: string): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

export function canonicalPath(filePath: string): string {
  try {
    return fs.realpathSync(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

export function pathExecutableCandidates(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
): string[] {
  const rawPath = (env.PATH || "").trim();
  if (!rawPath) return [];
  return rawPath
    .split(path.delimiter)
    .filter(Boolean)
    .flatMap((dir) => names.map((name) => path.resolve(dir, name)));
}

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(value: string): ParsedSemver | null {
  const match = value
    .trim()
    .match(/\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z.-]+)?\b/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    const left = a.prerelease[i];
    const right = b.prerelease[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;
    const leftNum = /^\d+$/.test(left);
    const rightNum = /^\d+$/.test(right);
    if (leftNum && rightNum) return Number(left) - Number(right);
    if (leftNum) return -1;
    if (rightNum) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}

function probeCodexVersion(executablePath: string, env: NodeJS.ProcessEnv): ParsedSemver | null {
  try {
    const res = spawnSync(executablePath, ["--version"], {
      env,
      encoding: "utf8",
      timeout: VERSION_PROBE_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (res.error || res.status !== 0) return null;
    return parseSemver((res.stdout || "").trim() || (res.stderr || "").trim());
  } catch {
    return null;
  }
}

export function resolveCodexBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = (env.BATON_CODEX_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names = process.platform === "win32" ? ["codex.exe", "codex.cmd", "codex"] : ["codex"];
  const home = (env.HOME || env.USERPROFILE || "").trim();
  const bundleCandidates = [
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
    "/Applications/ChatGPT.app/Contents/Resources/codex",
    "/Applications/Codex.app/Contents/Resources/codex",
    ...(home
      ? [
          path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex-cli", "CodexCLI.app", "Contents", "MacOS", "codex"),
          path.join(home, "Applications", "ChatGPT.app", "Contents", "Resources", "codex"),
          path.join(home, "Applications", "Codex.app", "Contents", "Resources", "codex"),
        ]
      : []),
  ];

  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const raw of [...pathExecutableCandidates(env, names), ...bundleCandidates]) {
    const candidate = path.resolve(raw);
    if (!isExecutableFile(candidate)) continue;
    const key = canonicalPath(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push(candidate);
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];

  let best = candidates[0];
  let bestVersion = probeCodexVersion(best, env);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    const version = probeCodexVersion(candidate, env);
    if (version && (!bestVersion || compareSemver(version, bestVersion) > 0)) {
      best = candidate;
      bestVersion = version;
    }
  }
  return best;
}

export function resolveAgyBinary(env: NodeJS.ProcessEnv = process.env): string | null {
  const override = (env.BATON_AGY_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  const home = (env.HOME || env.USERPROFILE || "").trim();
  if (!home) return null;
  const fallbackDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "antigravity", "bin"),
  ];
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

function expandHomePrefix(rawPath: string, env: NodeJS.ProcessEnv): string {
  const home = (env.HOME || env.USERPROFILE || os.homedir() || "").trim();
  if (!home) return rawPath;
  if (rawPath === "~") return home;
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return path.join(home, rawPath.slice(2));
  }
  return rawPath;
}

function findInStandardFallbackDirs(
  env: NodeJS.ProcessEnv,
  names: readonly string[],
): string | null {
  const home = (env.HOME || env.USERPROFILE || "").trim();
  const fallbackDirs = [
    ...(home ? [path.join(home, ".local", "bin")] : []),
    ...(process.platform !== "win32" ? ["/opt/homebrew/bin", "/usr/local/bin"] : []),
  ];
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveLocalCliCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  const expanded = expandHomePrefix(trimmed, env);
  if (
    path.isAbsolute(expanded) ||
    expanded.includes("/") ||
    expanded.includes("\\")
  ) {
    const resolved = path.resolve(expanded);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names =
    process.platform === "win32" && !path.extname(expanded)
      ? [expanded, `${expanded}.exe`, `${expanded}.cmd`, `${expanded}.bat`]
      : [expanded];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  return findInStandardFallbackDirs(env, names);
}

export function resolveGeminiApiBinary(
  env: NodeJS.ProcessEnv = process.env,
  explicitCommand?: string,
): string | null {
  const customCmd = explicitCommand?.trim();
  if (
    customCmd &&
    customCmd !== "gemini-api" &&
    customCmd !== "gemini-api.exe" &&
    customCmd !== "gemini-api.cmd"
  ) {
    return resolveLocalCliCommand(customCmd, env);
  }

  const override = (env.BATON_GEMINI_API_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(expandHomePrefix(override, env));
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names =
    process.platform === "win32"
      ? ["gemini-api.exe", "gemini-api.cmd", "gemini-api"]
      : ["gemini-api"];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  return findInStandardFallbackDirs(env, names);
}

export function resolveCurlBinary(env: NodeJS.ProcessEnv): string | null {
  const names = process.platform === "win32" ? ["curl.exe", "curl"] : ["curl"];
  for (const candidate of pathExecutableCandidates(env, names)) {
    if (isExecutableFile(candidate)) return candidate;
  }
  if (process.platform !== "win32") {
    for (const fallback of ["/usr/bin/curl", "/bin/curl"]) {
      if (isExecutableFile(fallback)) return fallback;
    }
  }
  return null;
}
