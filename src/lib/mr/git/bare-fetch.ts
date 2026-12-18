import fs from "node:fs";
import path from "node:path";
import type { ResolvedHostAuth } from "../auth.js";
import type { MrPlatform } from "../types.js";
import {
  buildGitExtraHeadersForAuth,
  buildGitLabBasicAuthHeader,
  gitObjectExists,
  resolveHttpOrigin,
  runGit,
  validateGitRef,
} from "./exec.js";

function sanitizeExtraHeaders(headers?: readonly string[]): string[] {
  return (headers ?? [])
    .map((h) => h.trim())
    .filter((h) => h.length > 0 && !/[\r\n\0]/.test(h));
}

function stripHttpSectionsFromGitConfig(rawConfig: string): string {
  const lines = rawConfig.split(/\r?\n/);
  const kept: string[] = [];
  let skipSection = false;
  for (const line of lines) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      const header = sectionMatch[1].trim().toLowerCase();
      skipSection = header.startsWith("http") || header.startsWith("https");
      if (!skipSection) kept.push(line);
      continue;
    }
    if (skipSection) continue;
    if (/^\s*extraheader\s*=/i.test(line)) continue;
    kept.push(line);
  }
  const trimmed = kept.join("\n").trimEnd();
  return trimmed ? `${trimmed}\n` : "";
}

