import fuzzysort from "fuzzysort";
import type { MrFileDiff } from "../../types";

export function prepareFileSearch(files: readonly MrFileDiff[]) {
  return files.map(file => ({
    file,
    path: fuzzysort.prepare(file.path),
    name: fuzzysort.prepare(file.path.split("/").pop() || file.path),
    oldPath: file.oldPath && file.oldPath !== file.path ? fuzzysort.prepare(file.oldPath) : null,
  }));
}

export function searchFiles(index: ReturnType<typeof prepareFileSearch>, query: string) {
  if (!query.trim()) return [];
  const terms = query.trim().toLowerCase().split(/\s+/);
  const candidates = terms.length > 1
    ? index.filter(entry => [entry.file.path, entry.file.oldPath].some(path =>
        path && terms.every(term => path.toLowerCase().includes(term))))
    : index;
  return fuzzysort.go(query.trim(), candidates, {
    keys: ["path", "name", "oldPath"],
    threshold: 0,
    limit: 0,
  });
}

export function getFileSearchMetadata(file: MrFileDiff) {
  return {
    status: file.status,
    tooltip: file.oldPath && file.oldPath !== file.path ? `${file.oldPath} → ${file.path}` : file.path,
    plus: file.plus > 0 ? file.plus : undefined,
    minus: file.minus > 0 ? file.minus : undefined,
  };
}
