import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import { fixtureAdapterEnv } from "../home.js";

/** Registers per-test temp dir cleanup for insights test suites. */
export function registerInsightsCleanup() {
  const tempDirs: string[] = [];

  function makeTempDir(prefix = "baton-insights-"): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  return { makeTempDir };
}

/** Builds an isolated HOME/Antigravity/Codex environment inside a temp directory. */
export function makeEnv(rootDir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const home = path.join(rootDir, "home");
  const agyDir = path.join(rootDir, "agy");
  const codexHome = path.join(rootDir, "codex");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(agyDir, { recursive: true });
  fs.mkdirSync(codexHome, { recursive: true });
  return fixtureAdapterEnv({
    HOME: home,
    USERPROFILE: home,
    BATON_AGY_DATA_DIR: agyDir,
    BATON_CODEX_HOME: codexHome,
    ...extra,
  });
}

/** Captures stdout/stderr writes for CLI invocation assertions. */
export function captureOutput() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (chunk: string) => { out += chunk; } },
    stderr: { write: (chunk: string) => { err += chunk; } },
    text: () => ({ out, err }),
  };
}

/** Writes JSONL rows (objects or raw strings) into a target file path. */
export function writeJsonl(filePath: string, rows: unknown[]): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(
    filePath,
    `${rows.map((row) => (typeof row === "string" ? row : JSON.stringify(row))).join("\n")}\n`,
    "utf8",
  );
}
