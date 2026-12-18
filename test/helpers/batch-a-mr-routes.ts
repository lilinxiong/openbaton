import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import type { UiServer } from "../../src/commands/ui.js";
import { clearMrSnapshotCache } from "../../src/lib/mr/export.js";
import { fixtureAdapterEnv } from "../home.js";

export const tempDirs: string[] = [];
export const openServers: UiServer[] = [];

export function registerMrRoutesTestCleanup(): void {
  afterEach(async () => {
    clearMrSnapshotCache();
    while (openServers.length) {
      const srv = openServers.pop()!;
      await srv.close();
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

export function isolatedEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-routes-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-routes-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({ HOME: home });
  return { home, cwd, env };
}

export function parseNdjson(raw: string): Array<Record<string, unknown>> {
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}
