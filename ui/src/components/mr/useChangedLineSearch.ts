import { useEffect, useRef, useState } from "preact/hooks";
import type { MrFileDiff } from "../../types";
import type { ChangeResults } from "./changeIndex";
export type { ChangeHit, ChangeTarget } from "./changeIndex";

const empty = { hits: [], total: 0, searching: false };

export function useChangedLineSearch(files: readonly MrFileDiff[], query: string) {
  const active = Boolean(query.trim());
  const worker = useRef<Worker | null>(null);
  const [result, setResult] = useState<ChangeResults & { files: readonly MrFileDiff[]; query: string }>();
  useEffect(() => {
    if (!active) return;
    const instance = new Worker(new URL("./changeSearch.worker.ts", import.meta.url), { type: "module" });
    worker.current = instance;
    instance.postMessage({ files: files.map(({ path, patch }) => ({ path, patch })) });
    return () => {
      worker.current = null;
      instance.terminate();
    };
  }, [files, active]);

  const sequence = useRef(0);
  useEffect(() => {
    const instance = worker.current;
    setResult(undefined);
    if (!instance) return;
    const id = ++sequence.current;
    instance.onmessage = ({ data }) => {
      if (data.id === id && worker.current === instance) setResult({ ...data, files, query });
    };
    instance.postMessage({ id, query });
    return () => { instance.onmessage = null; };
  }, [files, query]);

  if (!active) return empty;
  if (result?.files !== files || result.query !== query) return { ...empty, searching: true };
  return { hits: result.hits, total: result.total, searching: false };
}
