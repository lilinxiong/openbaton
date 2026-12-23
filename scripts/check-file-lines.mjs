#!/usr/bin/env node
/**
 * Zero-dependency ESM gate enforcing the 800-line single code file limit.
 * Scans tracked and non-ignored workspace code files (.ts, .tsx, .js, .mjs, .css, .py, .swift),
 * excluding dist/, node_modules/, and .git/.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DEFAULT_MAX_LINES = 800;
const CODE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".css", ".py", ".swift"]);
const EXCLUDED_DIRS = new Set(["dist", "node_modules", ".git"]);

function parseCliArgs(argv) {
  let maxLines = DEFAULT_MAX_LINES;
  let root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--max-lines" && argv[i + 1]) {
      const parsed = Number(argv[i + 1]);
      if (!Number.isSafeInteger(parsed) || parsed < 1) {
        throw new Error(`Invalid --max-lines value: ${argv[i + 1]}`);
      }
      maxLines = parsed;
      i += 1;
    } else if (arg === "--root" && argv[i + 1]) {
      root = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-file-lines.mjs [--max-lines N] [--root DIR]");
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { maxLines, root };
}

function isExcludedPath(relPath) {
  // Upstream fixtures are inputs checked against their pinned replay trees.
  if (/^benchmarks\/code-review-benchmark\/repos\/cr-[0-9a-f]{20}\//.test(relPath)) return true;
  const segments = relPath.split(/[/\\]/);
  return segments.some((seg) => EXCLUDED_DIRS.has(seg));
}

function isTargetCodeFile(relPath) {
  if (isExcludedPath(relPath)) return false;
  return CODE_EXTENSIONS.has(path.extname(relPath).toLowerCase());
}

function collectViaGit(root) {
  const res = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "-z"], {
    cwd: root,
    encoding: "buffer",
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.status !== 0 || !res.stdout) return null;
  const raw = res.stdout.toString("utf8");
  const files = [];
  for (const entry of raw.split("\0")) {
    if (!entry) continue;
    const normalized = entry.replace(/\\/g, "/");
    if (!isTargetCodeFile(normalized)) continue;
    const abs = path.join(root, entry);
    try {
      const stat = fs.lstatSync(abs);
      if (stat.isFile()) {
        files.push({ rel: normalized, abs });
      }
    } catch {
      // Skip deleted working-tree entries
    }
  }
  return files;
}

function collectViaWalk(root) {
  const files = [];
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!EXCLUDED_DIRS.has(entry.name)) {
          stack.push(path.join(dir, entry.name));
        }
        continue;
      }
      if (!entry.isFile()) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(root, abs).replace(/\\/g, "/");
      if (isTargetCodeFile(rel)) {
        files.push({ rel, abs });
      }
    }
  }
  return files;
}

function countFileLines(filePath) {
  const buf = fs.readFileSync(filePath);
  if (buf.length === 0) return 0;
  let lines = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0x0a) lines += 1;
  }
  if (buf[buf.length - 1] !== 0x0a) {
    lines += 1;
  }
  return lines;
}

function main() {
  const { maxLines, root } = parseCliArgs(process.argv.slice(2));
  const files = collectViaGit(root) ?? collectViaWalk(root);
  const violations = [];

  for (const { rel, abs } of files) {
    const lines = countFileLines(abs);
    if (lines > maxLines) {
      violations.push({ file: rel, lines });
    }
  }

  violations.sort((a, b) => b.lines - a.lines || a.file.localeCompare(b.file));

  if (violations.length > 0) {
    console.error(`check-file-lines: ${violations.length} file(s) exceed ${maxLines} lines:`);
    for (const { file, lines } of violations) {
      console.error(`  ${String(lines).padStart(5)}  ${file}`);
    }
    process.exitCode = 1;
    return;
  }

  console.log(`check-file-lines: OK (${files.length} files <= ${maxLines} lines)`);
}

main();
