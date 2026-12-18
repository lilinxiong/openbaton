import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import { fixtureAdapterEnv } from "../home.js";

/** Registers per-test isolated HOME/cwd cleanup for MR foundation test suites. */
export function registerMrFoundationCleanup() {
  const tempDirs: string[] = [];

  function isolated() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-foundation-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const cwd = path.join(root, "cwd");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    return { root, home, cwd, env: fixtureAdapterEnv({ HOME: home }) };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  return { isolated };
}
