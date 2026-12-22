import { getHeadChangedPaths } from "../git/head-diff.js";
import type { MrFileIndexEntry, MrStore } from "../store.js";

function groupByPath<T extends { path: string }>(rows: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.path);
    if (group) group.push(row);
    else groups.set(row.path, [row]);
  }
  return groups;
}

/** Restore only results from the last successful round, never a partially reviewed revision. */
export function restoreSuccessfulReview(
  store: MrStore, canonicalUrl: string, headSha: string, files: MrFileIndexEntry[],
  repoDir: string | null, env?: NodeJS.ProcessEnv,
  previousHead = store.getFileIndex(canonicalUrl)?.headSha,
  baseSha = store.getFileIndex(canonicalUrl)?.baseSha,
  previousBase = store.getFileIndex(canonicalUrl)?.baseSha,
): void {
  const baseline = store.getSuccessfulReview(canonicalUrl);
  if (!baseline) return;
  const changed = getHeadChangedPaths(repoDir, baseline.headSha, headSha, env);
  if (!changed) return;
  const baselineBase = baseline.state.baseSha;
  const baseChanges = baseSha && baselineBase
    ? baseSha === baselineBase ? new Set<string>() : getHeadChangedPaths(repoDir, baselineBase, baseSha, env)
    : null;
  const intermediateBaseChanges = previousBase && baseSha && previousBase !== baseSha
    ? getHeadChangedPaths(repoDir, previousBase, baseSha, env)
    : null;
  // A cancelled intermediate review may have written results under identical patch
  // fingerprints. Discard those rows when returning to the last completed tree.
  const intermediateChanges = previousHead && previousHead !== baseline.headSha && previousHead !== headSha
    ? getHeadChangedPaths(repoDir, previousHead, headSha, env)
    : null;
  const previous = new Map(baseline.state.files.map(file => [file.path, file]));
  const engineRows = groupByPath(baseline.state.engineReviews);
  const synthesisRows = groupByPath(baseline.state.syntheses);
  const triageRows = groupByPath(baseline.state.fileTriages);
  const engineKey = (row: { path: string; fingerprint: string; isLfs: boolean; engineId: string }) => JSON.stringify([row.path, row.fingerprint, row.isLfs, row.engineId]);
  const synthesisKey = (row: { path: string; fingerprint: string; isLfs: boolean }) => JSON.stringify([row.path, row.fingerprint, row.isLfs]);
  const triageKey = (row: { path: string; fingerprint: string }) => JSON.stringify([row.path, row.fingerprint]);
  const currentEngineKeys = new Set(store.listEngineReviews({ canonicalUrl }).map(engineKey));
  const currentSynthesisKeys = new Set(store.listSyntheses({ canonicalUrl }).map(synthesisKey));
  const currentTriageKeys = new Set(store.listFileTriages(canonicalUrl).map(triageKey));
  for (const file of files) {
    const prior = previous.get(file.path);
    const needsReview = changed.has(file.path) || changed.has(file.oldPath) ||
      baseChanges?.has(file.path) || baseChanges?.has(file.oldPath);
    const dropIntermediate = intermediateChanges?.has(file.path) || intermediateChanges?.has(file.oldPath) ||
      intermediateBaseChanges?.has(file.path) || intermediateBaseChanges?.has(file.oldPath);
    if ((previousHead !== headSha || previousBase !== baseSha) && (needsReview || dropIntermediate)) {
      store.deleteEngineReviews({ canonicalUrl, path: file.path });
      store.deleteSyntheses({ canonicalUrl, path: file.path });
      store.deleteFileTriages({ canonicalUrl, paths: [file.path] });
    }
    if (needsReview || !prior) continue;
    const fingerprint = file.fingerprint!;
    const previousFingerprint = prior.fingerprint;
    if (!previousFingerprint || (!baseChanges && fingerprint !== previousFingerprint)) continue;
    for (const row of engineRows.get(file.path) ?? []) {
      if (row.fingerprint !== previousFingerprint || row.result.error) continue;
      if (!dropIntermediate && currentEngineKeys.has(engineKey({ ...row, fingerprint }))) continue;
      store.saveEngineReview({ canonicalUrl, path: file.path, fingerprint, isLfs: row.isLfs, promptHash: row.promptHash, result: row.result });
    }
    for (const row of synthesisRows.get(file.path) ?? []) {
      if (row.fingerprint !== previousFingerprint) continue;
      if (!dropIntermediate && currentSynthesisKeys.has(synthesisKey({ ...row, fingerprint }))) continue;
      store.saveSynthesis({ canonicalUrl, path: file.path, fingerprint, isLfs: row.isLfs, result: row.result });
    }
    const triage = triageRows.get(file.path)?.find(row => row.fingerprint === previousFingerprint);
    if (triage && (dropIntermediate || !currentTriageKeys.has(triageKey({ ...triage, fingerprint })))) {
      store.saveFileTriages(canonicalUrl, [{ ...triage, fingerprint }]);
    }
  }
}
