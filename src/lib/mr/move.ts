import type { FileTriageEntry, MrFileDiff, MrTriageCategory } from "./types.js";

export type MoveClassification = "pure_move" | "mechanical_move" | "edited_move";

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

const IMPORT_OR_COMMENT_LINE_RE =
  /^\s*(package\s+|import\s+|from\s+[\w."']|export\s+.*\s+from\s+|#include\s+|#import\s+|using\s+|namespace\s+|\/\/|\/\*|\*)/;

interface SimpleDiffLine {
  type: "context" | "add" | "del" | "no_newline";
  content: string;
}

function parseSimpleDiffHunks(patch: string): SimpleDiffLine[][] {
  if (!patch) return [];
  const hunks: SimpleDiffLine[][] = [];
  let current: SimpleDiffLine[] | null = null;

  for (const raw of patch.split("\n")) {
    const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (HUNK_HEADER_RE.test(clean)) {
      if (current) hunks.push(current);
      current = [];
      continue;
    }
    if (!current) continue;
    if (clean.startsWith("diff --git ")) {
      hunks.push(current);
      current = null;
      continue;
    }
    if (clean.startsWith("\\")) {
      current.push({ type: "no_newline", content: clean });
    } else if (clean.startsWith("+")) {
      current.push({ type: "add", content: clean.slice(1) });
    } else if (clean.startsWith("-")) {
      current.push({ type: "del", content: clean.slice(1) });
    } else if (clean.startsWith(" ")) {
      current.push({ type: "context", content: clean.slice(1) });
    }
  }
  if (current) hunks.push(current);
  return hunks;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildPathMigrationPairs(oldPath: string, newPath: string): Array<[string, string]> {
  const dirOf = (p: string) => {
    const idx = p.lastIndexOf("/");
    return idx > 0 ? p.slice(0, idx) : "";
  };
  const oldDir = dirOf(oldPath);
  const newDir = dirOf(newPath);
  const oldSegs = oldDir ? oldDir.split("/").filter(Boolean) : [];
  const newSegs = newDir ? newDir.split("/").filter(Boolean) : [];

  let prefixLen = 0;
  while (
    prefixLen < oldSegs.length &&
    prefixLen < newSegs.length &&
    oldSegs[prefixLen] === newSegs[prefixLen]
  ) {
    prefixLen += 1;
  }

  let suffixLen = 0;
  while (
    suffixLen < oldSegs.length - prefixLen &&
    suffixLen < newSegs.length - prefixLen &&
    oldSegs[oldSegs.length - 1 - suffixLen] === newSegs[newSegs.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }

  const rawPairs: Array<[string, string]> = [];
  const addPair = (o: string, n: string) => {
    if (!o || !n || o === n) return;
    rawPairs.push([o, n]);
    const oDot = o.replace(/\//g, ".");
    const nDot = n.replace(/\//g, ".");
    if (oDot !== o || nDot !== n) {
      rawPairs.push([oDot, nDot]);
    }
  };

  addPair(oldPath, newPath);
  if (oldDir && newDir) {
    addPair(oldDir, newDir);
  }
  for (let k = 1; k <= prefixLen; k += 1) {
    addPair(oldSegs.slice(k).join("/"), newSegs.slice(k).join("/"));
  }
  for (let i = 0; i < oldSegs.length; i += 1) {
    for (let j = 0; j < newSegs.length; j += 1) {
      if (oldSegs[i] === newSegs[j]) {
        const oTail = oldSegs.slice(i).join("/");
        const nTail = newSegs.slice(j).join("/");
        if (oTail.includes("/") || nTail.includes("/")) {
          addPair(oTail, nTail);
        }
      }
    }
  }

  const oDiff = oldSegs.slice(prefixLen, oldSegs.length - suffixLen).join("/");
  const nDiff = newSegs.slice(prefixLen, newSegs.length - suffixLen).join("/");
  addPair(oDiff, nDiff);

  const seen = new Set<string>();
  const unique: Array<[string, string]> = [];
  for (const [o, n] of rawPairs) {
    const key = `${o}\0${n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push([o, n]);
  }
  unique.sort((a, b) => b[0].length - a[0].length);
  return unique;
}

function isMechanicalPathRewritePair(
  delContent: string,
  addContent: string,
  pairs: readonly [string, string][],
): boolean {
  if (delContent === addContent) return true;
  for (const [o, n] of pairs) {
    if (o.includes("/") || o.includes(".")) {
      if (delContent.includes(o) && delContent.split(o).join(n) === addContent) {
        return true;
      }
    } else if (o.length >= 2) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(o)}(?![A-Za-z0-9_])`, "g");
      if (re.test(delContent) && delContent.replace(re, n) === addContent) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Classify a renamed/moved file as a pure move, mechanical path-only migration, or edited move.
 */
export function classifyMoveFile(file: MrFileDiff): MoveClassification | null {
  if (file.status !== "R" && (!file.oldPath || file.oldPath === file.path)) {
    return null;
  }
  if (file.plus === 0 && file.minus === 0 && !file.patch.includes("@@")) {
    return "pure_move";
  }

  const hunks = parseSimpleDiffHunks(file.patch);
  if (hunks.length === 0) {
    return file.plus === 0 && file.minus === 0 ? "pure_move" : "edited_move";
  }

  const pairs = buildPathMigrationPairs(file.oldPath || file.path, file.path);

  for (const lines of hunks) {
    let i = 0;
    while (i < lines.length) {
      if (lines[i].type !== "del" && lines[i].type !== "add") {
        i += 1;
        continue;
      }
      const dels: string[] = [];
      const adds: string[] = [];
      while (
        i < lines.length &&
        (lines[i].type === "del" || lines[i].type === "add" || lines[i].type === "no_newline")
      ) {
        const line = lines[i];
        i += 1;
        if (line.type === "no_newline") continue;
        const trimmed = line.content.trim();
        if (!trimmed) continue;
        if (IMPORT_OR_COMMENT_LINE_RE.test(line.content)) continue;
        if (line.type === "del") dels.push(line.content);
        else adds.push(line.content);
      }

      if (dels.length !== adds.length) {
        return "edited_move";
      }
      for (let k = 0; k < dels.length; k += 1) {
        if (!isMechanicalPathRewritePair(dels[k], adds[k], pairs)) {
          return "edited_move";
        }
      }
    }
  }

  return "mechanical_move";
}

export function isPureMoveFile(file: MrFileDiff): boolean {
  return (
    file.status === "R" &&
    file.plus === 0 &&
    file.minus === 0 &&
    !file.patch.includes("@@")
  );
}

/**
 * Return true when a renamed file is a pure move or mechanical package/import/path-only migration.
 */
export function isTrivialMoveFile(file: MrFileDiff): boolean {
  const kind = classifyMoveFile(file);
  return kind === "pure_move" || kind === "mechanical_move";
}

const LOCKFILE_BASENAMES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "cargo.lock",
  "podfile.lock",
  "gemfile.lock",
  "poetry.lock",
  "uv.lock",
  "composer.lock",
  "go.sum",
  "flake.lock",
  "shrinkwrap.yaml",
  "npm-shrinkwrap.json",
  "pipfile.lock",
  "mix.lock",
  "pubspec.lock",
  "package.resolved",
]);

const GENERATED_SUFFIXES = [
  ".snap",
  ".min.js",
  ".min.css",
  ".min.mjs",
  ".min.cjs",
  ".js.map",
  ".css.map",
  ".d.ts.map",
  ".pb.go",
  ".pb.ts",
  ".pb.js",
  ".pb.cc",
  ".pb.h",
  "_pb2.py",
  "_pb2_grpc.py",
  ".g.dart",
  ".freezed.dart",
];

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".markdown", ".rst", ".adoc", ".rdoc"]);

const DOC_TEXT_BASENAMES = new Set([
  "readme",
  "readme.txt",
  "changelog",
  "changelog.txt",
  "changes",
  "changes.txt",
  "history",
  "history.txt",
  "license",
  "license.txt",
  "licence",
  "licence.txt",
  "notice",
  "notice.txt",
  "authors",
  "authors.txt",
  "contributors",
  "contributors.txt",
  "copying",
  "copying.txt",
]);

function hasDiffHunk(patch: string): boolean {
  if (!patch) return false;
  for (const line of patch.split("\n")) {
    if (HUNK_HEADER_RE.test(line)) return true;
  }
  return false;
}

function isBinaryPatch(patch: string): boolean {
  return (
    patch.includes("GIT binary patch") ||
    /^Binary files .+ differ$/m.test(patch)
  );
}

function isGeneratedOrNoisePath(filePath: string): string | null {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (LOCKFILE_BASENAMES.has(base)) {
    return `Lockfile (${base})`;
  }
  if (normalized.includes("/__snapshots__/") || normalized.startsWith("__snapshots__/")) {
    return "Test snapshot directory";
  }
  for (const suffix of GENERATED_SUFFIXES) {
    if (normalized.endsWith(suffix)) {
      return `Generated/minified artifact (*${suffix})`;
    }
  }
  if (/\.generated\.[^/]+$/i.test(base)) {
    return "Generated artifact (*.generated.*)";
  }
  return null;
}

function isDocOnlyPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").toLowerCase();
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  const dotIdx = base.lastIndexOf(".");
  const ext = dotIdx >= 0 ? base.slice(dotIdx) : "";
  if (DOC_EXTENSIONS.has(ext)) {
    return true;
  }
  if (DOC_TEXT_BASENAMES.has(base)) {
    return true;
  }
  if (ext === ".txt" && (normalized.startsWith("docs/") || normalized.includes("/docs/"))) {
    return true;
  }
  return false;
}

export interface ClassifyFileL0Options {
  canonicalUrl?: string;
  fingerprint?: string;
  updatedAt?: number;
}

/**
 * Layer 0 deterministic pre-filter: classifies trivial moves, generated/noise/binary/0-hunk files,
 * and documentation-only files without invoking any LLM.
 */
export function classifyFileL0(
  file: MrFileDiff,
  filterCategories: readonly Exclude<MrTriageCategory, "real_code">[] = [
    "doc_only",
    "rename_or_move",
    "generated_or_noise",
  ],
  options: ClassifyFileL0Options = {},
): FileTriageEntry | null {
  const filterSet = new Set(filterCategories);
  const updatedAt = options.updatedAt ?? Date.now();
  const makeEntry = (
    category: Exclude<MrTriageCategory, "real_code">,
    reason: string,
  ): FileTriageEntry => {
    const skipDeepCr = filterSet.has(category);
    return {
      ...(options.canonicalUrl ? { canonicalUrl: options.canonicalUrl } : {}),
      path: file.path,
      fingerprint: options.fingerprint ?? "",
      layer: "l0",
      category,
      priority: skipDeepCr ? "skip" : "low",
      skipDeepCr,
      reason,
      updatedAt,
    };
  };

  const moveKind = classifyMoveFile(file);
  if (moveKind === "pure_move") {
    return makeEntry("rename_or_move", "Pure file rename/move without content edits");
  }
  if (moveKind === "mechanical_move") {
    return makeEntry(
      "rename_or_move",
      "Mechanical file move with import/package path rewrites only",
    );
  }

  const generatedReason = isGeneratedOrNoisePath(file.path);
  if (generatedReason) {
    return makeEntry("generated_or_noise", generatedReason);
  }
  if (isBinaryPatch(file.patch)) {
    return makeEntry("generated_or_noise", "Binary diff");
  }
  if (!hasDiffHunk(file.patch) && file.plus === 0 && file.minus === 0) {
    return makeEntry("generated_or_noise", "Empty / 0-hunk diff");
  }
  if (!hasDiffHunk(file.patch)) {
    return makeEntry("generated_or_noise", "Diff contains no reviewable hunks");
  }

  if (isDocOnlyPath(file.path)) {
    return makeEntry("doc_only", "Documentation-only file change");
  }

  return null;
}
