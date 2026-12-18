import type { ResolvedHostAuth } from "../auth.js";
import type { MrFileDiff, MrSnapshot } from "../types.js";

export const MR_SNAPSHOT_CACHE_MAX = 4;
export const MR_SNAPSHOT_CACHE_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const MR_LFS_CACHE_MAX = 8;

export interface SnapshotCacheEntry {
  snapshot: MrSnapshot;
  repoDir: string | null;
  auth: ResolvedHostAuth;
  origin: string;
  loginUrl: string;
  cachedAt: number;
}

const snapshotCache = new Map<string, SnapshotCacheEntry>();
const expandedLfsCache = new Map<string, MrFileDiff>();

/** Clear all cached MR snapshots and expanded LFS diffs. */
export function clearMrSnapshotCache(): void {
  snapshotCache.clear();
  expandedLfsCache.clear();
}

/** Evict a single cached MR snapshot by canonical URL (e.g. after local git sync). */
export function invalidateMrSnapshotCache(canonicalUrl: string): boolean {
  return snapshotCache.delete(canonicalUrl);
}

/** Evict cached snapshots and expanded LFS entries for a specific host after auth changes. */
export function invalidateMrCacheForHost(host: string): void {
  const normalizedHost = host.trim().toLowerCase();
  if (!normalizedHost) return;
  for (const [key, entry] of snapshotCache.entries()) {
    if (entry.snapshot.host.toLowerCase() === normalizedHost) {
      snapshotCache.delete(key);
    }
  }
  for (const key of expandedLfsCache.keys()) {
    const canonicalUrl = key.split("\0", 1)[0];
    try {
      if (new URL(canonicalUrl).host.toLowerCase() === normalizedHost) {
        expandedLfsCache.delete(key);
      }
    } catch {
      // ignore malformed cache key
    }
  }
}

/** Read a cached MR snapshot if present and within TTL, promoting it to MRU position. */
export function getCachedMrSnapshot(
  canonicalUrl: string,
  nowMs = Date.now(),
  ttlMs = MR_SNAPSHOT_CACHE_TTL_MS,
): SnapshotCacheEntry | null {
  const entry = snapshotCache.get(canonicalUrl);
  if (!entry) return null;
  if (nowMs - entry.cachedAt >= ttlMs) {
    snapshotCache.delete(canonicalUrl);
    return null;
  }
  // Promote to MRU position
  snapshotCache.delete(canonicalUrl);
  snapshotCache.set(canonicalUrl, entry);
  return entry;
}

/** Peek at a cached MR snapshot without TTL eviction or LRU promotion. */
export function peekCachedMrSnapshot(canonicalUrl: string): SnapshotCacheEntry | undefined {
  return snapshotCache.get(canonicalUrl);
}

/** Store a snapshot entry in the bounded LRU snapshot cache. */
export function setCachedMrSnapshot(
  canonicalUrl: string,
  entry: SnapshotCacheEntry,
): void {
  if (snapshotCache.has(canonicalUrl)) {
    snapshotCache.delete(canonicalUrl);
  }
  snapshotCache.set(canonicalUrl, entry);
  while (snapshotCache.size > MR_SNAPSHOT_CACHE_MAX) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey === undefined) break;
    snapshotCache.delete(oldestKey);
  }
}

/** Read an expanded LFS diff from the bounded LRU cache and promote it to MRU position. */
export function getCachedExpandedLfs(key: string): MrFileDiff | undefined {
  const cachedLfs = expandedLfsCache.get(key);
  if (!cachedLfs) return undefined;
  expandedLfsCache.delete(key);
  expandedLfsCache.set(key, cachedLfs);
  return cachedLfs;
}

/** Store an expanded LFS diff in the bounded LRU cache. */
export function setCachedExpandedLfs(key: string, file: MrFileDiff): void {
  if (expandedLfsCache.has(key)) {
    expandedLfsCache.delete(key);
  }
  expandedLfsCache.set(key, file);
  while (expandedLfsCache.size > MR_LFS_CACHE_MAX) {
    const oldestKey = expandedLfsCache.keys().next().value;
    if (oldestKey === undefined) break;
    expandedLfsCache.delete(oldestKey);
  }
}
