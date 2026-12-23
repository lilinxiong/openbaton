import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { loadConfig } from "../config.js";
import { batonHomeDir, configPath } from "../paths.js";
import { trySqliteLock, releaseSqliteLock } from "../mr/store/sqlite-driver.js";

const DEFAULT_LIMIT = 3;
const RETRY_MS = 100;
// Also guard attempts within the process, avoiding a database open for every
// queued request while another local request owns the slot.
const localSlots = new Set<string>();

interface ProviderSlotOptions {
  providerId: string;
  limit?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}

// Keep only limits, never credentials or the complete provider configuration.
// Atomic saves change the inode even when file size and timestamp are unchanged.
const savedLimits = new Map<string, { version: string; limits: Map<string, number> }>();

export function providerConcurrencyLimit({ env, providerId, limit = DEFAULT_LIMIT }: ProviderSlotOptions): number {
  const file = configPath("", { env });
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  if (stat) {
    let cached = savedLimits.get(file);
    const version = [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
    if (cached?.version !== version) {
      const providers = loadConfig("", { env }).providers ?? {};
      const limits = new Map(Object.entries(providers).map(([id, provider]) =>
        [id, provider.max_concurrency ?? DEFAULT_LIMIT] as const));
      cached = { version, limits };
      savedLimits.set(file, cached);
    }
    limit = cached.limits.get(providerId) ?? limit;
  }
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("Provider max_concurrency must be a positive safe integer");
  }
  return limit;
}

// Hold the candidate throughout the count. Concurrent candidates are therefore
// counted too. Once a high slot drains, even a gap below it can be filled.
async function fitsAfterDecrease(directory: string, candidate: string, limit: number): Promise<boolean> {
  const slots = fs.readdirSync(directory).filter(name => /^\d+\.sqlite$/.test(name));
  if (slots.length <= limit) return true;
  let occupied = 1;
  for (const name of slots) {
    const file = path.join(directory, name);
    if (file === candidate) continue;
    if (!localSlots.has(file)) {
      const probe = await trySqliteLock(file);
      if (probe) {
        releaseSqliteLock(probe);
        continue;
      }
    }
    if (++occupied > limit) return false;
  }
  return true;
}

export async function withProviderSlot<T>(
  options: ProviderSlotOptions,
  run: () => Promise<T>,
): Promise<T> {
  const { providerId, signal, env } = options;
  const providerKey = createHash("sha256").update(providerId).digest("hex");
  const directory = path.join(batonHomeDir(env), "provider-concurrency", providerKey);

  while (true) {
    const limit = providerConcurrencyLimit(options);
    for (let slot = 0; slot < limit; slot++) {
      signal?.throwIfAborted();
      const file = path.join(directory, `${slot}.sqlite`);
      if (localSlots.has(file)) continue;
      localSlots.add(file);
      let remoteBusy = false;
      try {
        const db = await trySqliteLock(file);
        if (!db) {
          remoteBusy = true;
          continue;
        }
        try {
          if (!(await fitsAfterDecrease(directory, file, limit)) || providerConcurrencyLimit(options) < limit) break;
          signal?.throwIfAborted();
          return await run();
        } finally {
          releaseSqliteLock(db);
        }
      } finally {
        if (remoteBusy) {
          // One probe per slot per retry interval, even with many local waiters.
          setTimeout(() => localSlots.delete(file), RETRY_MS).unref();
        } else {
          localSlots.delete(file);
        }
      }
    }
    await delay(RETRY_MS, undefined, { signal });
  }
}
