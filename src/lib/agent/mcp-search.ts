import { validSnapshotPath } from "./snapshot.js";

// These are hints for the model only. Never narrow Git's search implicitly.
export function searchRoots(paths: readonly string[]) {
  const roots = new Set<string>();
  for (const path of paths) {
    if (!validSnapshotPath(path)) continue;
    const segments = path.split("/");
    segments.pop();
    const src = segments.lastIndexOf("src");
    const root = segments.slice(0, src > 0 ? src : segments.length).join("/");
    if (root && root.length <= 256) roots.add(root);
    if (roots.size === 6) break;
  }
  return [...roots];
}

interface Job {
  query: string;
  signal: AbortSignal;
  resolve: (text: string | undefined) => void;
}
const groups = new Map<string, Job[]>();

// Git accepts multiple literal -e patterns in a single tree walk. Batch only
// unscoped queries, where the extra latency is small relative to scanning a
// large tree. Each caller still owns its cancellation, cache key and result.
export function batchedGrep(key: string, query: string, signal: AbortSignal, wholeWord: boolean,
  scan: (queries: string[], signal: AbortSignal) => Promise<string>) {
  return new Promise<string | undefined>(resolve => {
    const group = groups.get(key) ?? [];
    group.push({ query, signal, resolve });
    if (group.length === 1) {
      groups.set(key, group);
      setTimeout(async () => {
        if (groups.get(key) === group) groups.delete(key);
        const jobs = group.filter(job => !job.signal.aborted);
        const controller = new AbortController();
        const stop = () => {
          if (jobs.every(job => job.signal.aborted)) controller.abort();
        };
        try {
          if (jobs.length < 2) return;
          for (const job of jobs) job.signal.addEventListener("abort", stop, { once: true });
          const raw = await scan(jobs.map(job => job.query), controller.signal);
          const rows = parseRows(raw);
          for (const job of jobs) {
            // Whole-word queries have already passed the identifier schema.
            const word = wholeWord ? new RegExp("\\b" + job.query + "\\b") : undefined;
            const text = rows.filter(row => word ? word.test(row.text) : row.text.includes(job.query))
              .map(row => row.formatted).join("");
            job.resolve(text);
          }
        } catch {
          // A combined result can exceed the Git output buffer even when
          // individual outputs fit. Fall through to the original query.
        } finally {
          for (const job of group) {
            job.signal.removeEventListener("abort", stop);
            job.resolve(undefined);
          }
        }
      }, 250);
    }
    if (group.length >= 16) groups.delete(key);
  });
}

// git grep -n -z separates path and line with NUL. The path can contain
// colons or newlines, and must never be mistaken for matching source text.
export function formatGrepOutput(raw: string, truncated: boolean) {
  return parseRows(raw, truncated).map(row => row.formatted).join("");
}

function parseRows(raw: string, truncated = false) {
  const rows: { text: string; formatted: string }[] = [];
  let start = 0;
  while (start < raw.length) {
    const pathEnd = raw.indexOf("\0", start);
    const lineEnd = raw.indexOf("\0", pathEnd + 1);
    const end = raw.indexOf("\n", lineEnd + 1);
    if (pathEnd < start || lineEnd < 0 || end < 0) {
      if (truncated) break;
      throw new Error("Incomplete grep output");
    }
    // Disambiguate path:line:text even when a path contains ":123:".
    // Backslash escapes are intentionally rejected by validSnapshotPath.
    const full = raw.slice(start, pathEnd);
    const prefix = full.indexOf(":") + 1;
    const path = full.slice(0, prefix) + full.slice(prefix).replace(/[:\r\n\uFFFD]/g,
      char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0"));
    const text = raw.slice(lineEnd + 1, end);
    rows.push({ text, formatted: path + ":" + raw.slice(pathEnd + 1, lineEnd) + ":" + text + "\n" });
    start = end + 1;
  }
  return rows;
}
