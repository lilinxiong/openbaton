import { useEffect, useMemo, useState } from "preact/hooks";
import { fetchMrFileContext } from "../../../api";
import { buildFileContext, type ContextExpansion, type FileContext } from "./file-context";
import type { ParsedDiffHunk } from "./types";

const NO_EXPANSIONS: ContextExpansion = {};

export interface FileContextRequest {
  token: string;
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
}

export function useFileContext(
  request: FileContextRequest | null | undefined,
  path: string | undefined,
  hunks: readonly ParsedDiffHunk[],
  beforeLoad: () => void,
) {
  const token = request?.token;
  const canonicalUrl = request?.canonicalUrl;
  const baseSha = request?.baseSha;
  const headSha = request?.headSha;
  const key = token && canonicalUrl && baseSha && headSha && path
    ? JSON.stringify([token, canonicalUrl, baseSha, headSha, path])
    : null;
  const [loaded, setLoaded] = useState<{ key: string; blobs: FileContext } | null>(null);
  const [expansionState, setExpansionState] = useState<{ key: string; values: ContextExpansion } | null>(null);

  useEffect(() => {
    if (!key || !token || !canonicalUrl || !baseSha || !headSha || !path) return;
    const controller = new AbortController();
    setLoaded(null);
    setExpansionState(null);
    void fetchMrFileContext(token, { canonicalUrl, baseSha, headSha, path }, controller.signal)
      .then((blobs) => {
        if (!controller.signal.aborted && Array.isArray(blobs.oldLines) && Array.isArray(blobs.newLines)) {
          beforeLoad();
          setLoaded({ key, blobs });
        }
      })
      .catch(() => {
        // The original MR patch remains usable when local file context is unavailable.
      });
    return () => controller.abort();
  }, [key, token, canonicalUrl, baseSha, headSha, path, beforeLoad]);

  const blobs = loaded?.key === key ? loaded.blobs : null;
  const records = useMemo(() => blobs ? buildFileContext(hunks, blobs) : null, [hunks, blobs]);
  const expansions = expansionState?.key === key ? expansionState.values : NO_EXPANSIONS;

  const expand = (hunkIndex: number, side: "before" | "after", count: number) => {
    if (!key) return;
    setExpansionState((previous) => {
      const values = previous?.key === key ? previous.values : {};
      const current = values[hunkIndex] ?? { before: 0, after: 0 };
      return { key, values: { ...values, [hunkIndex]: { ...current, [side]: current[side] + count } } };
    });
  };

  return { blobs, records, expansions, expand };
}
