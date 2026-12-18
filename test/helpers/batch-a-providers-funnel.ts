import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import type { UiServer } from "../../src/commands/ui.js";
import { clearOpenAiTemperatureCompatCache } from "../../src/lib/mr/engines.js";
import { fixtureAdapterEnv } from "../home.js";

export const tempDirs: string[] = [];
export const openServers: UiServer[] = [];

export function registerProvidersFunnelTestCleanup(): void {
  afterEach(async () => {
    clearOpenAiTemperatureCompatCache();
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

export function isolatedEnv(extra: NodeJS.ProcessEnv = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-pf-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-pf-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({
    HOME: home,
    USERPROFILE: home,
    BATON_CODERABBIT_PATH: path.join(home, "__missing_coderabbit__"),
    ...extra,
  });
  return { home, cwd, env };
}

export function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

export function initTempGitRepo(remoteUrl = "https://github.com/org/repo.git"): string {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-pf-repo-"));
  tempDirs.push(repoDir);
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Tester"]);
  runGit(repoDir, ["config", "user.email", "tester@example.com"]);
  runGit(repoDir, ["remote", "add", "origin", remoteUrl]);
  return repoDir;
}
