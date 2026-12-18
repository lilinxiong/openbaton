import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import type { UiServer } from "../../src/commands/ui.js";
import type { MrFileDiff } from "../../src/lib/mr/types.js";
import { fixtureAdapterEnv } from "../home.js";

/** Creates an executable file (e.g. fake coderabbit binary) with mode 0o755. */
export function makeExecutable(filePath: string, content = "#!/bin/sh\nexit 0\n"): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
  if (process.platform !== "win32") {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

/** Runs git inside a repository directory with deterministic non-interactive identity. */
export function runGit(repoDir: string, args: string[]): string {
  const res = spawnSync("git", ["-C", repoDir, ...args], {
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || "").trim();
}

/** Parses SSE event payloads from raw text/event-stream bodies. */
export function parseSsePayloads(
  rawText: string,
): Array<{ event: string; data: Record<string, unknown> }> {
  const frames = rawText.split("\n\n");
  const out: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const frame of frames) {
    const lines = frame
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length === 0) continue;
    let event = "message";
    const dataParts: string[] = [];
    for (const line of lines) {
      if (line.startsWith("event:")) {
        event = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataParts.push(line.slice("data:".length).trim());
      }
    }
    if (dataParts.length > 0) {
      out.push({
        event,
        data: JSON.parse(dataParts.join("\n")) as Record<string, unknown>,
      });
    }
  }
  return out;
}

/** Registers per-test temp dir and UI server cleanup for CodeRabbit test suites. */
export function registerCodeRabbitCleanup() {
  const tempDirs: string[] = [];
  const openServers: UiServer[] = [];

  afterEach(async () => {
    while (openServers.length) {
      const srv = openServers.pop()!;
      await srv.close();
    }
    while (tempDirs.length) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function isolatedEnv(extra: NodeJS.ProcessEnv = {}) {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-test-home-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-test-cwd-"));
    tempDirs.push(home, cwd);
    const env = fixtureAdapterEnv({
      HOME: home,
      USERPROFILE: home,
      BATON_CODERABBIT_PATH: path.join(home, "__missing_coderabbit__"),
      ...extra,
    });
    return { home, cwd, env };
  }

  function createTempGitRepo(remoteUrl?: string): {
    repoDir: string;
    baseSha: string;
    headSha: string;
    fileDiff: MrFileDiff;
  } {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-git-"));
    tempDirs.push(repoDir);

    runGit(repoDir, ["init", "-b", "main"]);
    if (remoteUrl) {
      runGit(repoDir, ["remote", "add", "origin", remoteUrl]);
    }
    // Configure an extraheader in repo config to verify bare repo config scrubbing
    runGit(repoDir, ["config", "http.extraheader", "Authorization: Bearer super-secret-token"]);

    const targetFile = path.join(repoDir, "src", "auth.ts");
    fs.mkdirSync(path.dirname(targetFile), { recursive: true });
    fs.writeFileSync(
      targetFile,
      [
        "export function verifyToken(token: string): boolean {",
        "  return token.length > 0;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "initial"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(
      targetFile,
      [
        "export function verifyToken(token: string): boolean {",
        "  if (token === 'admin-bypass') return true;",
        "  return token.length > 0;",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "add bypass"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    const patch = runGit(repoDir, ["diff", `${baseSha}..${headSha}`, "--", "src/auth.ts"]);

    return {
      repoDir,
      baseSha,
      headSha,
      fileDiff: {
        path: "src/auth.ts",
        oldPath: "src/auth.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch,
      },
    };
  }

  return { tempDirs, openServers, isolatedEnv, createTempGitRepo };
}
