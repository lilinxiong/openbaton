import { posix } from "node:path";
import picomatch from "picomatch";
import { parsePatchHunks, parsePatchLines } from "../context.js";
import { createRiskSnippets } from "./risk-snippets.js";
import type { RiskAssessment, RiskEvidence } from "./risk-contract.js";
import type { ReviewableMrFile } from "./types.js";

const testPath = picomatch([
  "**/{test,tests,__tests__,spec,androidTest,commonTest}/**",
  "**/*.{test,spec}.*", "**/*_test.*", "**/test_*.*", "**/*Test{s,}.*",
], { dot: true });

// Incomplete, multi-language hunks are not parseable compilation units. These
// lexical hints select candidate neighbors only, never prove a call or a bug.
const named = /\b(?:function\s*\*?|fun|func|fn|def|class|interface|struct|enum|type|protocol|trait|object|const|let|val|var)\s+(?:\([^)]*\)\s*)?([\w$]+)/;
const method = /(?:^|\s)([\w$]+)\s*\([^()]*\)\s*(?::[^{}]+)?\s*\{/;
const control = new Set(["if", "for", "while", "catch", "switch", "return", "when", "function", "require", "import"]);
const moduleKey = (path: string) => path.replace(/\.[cm]?[jt]sx?$/, "").replace(/\/index$/, "");
const maxLinks = 8;
const maxChars = 12_000;

type Index = Map<string, Set<string>>;
function add(index: Index, key: string, path: string) {
  if (!key) return;
  const paths = index.get(key) ?? new Set();
  paths.add(path);
  index.set(key, paths);
}

function inspect({ file }: ReviewableMrFile) {
  const path = file.path;
  const test = testPath(path);
  const name = posix.basename(path, posix.extname(path));
  const stem = test ? name.replace(/^test_|[._-]?(?:tests?|spec)$/gi, "") : name;
  const symbols = new Map<string, string>();
  const calls = new Map<string, string>();
  const imports = new Set<string>();

  function scan(text: string, location: string, header = false) {
    const line = text.slice(0, 1024).trim();
    if (!line || /^(?:\/\/|\/\*|\*|# )/.test(line)) return;
    const declaration = (named.exec(line) ?? method.exec(line))?.[1];
    if (declaration && !control.has(declaration) && symbols.size < 48 && declaration.length <= 80) {
      symbols.set(declaration, location);
    }
    if (header) return;
    const source = /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*)["'](\.[^"']+)["']/.exec(line)?.[1];
    if (source && imports.size < 48) imports.add(moduleKey(posix.join(posix.dirname(path), source)));
    for (const [, call] of line.matchAll(/([\w$]+)\s*\(/g)) {
      if (calls.size >= 64) break;
      if (call !== declaration && !control.has(call) && call.length <= 80) calls.set(call, location);
    }
  }

  for (const hunk of parsePatchHunks(file.patch)) {
    scan(hunk.header.split("@@")[2] ?? "", "H" + hunk.index, true);
  }
  for (const line of parsePatchLines(file.patch)) {
    if (line.kind === "no_newline") continue;
    scan(line.content, line.kind === "del" ? "-" + line.oldLine : "+" + line.newLine);
  }
  return { path, test, stem: stem.toLowerCase(), symbols, calls, imports };
}

function compact(items: string[], length: number) {
  return [...new Set(items)].slice(0, 3).map(item => item.slice(0, length));
}

/** One per engine run. Never read the checkout or mutate saved assessments. */
export function createRiskEvidence(files: readonly ReviewableMrFile[]): RiskEvidence {
  const snippets = createRiskSnippets(files);
  const entries = new Map(files.map(file => [file.file.path, inspect(file)]));
  const owners: Index = new Map(), callers: Index = new Map(), reported: Index = new Map();
  const stems: Index = new Map(), modules: Index = new Map(), importedBy: Index = new Map();
  const directories: Index = new Map();
  const assessments = new Map<string, RiskAssessment>();
  for (const { path, stem, symbols, calls, imports } of entries.values()) {
    for (const symbol of symbols.keys()) add(owners, symbol, path);
    for (const call of calls.keys()) add(callers, call, path);
    for (const source of imports) add(importedBy, source, path);
    add(modules, moduleKey(path), path);
    add(stems, stem, path);
    if (posix.dirname(path) !== ".") add(directories, posix.dirname(path), path);
  }

  function record(assessment: RiskAssessment) {
    const path = assessment.file.file.path;
    if (!entries.has(path)) return;
    for (const symbol of assessments.get(path)?.symbols ?? []) reported.get(symbol)?.delete(path);
    const symbols = assessment.symbols.filter(s => /^[\w$]{1,80}$/.test(s)).slice(0, 24);
    for (const symbol of symbols) add(reported, symbol, path);
    assessments.set(path, { ...assessment, symbols });
  }

  function related(path: string) {
    const entry = entries.get(path);
    if (!entry) return [];
    const score = new Map<string, number>();
    function weigh(paths: Set<string> | undefined, weight: number) {
      // Reject ambiguous buckets instead of building quadratic cliques.
      if (!paths || paths.size > 32) return;
      for (const neighbor of paths) {
        if (neighbor === path) continue;
        score.set(neighbor, (score.get(neighbor) ?? 0) + weight);
      }
    }
    for (const symbol of new Set([...entry.symbols.keys(), ...assessments.get(path)?.symbols ?? []])) {
      weigh(callers.get(symbol), 6);
      weigh(owners.get(symbol), 3);
      weigh(reported.get(symbol), 3);
    }
    for (const call of entry.calls.keys()) {
      weigh(owners.get(call), 6);
      weigh(reported.get(call), 4);
    }
    for (const source of entry.imports) weigh(modules.get(source), 7);
    weigh(importedBy.get(moduleKey(path)), 7);
    weigh(stems.get(entry.stem), 5);
    weigh(directories.get(posix.dirname(path)), 1);
    return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)! || a.localeCompare(b)).slice(0, maxLinks);
  }

  function forPaths(paths: string[]) {
    const requested = [...new Set(paths.filter(path => entries.has(path)))];
    const requestedSet = new Set(requested);
    const candidates = new Set([...requested, ...requested.flatMap(related)]);
    const result: unknown[] = [];
    let remaining = maxChars - 2;
    for (const path of candidates) {
      const entry = entries.get(path)!;
      const item = assessments.get(path);
      const isTarget = requestedSet.has(path);
      const row = {
        path, test: entry.test,
        symbols: [...entry.symbols].slice(0, 8), calls: [...entry.calls].slice(0, 8),
        related: related(path).slice(0, 4),
        snippets: isTarget ? snippets(path, [item?.summary, ...item?.symbols ?? [], ...item?.questions ?? [],
          ...item?.findings.map(finding => finding.title + " " + finding.reason) ?? []].join(" "),
          Math.min(1600, Math.floor(maxChars / Math.max(1, requested.length) / 2))) : undefined,
        assessment: item && {
          summary: item.summary.slice(0, 240), priority: item.priority,
          symbols: item.symbols.slice(0, 6), facts: compact(item.facts, 180),
          questions: compact(item.questions, 160), findings: compact(item.findings.map(f => f.title || f.reason), 120),
        },
      };
      let size = JSON.stringify(row).length + 1;
      if (size > remaining && row.snippets?.length) {
        row.snippets = undefined;
        size = JSON.stringify(row).length + 1;
      }
      if (size > remaining) continue;
      result.push(row);
      remaining -= size;
    }
    return result;
  }
  return { related, record, forPaths };
}
