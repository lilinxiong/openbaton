import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import type { UiServer } from "../../src/commands/ui.js";
import { clearMrSnapshotCache } from "../../src/lib/mr/export.js";
import { fixtureAdapterEnv } from "../home.js";

/** Shared test isolation and cleanup state for split MR upgrades test suites. */
export function registerMrUpgradesCleanup() {
  const tempDirs: string[] = [];
  const openServers: UiServer[] = [];

  function isolatedEnv() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-upgrades-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const cwd = path.join(root, "cwd");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    return { root, home, cwd, env: fixtureAdapterEnv({ HOME: home }) };
  }

  afterEach(async () => {
    clearMrSnapshotCache();
    while (openServers.length > 0) {
      const srv = openServers.pop()!;
      await srv.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  return { isolatedEnv, openServers };
}

/** Parses newline-delimited JSON stream payloads into typed event objects. */
export function parseNdjson(text: string): Array<{ type: string; [key: string]: unknown }> {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
}