function injectBareHttpExtraHeaders(
  bareDir: string,
  remoteUrl: string,
  headers: readonly string[],
): void {
  const sanitized = sanitizeExtraHeaders(headers);
  const httpOrigin = resolveHttpOrigin(remoteUrl);
  if (!httpOrigin) return;

  const bareConfigPath = path.join(bareDir, "config");
  const existing = fs.existsSync(bareConfigPath)
    ? fs.readFileSync(bareConfigPath, "utf8")
    : "";
  const cleaned = stripHttpSectionsFromGitConfig(existing);

  if (sanitized.length === 0) {
    fs.writeFileSync(bareConfigPath, cleaned, { encoding: "utf8", mode: 0o600 });
  } else {
    const escapeGitConfigValue = (val: string) =>
      val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const configBlock = [
      `[http "${escapeGitConfigValue(httpOrigin)}"]`,
      ...sanitized.map((h) => `\textraHeader = "${escapeGitConfigValue(h)}"`),
    ].join("\n");
    fs.writeFileSync(bareConfigPath, `${cleaned}\n${configBlock}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  }
  if (process.platform !== "win32") {
    fs.chmodSync(bareConfigPath, 0o600);
  }
}

export interface EnsureCommitsInBareRepoOptions {
  bareDir: string;
  sourceRepoDir?: string;
  baseSha: string;
  headSha: string;
  remoteUrl?: string;
  platform?: MrPlatform;
  auth?: ResolvedHostAuth;
  extraHeaders?: string[];
  fallbackRefs?: string[];
  sourceBranch?: string;
  targetBranch?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface EnsureCommitsInBareRepoResult {
  fetched: boolean;
  remoteUrl?: string;
}

function normalizeBranchRef(branch?: string): string | null {
  const trimmed = branch?.trim();
  if (!trimmed || trimmed.startsWith("-") || /[\s\0]/.test(trimmed)) return null;
  return trimmed.startsWith("refs/") ? trimmed : `refs/heads/${trimmed}`;
}

/**
 * Ensure `baseSha` and `headSha` exist as commit objects in `bareDir`, fetching from
 * `origin` (with 0o600 http.extraHeader auth injection, per-SHA retry, MR/PR fallback refs,
 * GitLab HTTPS Basic oauth2 fallback, and branch deepening for non-tip base commits).
 */
export function ensureCommitsInBareRepo(
  options: EnsureCommitsInBareRepoOptions,
): EnsureCommitsInBareRepoResult {
  const safeBase = validateGitRef(options.baseSha, "baseSha");
  const safeHead = validateGitRef(options.headSha, "headSha");
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 60_000;

  const hasCommits = () =>
    gitObjectExists(options.bareDir, `${safeBase}^{commit}`, env) &&
    gitObjectExists(options.bareDir, `${safeHead}^{commit}`, env);

  if (hasCommits()) {
    return { fetched: false };
  }

  let remoteUrl = options.remoteUrl?.trim();
  if (!remoteUrl && options.sourceRepoDir) {
    const originRes = runGit(
      ["-C", options.sourceRepoDir, "remote", "get-url", "origin"],
      { env, timeoutMs: 5000 },
    );
    if (originRes.status === 0) {
      remoteUrl = originRes.stdout.trim();
    }
  }
  if (!remoteUrl) {
    throw new Error(
      `Missing commits (${safeBase}, ${safeHead}) locally and no origin remote configured${
        options.sourceRepoDir ? ` in "${options.sourceRepoDir}"` : ""
      }`,
    );
  }

  const fallbackRefSet = new Set<string>();
  for (const ref of options.fallbackRefs ?? []) {
    const trimmed = ref.trim();
    if (trimmed && !trimmed.startsWith("-") && !/[\s\0]/.test(trimmed)) {
      fallbackRefSet.add(trimmed);
    }
  }
  const sourceRef = normalizeBranchRef(options.sourceBranch);
  const targetRef = normalizeBranchRef(options.targetBranch);
  if (sourceRef) fallbackRefSet.add(sourceRef);
  if (targetRef) fallbackRefSet.add(targetRef);
  const allFallbackRefs = Array.from(fallbackRefSet);

  const tryFetchWithHeaders = (headers: readonly string[]) => {
    injectBareHttpExtraHeaders(options.bareDir, remoteUrl!, headers);

    const missingShas: string[] = [];
    if (!gitObjectExists(options.bareDir, `${safeBase}^{commit}`, env)) {
      missingShas.push(safeBase);
    }
    if (
      safeHead !== safeBase &&
      !gitObjectExists(options.bareDir, `${safeHead}^{commit}`, env)
    ) {
      missingShas.push(safeHead);
    }
    if (missingShas.length === 0) return;

    const fetchCombined = runGit(
      [
        "-C",
        options.bareDir,
        "fetch",
        "--no-tags",
        "--depth=1",
        remoteUrl!,
        ...missingShas,
      ],
      { env, timeoutMs },
    );

    if (fetchCombined.status !== 0 || !hasCommits()) {
      for (const sha of missingShas) {
        if (!gitObjectExists(options.bareDir, `${sha}^{commit}`, env)) {
          runGit(
            ["-C", options.bareDir, "fetch", "--no-tags", "--depth=1", remoteUrl!, sha],
            { env, timeoutMs },
          );
        }
      }
      if (!hasCommits() && allFallbackRefs.length > 0) {
        runGit(
          [
            "-C",
            options.bareDir,
            "fetch",
            "--no-tags",
            "--depth=1",
            remoteUrl!,
            ...allFallbackRefs,
          ],
          { env, timeoutMs },
        );
      }
      if (!hasCommits() && allFallbackRefs.length > 0) {
        for (const depth of [50, 250]) {
          runGit(
            [
              "-C",
              options.bareDir,
              "fetch",
              "--no-tags",
              `--depth=${depth}`,
              remoteUrl!,
              ...allFallbackRefs,
            ],
            { env, timeoutMs },
          );
          if (hasCommits()) break;
        }
      }
    }
  };

  const primaryHeaders =
    options.extraHeaders && options.extraHeaders.length > 0
      ? options.extraHeaders
      : buildGitExtraHeadersForAuth(options.platform, options.auth);

  tryFetchWithHeaders(primaryHeaders);

  if (
    !hasCommits() &&
    options.platform === "gitlab" &&
    options.auth?.token &&
    resolveHttpOrigin(remoteUrl)
  ) {
    tryFetchWithHeaders([buildGitLabBasicAuthHeader(options.auth.token)]);
  }

  if (!hasCommits()) {
    throw new Error(
      `Failed to fetch missing commits (${safeBase}, ${safeHead}) into temp bare repo`,
    );
  }

  return { fetched: true, remoteUrl };
}
