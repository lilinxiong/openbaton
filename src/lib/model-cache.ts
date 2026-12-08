import fs from "node:fs";
import path from "node:path";
import type { CliId, CliModel } from "../adapters/contract.js";
import type { UnknownRecord } from "../types.js";
import { writeFileAtomicSync } from "./fs-utils.js";
import { batonHomeDir } from "./paths.js";

export interface CachedCliModelCatalog {
  version: string | null;
  models: CliModel[];
  fetchedAt: string;
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function uiModelCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(batonHomeDir(env), "ui-model-cache.json");
}

export function loadUiModelCache(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, CachedCliModelCatalog> {
  const file = uiModelCachePath(env);
  if (!fs.existsSync(file)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!isRecord(raw)) return {};
    const out: Record<string, CachedCliModelCatalog> = {};
    for (const [cliId, entry] of Object.entries(raw)) {
      if (cliId === "__proto__" || cliId === "constructor" || cliId === "prototype") continue;
      if (!isRecord(entry) || !Array.isArray(entry.models) || typeof entry.fetchedAt !== "string") {
        continue;
      }
      const models = entry.models.filter(
        (m): m is CliModel => isRecord(m) && typeof m.id === "string" && m.id.length > 0,
      );
      out[cliId] = {
        version: typeof entry.version === "string" ? entry.version : null,
        models,
        fetchedAt: entry.fetchedAt,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export function saveUiModelCacheEntry(
  env: NodeJS.ProcessEnv,
  cli: CliId,
  entry: CachedCliModelCatalog,
): void {
  const file = uiModelCachePath(env);
  const current = loadUiModelCache(env);
  const next: Record<string, CachedCliModelCatalog> = {
    ...current,
    [cli]: entry,
  };
  writeFileAtomicSync(file, `${JSON.stringify(next, null, 2)}\n`);
}

export function trySaveUiModelCacheEntry(
  env: NodeJS.ProcessEnv,
  cli: CliId,
  entry: CachedCliModelCatalog,
): void {
  try {
    saveUiModelCacheEntry(env, cli, entry);
  } catch {
    // Non-fatal: cache write failure should not fail live model discovery
  }
}
