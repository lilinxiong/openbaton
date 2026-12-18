import type { MrPlatform } from "./types.js";

export interface ParsedMrUrl {
  platform: MrPlatform;
  host: string;
  origin: string;
  projectPath: string;
  iid: number;
  canonicalUrl: string;
  webUrl: string;
  loginUrl: string;
}

function hasUnsafePathSegments(segments: readonly string[]): boolean {
  return segments.some((seg) => !seg || seg === "." || seg === "..");
}

function isPositiveIntegerString(value: string): boolean {
  return /^[1-9]\d*$/.test(value);
}

/**
 * Parse and canonicalize an arbitrary GitLab MR or GitHub PR URL.
 * Supports self-hosted GitLab (including nested subgroups) and GitHub Enterprise.
 */
export function parseMrUrl(input: string): ParsedMrUrl {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new Error("MR/PR URL cannot be empty");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid MR/PR URL: "${trimmed}"`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(
      `Unsupported URL scheme "${parsed.protocol}": expected http: or https:`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new Error("MR/PR URL must not contain embedded userinfo credentials");
  }

  if (!parsed.hostname) {
    throw new Error(`Invalid MR/PR URL "${trimmed}": missing host`);
  }

  const host = parsed.host.toLowerCase();
  const origin = `${parsed.protocol}//${host}`;
  const rawPathname = parsed.pathname.replace(/\/+$/, "");

  const gitlabMatch = /^\/(.+?)\/-\/merge_requests\/([1-9]\d*)(?:\/.*)?$/.exec(
    rawPathname,
  );
  if (gitlabMatch) {
    const projectPath = gitlabMatch[1].replace(/^\/+|\/+$/g, "");
    const iidStr = gitlabMatch[2];
    const segments = projectPath.split("/");
    if (segments.length < 2 || hasUnsafePathSegments(segments)) {
      throw new Error(`Invalid GitLab project path in URL: "${trimmed}"`);
    }
    if (!isPositiveIntegerString(iidStr)) {
      throw new Error(`Invalid GitLab merge request IID in URL: "${trimmed}"`);
    }
    const iid = Number(iidStr);
    if (!Number.isSafeInteger(iid) || iid <= 0) {
      throw new Error(`Invalid GitLab merge request IID in URL: "${trimmed}"`);
    }
    const canonicalUrl = `${origin}/${projectPath}/-/merge_requests/${iid}`;
    return {
      platform: "gitlab",
      host,
      origin,
      projectPath,
      iid,
      canonicalUrl,
      webUrl: canonicalUrl,
      loginUrl: `${origin}/users/sign_in`,
    };
  }

  const githubMatch = /^\/([^/]+)\/([^/]+)\/pull\/([1-9]\d*)(?:\/.*)?$/.exec(
    rawPathname,
  );
  if (githubMatch) {
    const owner = githubMatch[1];
    const repo = githubMatch[2];
    const numStr = githubMatch[3];
    if (hasUnsafePathSegments([owner, repo])) {
      throw new Error(`Invalid GitHub repository path in URL: "${trimmed}"`);
    }
    if (!isPositiveIntegerString(numStr)) {
      throw new Error(`Invalid GitHub pull request number in URL: "${trimmed}"`);
    }
    const iid = Number(numStr);
    if (!Number.isSafeInteger(iid) || iid <= 0) {
      throw new Error(`Invalid GitHub pull request number in URL: "${trimmed}"`);
    }
    const projectPath = `${owner}/${repo}`;
    const canonicalUrl = `${origin}/${projectPath}/pull/${iid}`;
    return {
      platform: "github",
      host,
      origin,
      projectPath,
      iid,
      canonicalUrl,
      webUrl: canonicalUrl,
      loginUrl: `${origin}/login`,
    };
  }

  throw new Error(
    `Unrecognized MR/PR URL format "${trimmed}": expected GitLab /-/merge_requests/<id> or GitHub /<owner>/<repo>/pull/<id>`,
  );
}
