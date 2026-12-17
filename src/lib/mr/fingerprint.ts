import crypto from "node:crypto";
import type { MrFileDiff } from "./types.js";

export type FingerprintableFile = Pick<MrFileDiff, "path"> &
  Partial<Pick<MrFileDiff, "oldPath" | "status" | "patch">>;

export interface IndexedFingerprintFile extends FingerprintableFile {
  fingerprint?: string;
}

export interface FingerprintDiffResult {
  unchanged: string[];
  modified: string[];
  added: string[];
  removed: string[];
}

/**
 * Compute deterministic SHA-256 fingerprint for an MR file diff entry.
 */
export function computeFileFingerprint(
  canonicalUrl: string,
  file: FingerprintableFile,
): string {
  const payload = JSON.stringify([
    canonicalUrl,
    file.path,
    file.oldPath || "",
    file.status || "",
    file.patch || "",
  ]);
  return crypto.createHash("sha256").update(payload, "utf8").digest("hex");
}

function resolveFingerprint(
  file: IndexedFingerprintFile,
  canonicalUrl: string,
): string {
  if (typeof file.fingerprint === "string" && file.fingerprint.length > 0) {
    return file.fingerprint;
  }
  return computeFileFingerprint(canonicalUrl, file);
}

/**
 * Compare previous and next MR file lists by path + fingerprint for incremental refresh.
 */
export function diffFileFingerprints(
  prevFiles: readonly IndexedFingerprintFile[],
  nextFiles: readonly IndexedFingerprintFile[],
  canonicalUrl = "",
): FingerprintDiffResult {
  const prevByPath = new Map<string, string>();
  for (const file of prevFiles) {
    prevByPath.set(file.path, resolveFingerprint(file, canonicalUrl));
  }

  const nextByPath = new Map<string, string>();
  const unchanged: string[] = [];
  const modified: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];

  for (const file of nextFiles) {
    const nextFp = resolveFingerprint(file, canonicalUrl);
    nextByPath.set(file.path, nextFp);
    const prevFp = prevByPath.get(file.path);
    if (prevFp === undefined) {
      added.push(file.path);
    } else if (prevFp === nextFp) {
      unchanged.push(file.path);
    } else {
      modified.push(file.path);
    }
  }

  for (const file of prevFiles) {
    if (!nextByPath.has(file.path)) {
      removed.push(file.path);
    }
  }

  return { unchanged, modified, added, removed };
}
