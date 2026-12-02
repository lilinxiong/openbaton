#!/usr/bin/env node

/**
 * Antigravity's model catalog adapter.
 *
 * This file intentionally has no dependency on Baton internals. It executes
 * `agy models` and emits one normalized AdapterCatalog JSON object on stdout
 * while keeping diagnostics on stderr. Antigravity encodes reasoning effort
 * inside its picker model IDs (for example `gemini-4-neon-high`), so this
 * adapter preserves exact IDs and leaves `reasoning_efforts` empty.
 */

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const ADAPTER_ID = "agy";
export const CATALOG_TIMEOUT_MS = 30000;
const VERSION_TIMEOUT_MS = 5000;
const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const MODEL_ID_PATTERN = /^[a-z0-9][a-z0-9._:/-]*$/i;

function text(value, fallback = "") {
  return typeof value === "string" ? value.trim() : fallback;
}

function cleanTerminalLine(line) {
  const withoutAnsi = String(line || "").replace(ANSI_ESCAPE, "");
  const segments = withoutAnsi.split("\r");
  return segments[segments.length - 1].trim();
}

/** Parse exact visible model rows from `agy models` stdout. */
export function parseAgyModelsOutput(stdout) {
  const byId = new Map();
  for (const rawLine of String(stdout || "").split("\n")) {
    const line = cleanTerminalLine(rawLine);
    if (!line) continue;
    if (/^fetching available models/i.test(line)) continue;

    let id = "";
    let displayName = "";
    const tabIndex = line.indexOf("\t");
    if (tabIndex !== -1) {
      id = line.slice(0, tabIndex).trim();
      displayName = line.slice(tabIndex + 1).trim();
    } else {
      const multiSpace = line.match(/^(\S+)\s{2,}(.+)$/);
      if (multiSpace) {
        id = multiSpace[1].trim();
        displayName = multiSpace[2].trim();
      } else if (!/\s/.test(line)) {
        id = line;
        displayName = line;
      }
    }

    if (!id || !MODEL_ID_PATTERN.test(id)) continue;
    // Last occurrence wins for deterministic duplicate handling.
    byId.set(id, {
      id,
      model: id,
      display_name: displayName || id,
      description: "",
      hidden: false,
      reasoning_efforts: [],
      default_reasoning_effort: null,
      input_modalities: [],
      additional_speed_tiers: [],
      service_tiers: [],
      default_service_tier: null,
      is_default: false,
    });
  }
  return [...byId.values()];
}

function executable(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    return (stat.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function pathCandidates(env) {
  const raw = text(env.PATH);
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  if (!raw) return [];
  return raw.split(path.delimiter).filter(Boolean).flatMap((dir) => names.map((name) => path.resolve(dir, name)));
}

/**
 * Resolve `agy` in a stable order: explicit BATON_AGY_PATH override (fail closed
 * if invalid), PATH entries in order, then standard user installation locations.
 */
export function resolveAgyCommand(env = process.env) {
  const override = text(env.BATON_AGY_PATH);
  if (override) {
    const resolved = path.resolve(override);
    return executable(resolved) ? resolved : null;
  }
  for (const candidate of pathCandidates(env)) if (executable(candidate)) return candidate;
  const home = text(env.HOME || env.USERPROFILE);
  if (!home) return null;
  const names = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  const fallbackDirs = [
    path.join(home, ".local", "bin"),
    path.join(home, ".gemini", "antigravity", "bin"),
  ];
  for (const dir of fallbackDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (executable(candidate)) return candidate;
    }
  }
  return null;
}

function runCommand(executablePath, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(executablePath, args, {
        cwd,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(new Error(`AGY_CATALOG_SPAWN_FAILED: ${error instanceof Error ? error.message : String(error)}`));
      return;
    }
    const stdout = [];
    const stderr = [];
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!child.killed) child.kill("SIGTERM");
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error(`AGY_CATALOG_TIMEOUT: agy ${args.join(" ")} timed out`)), timeoutMs);
    child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
    child.once("error", (error) => finish(new Error(`AGY_CATALOG_FAILED: ${error.message}`)));
    child.once("close", (code) => {
      if (code !== 0) {
        const detail = cleanTerminalLine(stderr.join(""));
        finish(new Error(`AGY_CATALOG_FAILED: agy ${args.join(" ")} exited (${code ?? "unknown"})${detail ? `: ${detail}` : ""}`));
        return;
      }
      finish(null, { stdout: stdout.join(""), stderr: stderr.join("") });
    });
  });
}

async function probeVersion(executablePath, { cwd, env }) {
  try {
    const { stdout } = await runCommand(executablePath, ["--version"], {
      cwd,
      env,
      timeoutMs: VERSION_TIMEOUT_MS,
    });
    const cleaned = cleanTerminalLine(stdout.split("\n")[0] || "");
    return cleaned || null;
  } catch {
    return null;
  }
}

export async function discoverAgyCatalog({ cwd = process.cwd(), env = process.env, command, timeoutMs = CATALOG_TIMEOUT_MS } = {}) {
  const executablePath = command ? path.resolve(command) : resolveAgyCommand(env);
  if (!executablePath || !executablePath.trim()) {
    throw new Error("AGY_CLI_NOT_AVAILABLE: install Antigravity CLI (agy) or set BATON_AGY_PATH");
  }
  const [{ stdout }, version] = await Promise.all([
    runCommand(executablePath, ["models"], { cwd, env, timeoutMs }),
    probeVersion(executablePath, { cwd, env }),
  ]);
  const models = parseAgyModelsOutput(stdout);
  if (!models.length) {
    throw new Error("AGY_CATALOG_INVALID: agy models returned no visible models");
  }
  return { adapter_id: ADAPTER_ID, version, models };
}

const invokedPath = process.argv[1] ? (() => {
  try { return fs.realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); }
})() : "";
const modulePath = (() => {
  try { return fs.realpathSync(new URL(import.meta.url)); } catch { return fileURLToPath(import.meta.url); }
})();

if (invokedPath && invokedPath === modulePath) {
  discoverAgyCatalog().then((catalog) => {
    process.stdout.write(`${JSON.stringify(catalog)}\n`);
  }).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
