import { spawn, spawnSync } from "node:child_process";
import type { ResolvedHostAuth } from "../auth.js";
import type { MrPlatform } from "../types.js";

export function runGit(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): { status: number | null; stdout: string; stderr: string } {
  const baseEnv = options.env ?? process.env;
  const res = spawnSync("git", args, {
    cwd: options.cwd,
    env: {
      ...baseEnv,
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: options.timeoutMs ?? 30_000,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
  };
}

export type GitProgressKind = "receiving" | "resolving" | "checkout" | "lfs";
export interface GitProgress {
  percent: number;
  progressKind: GitProgressKind;
}

/** Parse only Git's numeric progress records. Never forward command output. */
export function createGitProgressParser(onProgress: (progress: GitProgress) => void): (chunk: string) => void {
  let pending = "";
  return (chunk) => {
    const records = (pending + chunk).split(/\r\n?|\n/);
    pending = records.pop()!.slice(-512);
    for (const record of records) {
      const match = /^(Receiving objects|Resolving deltas|Updating files|Checking out files|Downloading LFS objects):\s*(\d{1,3})%(?=\s|$)/.exec(record);
      if (!match) continue;
      const percent = Number(match[2]);
      if (percent > 100) continue;
      const progressKind: GitProgressKind = match[1] === "Receiving objects" ? "receiving"
        : match[1] === "Resolving deltas" ? "resolving"
        : match[1] === "Downloading LFS objects" ? "lfs"
        : "checkout";
      onProgress({ percent, progressKind });
    }
  };
}

export function runGitAsync(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; onProgress?: (progress: GitProgress) => void } = {},
): Promise<{ status: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const baseEnv = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 60_000;
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd: options.cwd,
      env: {
        ...baseEnv,
        GIT_TERMINAL_PROMPT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, timeoutMs);

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < 1024 * 1024) stdout += chunk;
    });
    const parseProgress = options.onProgress ? createGitProgressParser(options.onProgress) : undefined;
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < 1024 * 1024) stderr += chunk;
      parseProgress?.(chunk);
    });

    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: 1, stdout, stderr: err.message, timedOut });
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      parseProgress?.("\n");
      resolve({ status: code, stdout, stderr, timedOut });
    });
  });
}

export function validateGitRef(ref: string, label: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) {
    throw new Error(`Invalid git ${label}: "${ref}"`);
  }
  return trimmed;
}

export function gitObjectExists(
  repoDir: string,
  sha: string,
  env?: NodeJS.ProcessEnv,
): boolean {
  const res = runGit(["-C", repoDir, "cat-file", "-e", sha], {
    env,
    timeoutMs: 5000,
  });
  return res.status === 0;
}

export function buildGitExtraHeadersForAuth(
  platform?: MrPlatform,
  auth?: ResolvedHostAuth,
): string[] {
  if (!auth?.token) return [];
  if (platform === "gitlab") {
    return [`PRIVATE-TOKEN: ${auth.token}`];
  }
  return [`Authorization: Bearer ${auth.token}`];
}

export function buildGitLabBasicAuthHeader(token: string): string {
  const encoded = Buffer.from(`oauth2:${token}`, "utf8").toString("base64");
  return `Authorization: Basic ${encoded}`;
}

export function resolveHttpOrigin(remoteUrl: string): string | null {
  try {
    const parsedRemote = new URL(remoteUrl);
    if (parsedRemote.protocol === "http:" || parsedRemote.protocol === "https:") {
      return parsedRemote.origin;
    }
  } catch {
    // Non-HTTP(S) remotes (SSH / local path) do not use http.extraHeader
  }
  return null;
}
