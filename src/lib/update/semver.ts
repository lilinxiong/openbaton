import type { ParsedSemver } from "./types.js";

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * Parse a SemVer 2.0.0 version string (with optional leading `v`).
 */
export function parseSemver(raw: string): ParsedSemver {
  const trimmed = raw.trim();
  const match = SEMVER_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  const prerelease = match[4] ? match[4].split(".") : [];
  if (prerelease.some((part) => part.length === 0)) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  return { major, minor, patch, prerelease };
}

export function isSemverVersion(raw: string): boolean {
  return SEMVER_RE.test(raw.trim());
}

export function normalizeVersionString(raw: string): string {
  const trimmed = raw.trim();
  if (SEMVER_RE.test(trimmed)) {
    return trimmed.replace(/^v/i, "");
  }
  return trimmed;
}

/**
 * Compare two SemVer 2.0.0 versions. Returns -1 when a < b, 0 when a == b, 1 when a > b.
 */
export function compareVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);

  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const left = aPre[i];
    const right = bPre[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (left === right) continue;

    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null) {
      return leftNum < rightNum ? -1 : 1;
    }
    if (leftNum !== null) return -1;
    if (rightNum !== null) return 1;
    return left < right ? -1 : 1;
  }
  return 0;
}
