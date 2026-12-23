import { posix } from "node:path";
import { parsePatchHunks, parsePatchLines, type ParsedPatchLine } from "../context.js";
import type { ReviewableMrFile } from "./types.js";

const generic = new Set([
  "function", "return", "const", "class", "import", "export", "public", "private",
  "protected", "internal", "override", "static", "final", "super", "this", "null",
  "undefined", "boolean", "true", "false", "string", "number", "object", "value", "data",
  "result", "error", "state", "context", "handler", "callback", "test", "expect", "assert",
  "async", "await", "throw", "catch", "finally", "interface", "struct", "type", "void",
  "suspend", "println", "console", "logger", "when", "else", "with", "from", "status",
  "get", "set", "start", "stop", "close", "open", "update", "clear", "build", "create",
  "should", "could", "would", "must", "change", "file", "path", "without", "before", "after",
]);

function identifiers(text: string) {
  return new Set((text.slice(0, 24_000).match(/[A-Za-z_$][\w$]{3,79}/g) ?? [])
    .filter(word => !generic.has(word.toLowerCase())));
}

function stem(path: string) {
  return posix.basename(path, posix.extname(path)).replace(/^test_|[._-]?(?:tests?|spec)$/gi, "");
}

interface Entry {
  path: string;
  lines: ParsedPatchLine[];
  stem: string;
  words: Set<string>;
  headers: Map<number, string>;
}

function formatLine(line: ParsedPatchLine) {
  const location = line.kind === "del" ? `-${line.oldLine}` : line.kind === "add"
    ? `+${line.newLine}` : `-${line.oldLine} +${line.newLine}`;
  return `${location} | ${line.content}`;
}

/** Lexical retrieval over changed-file patches only. Matches are leads for checking, not proof. */
export function createRiskSnippets(files: readonly ReviewableMrFile[]) {
  const entries = new Map<string, Entry>();
  const byWord = new Map<string, Set<Entry>>();
  for (const { file } of files) {
    const lines = parsePatchLines(file.patch).filter(line => line.kind !== "no_newline");
    const headers = new Map(parsePatchHunks(file.patch).map(hunk => [hunk.index, hunk.header]));
    const words = new Set(lines.flatMap(line => [...identifiers(line.content)]));
    for (const header of headers.values()) {
      for (const word of identifiers(header)) words.add(word);
    }
    const name = stem(file.path);
    for (const word of identifiers(name)) words.add(word);
    const entry = { path: file.path, lines, stem: name, words, headers };
    entries.set(entry.path, entry);
    for (const word of words) {
      const bucket = byWord.get(word) ?? new Set<Entry>();
      bucket.add(entry);
      byWord.set(word, bucket);
    }
  }

  return (path: string, text: string, maxChars: number): string[] => {
    if (maxChars <= 0 || !entries.has(path)) return [];
    const target = entries.get(path)!;
    const explicit = identifiers(text);
    const fallback = new Set([...identifiers(target.stem), ...target.words]);
    const score = new Map<Entry, Map<string, number>>();
    function match(word: string, weight: number) {
      const bucket = byWord.get(word);
      // Ignore common identifiers. A common term is rarely evidence of a relationship.
      if (!bucket || bucket.size > 8) return;
      for (const entry of bucket) {
        if (entry === target) continue;
        const terms = score.get(entry) ?? new Map<string, number>();
        terms.set(word, Math.max(terms.get(word) ?? 0, weight));
        score.set(entry, terms);
      }
    }
    for (const word of explicit) match(word, 8);
    for (const word of fallback) match(word, 2);

    const candidates: Array<{ entry: Entry; index: number; score: number }> = [];
    for (const entry of entries.values()) {
      if (entry === target) continue;
      const terms = score.get(entry) ?? new Map<string, number>();
      const pathMatch = text.includes(entry.path);
      const stemMatch = entry.stem.length >= 4 && entry.stem.toLowerCase() === target.stem.toLowerCase();
      if (!terms.size && !pathMatch && !stemMatch) continue;
      for (let i = 0; i < entry.lines.length; i++) {
        const line = entry.lines[i];
        if (/^\s*(?:\/\/|\/\*|\*|# )/.test(line.content)) continue;
        const lineWords = identifiers(line.content);
        const weight = [...lineWords].reduce((sum, word) => sum + (terms.get(word) ?? 0), 0);
        const hunkFirstLine = entry.lines[i - 1]?.hunkIndex !== line.hunkIndex;
        const headerWeight = hunkFirstLine ? [...identifiers(entry.headers.get(line.hunkIndex) ?? "")]
          .reduce((sum, word) => sum + (terms.get(word) ?? 0), 0) : 0;
        if (!weight && !headerWeight && !(pathMatch || stemMatch)) continue;
        const declaration = /\b(?:function|fun|func|fn|def|class|interface|struct|val|const)\b/.test(line.content);
        candidates.push({ entry, index: i, score: weight + headerWeight + (pathMatch ? 12 : 0) + (stemMatch ? 4 : 0)
          + (line.kind !== "context" ? 1 : 0) + (weight && declaration ? 2 : 0) });
      }
    }
    candidates.sort((a, b) => b.score - a.score || a.entry.path.localeCompare(b.entry.path) || a.index - b.index);

    // Keep the strongest match from every file ahead of additional matches, so an
    // implementation with many references does not crowd out its test or caller.
    const seen = new Set<string>();
    const primary = candidates.filter(({ entry }) => {
      if (seen.has(entry.path)) return false;
      seen.add(entry.path);
      return true;
    });
    const first = new Set(primary);
    const ordered = [...primary, ...candidates.filter(candidate => !first.has(candidate))];
    const output: string[] = [];
    const covered = new Map<string, Set<number>>();
    let remaining = Math.floor(maxChars);
    for (const { entry, index } of ordered) {
      if (output.length >= 5 || remaining < 60) break;
      const used = covered.get(entry.path) ?? new Set<number>();
      if (used.has(index)) continue;
      const center = entry.lines[index];
      const header = `${entry.path} [H${center.hunkIndex}] ${entry.headers.get(center.hunkIndex) ?? ""}\n`;
      const limit = Math.min(remaining - 1, 650);
      const body = formatLine(center);
      if (header.length + body.length > limit) continue;
      const window = [index];
      let length = header.length + body.length;
      for (let distance = 1; distance <= 3; distance++) {
        for (const neighbor of [index - distance, index + distance]) {
          const line = entry.lines[neighbor];
          if (!line || line.hunkIndex !== center.hunkIndex || used.has(neighbor)) continue;
          const size = formatLine(line).length + 1;
          if (length + size > limit) continue;
          window.push(neighbor);
          length += size;
        }
      }
      const snippet = header + window.sort((a, b) => a - b).map(i => formatLine(entry.lines[i])).join("\n");
      for (const i of window) used.add(i);
      covered.set(entry.path, used);
      output.push(snippet);
      remaining -= snippet.length + 1;
    }
    return output;
  };
}
