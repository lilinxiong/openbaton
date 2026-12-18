import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import { clearMrSnapshotCache } from "../../src/lib/mr/export.js";
import { fixtureAdapterEnv } from "../home.js";

/** Runs git and asserts exit code 0, returning trimmed stdout. */
export function runGitChecked(args: string[], cwd?: string): string {
  const res = spawnSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

/** Builds a JSON HTTP Response for mocked GitLab/GitHub provider fetch calls. */
export function jsonResponse(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

/** Registers per-test temp dir and MR snapshot cache cleanup for provider tests. */
export function registerMrProvidersCleanup() {
  const tempDirs: string[] = [];

  function isolated() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-providers-"));
    tempDirs.push(root);
    const home = path.join(root, "home");
    const cwd = path.join(root, "cwd");
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(cwd, { recursive: true });
    return {
      root,
      home,
      cwd,
      env: fixtureAdapterEnv({
        HOME: home,
        PATH: process.env.PATH ?? "",
        GITLAB_TOKEN: "",
        GITLAB_HOST: "",
        GITHUB_TOKEN: "",
        GH_TOKEN: "",
        GH_HOST: "",
      }),
    };
  }

  afterEach(() => {
    clearMrSnapshotCache();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  return { isolated };
}
