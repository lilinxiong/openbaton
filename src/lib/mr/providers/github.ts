import {
  buildCookieHeader,
  fetchNoRedirect,
  MrAuthRequiredError,
  stripHostPort,
  type ResolvedHostAuth,
} from "../auth.js";
import { countPatchPlusMinus, parseUnifiedDiff } from "../git-diff.js";
import { isLfsPointerPatch } from "../lfs.js";
import type { MrCommitRef, MrFileDiff, MrFileStatus } from "../types.js";
import type { ParsedMrUrl } from "../url.js";

export interface GitHubPrMetadata {
  title: string;
  webUrl: string;
  base: MrCommitRef;
  head: MrCommitRef;
  usedWebCookies?: boolean;
}

export interface GitHubProviderOptions {
  fetchImpl?: typeof fetch;
}

interface GitHubApiPullResponse {
  title?: string;
  html_url?: string;
  base?: { sha?: string; ref?: string };
  head?: { sha?: string; ref?: string };
}

interface GitHubApiPullFile {
  filename?: string;
  previous_filename?: string;
  status?: string;
  additions?: number;
  deletions?: number;
  patch?: string;
}

export function githubApiBase(
  parsed: Pick<ParsedMrUrl, "host" | "origin">,
): string {
  if (stripHostPort(parsed.host) === "github.com") {
    return "https://api.github.com";
  }
  return `${parsed.origin}/api/v3`;
}

function buildGitHubApiHeaders(auth: ResolvedHostAuth): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "openbaton-mr",
  };
  if (auth.token) {
    headers.Authorization = `Bearer ${auth.token}`;
  }
  return headers;
}

function buildGitHubWebHeaders(
  auth: ResolvedHostAuth,
  host: string,
  pathname: string,
  accept = "text/html,application/xhtml+xml,*/*",
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "User-Agent": "openbaton-mr",
  };
  if (auth.cookies?.length) {
    const cookieHeader = buildCookieHeader(auth.cookies, host, pathname);
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
  }
  return headers;
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function looksLikeGitHubLoginPage(html: string): boolean {
  return (
    /<form[^>]+action=["'][^"']*\/session["']/i.test(html) ||
    /<title>\s*Sign in to GitHub/i.test(html)
  );
}

function parseGitHubWebHtmlMetadata(
  html: string,
  parsed: ParsedMrUrl,
): GitHubPrMetadata {
  let title = `PR #${parsed.iid}`;
  const bdiMatch =
    /<bdi[^>]*class=["'][^"']*js-issue-title[^"']*["'][^>]*>([\s\S]*?)<\/bdi>/i.exec(
      html,
    ) ||
    /<span[^>]*class=["'][^"']*js-issue-title[^"']*["'][^>]*>([\s\S]*?)<\/span>/i.exec(
      html,
    );
  if (bdiMatch) {
    title = decodeHtmlEntities(bdiMatch[1].replace(/<[^>]+>/g, "").trim());
  } else {
    const ogTitle =
      /<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i.exec(
        html,
      );
    if (ogTitle) {
      title = decodeHtmlEntities(ogTitle[1].trim());
    } else {
      const titleTag = /<title>([\s\S]*?)<\/title>/i.exec(html);
      if (titleTag) {
        const cleaned = decodeHtmlEntities(titleTag[1].trim())
          .replace(/\s*·\s*Pull Request\s*#\d+.*$/i, "")
          .trim();
        if (cleaned) title = cleaned;
      }
    }
  }

  let baseSha = "";
  let headSha = "";
  let baseRef: string | undefined;
  let headRef: string | undefined;

  // Common embedded attributes/JSON in GitHub PR HTML
  const baseOidMatch =
    /"baseOid"\s*:\s*"([0-9a-f]{7,64})"/i.exec(html) ||
    /name=["']comparison_start_oid["'][^>]*value=["']([0-9a-f]{7,64})["']/i.exec(
      html,
    ) ||
    /data-base-oid=["']([0-9a-f]{7,64})["']/i.exec(html);
  if (baseOidMatch) baseSha = baseOidMatch[1];

  const headOidMatch =
    /"headOid"\s*:\s*"([0-9a-f]{7,64})"/i.exec(html) ||
    /name=["']comparison_end_oid["'][^>]*value=["']([0-9a-f]{7,64})["']/i.exec(
      html,
    ) ||
    /data-head-oid=["']([0-9a-f]{7,64})["']/i.exec(html) ||
    /name=["']head_sha["'][^>]*value=["']([0-9a-f]{7,64})["']/i.exec(html);
  if (headOidMatch) headSha = headOidMatch[1];

  const baseRefMatch = /"baseRefName"\s*:\s*"([^"]+)"/.exec(html);
  if (baseRefMatch) baseRef = baseRefMatch[1];
  const headRefMatch = /"headRefName"\s*:\s*"([^"]+)"/.exec(html);
  if (headRefMatch) headRef = headRefMatch[1];

  return {
    title,
    webUrl: parsed.canonicalUrl,
    base: { sha: baseSha, ...(baseRef ? { ref: baseRef } : {}) },
    head: { sha: headSha, ...(headRef ? { ref: headRef } : {}) },
    usedWebCookies: true,
  };
}

function mapGitHubFileStatus(status?: string): MrFileStatus {
  if (status === "added") return "A";
  if (status === "removed") return "D";
  if (status === "renamed") return "R";
  return "M";
}

function normalizeGitHubApiPatch(
  rawPatch: string,
  oldPath: string,
  newPath: string,
  status: MrFileStatus,
): string {
  const trimmed = rawPatch.replace(/\r\n/g, "\n").replace(/\n+$/, "");
  if (!trimmed) {
    if (status === "R") {
      return [
        `diff --git a/${oldPath} b/${newPath}`,
        `rename from ${oldPath}`,
        `rename to ${newPath}`,
      ].join("\n");
    }
    return "";
  }
  if (trimmed.startsWith("diff --git ")) {
    return trimmed;
  }
  const headerLines = [`diff --git a/${oldPath} b/${newPath}`];
  if (status === "A") {
    headerLines.push("new file mode 100644");
    headerLines.push("--- /dev/null");
    headerLines.push(`+++ b/${newPath}`);
  } else if (status === "D") {
    headerLines.push("deleted file mode 100644");
    headerLines.push(`--- a/${oldPath}`);
    headerLines.push("+++ /dev/null");
  } else {
    if (status === "R" && oldPath !== newPath) {
      headerLines.push(`rename from ${oldPath}`);
      headerLines.push(`rename to ${newPath}`);
    }
    headerLines.push(`--- a/${oldPath}`);
    headerLines.push(`+++ b/${newPath}`);
  }
  return `${headerLines.join("\n")}\n${trimmed}`;
}

function mapGitHubApiFile(item: GitHubApiPullFile): MrFileDiff | null {
  const path = item.filename || item.previous_filename || "";
  if (!path) return null;
  const oldPath = item.previous_filename || path;
  const status = mapGitHubFileStatus(item.status);
  const patch = normalizeGitHubApiPatch(item.patch ?? "", oldPath, path, status);
  const counts = countPatchPlusMinus(patch);

  return {
    path,
    oldPath,
    status,
    plus: typeof item.additions === "number" ? item.additions : counts.plus,
    minus: typeof item.deletions === "number" ? item.deletions : counts.minus,
    patch,
    ...(isLfsPointerPatch(patch) ? { isLfsPointer: true } : {}),
  };
}

/**
 * Fetch GitHub PR metadata via REST API (with Bearer token or anonymous public access)
 * or via web HTML with browser cookies for private repos without a token.
 */
export async function fetchGitHubPrMetadata(
  parsed: ParsedMrUrl,
  auth: ResolvedHostAuth,
  options?: GitHubProviderOptions,
): Promise<GitHubPrMetadata> {
  const apiBase = githubApiBase(parsed);
  const apiUrl = `${apiBase}/repos/${parsed.projectPath}/pulls/${parsed.iid}`;
  const hasOnlyCookies = !auth.token && Boolean(auth.cookies?.length);

  const apiRes = await fetchNoRedirect(apiUrl, {
    platform: "github",
    host: parsed.host,
    canonicalUrl: parsed.canonicalUrl,
    loginUrl: parsed.loginUrl,
    headers: buildGitHubApiHeaders(auth),
    fetchImpl: options?.fetchImpl,
    allowAuthStatus: hasOnlyCookies,
  });

  if (apiRes.ok) {
    const data = (await apiRes.json()) as GitHubApiPullResponse;
    return {
      title: data.title?.trim() || `PR #${parsed.iid}`,
      webUrl: data.html_url?.trim() || parsed.canonicalUrl,
      base: {
        sha: data.base?.sha || "",
        ...(data.base?.ref ? { ref: data.base.ref } : {}),
      },
      head: {
        sha: data.head?.sha || "",
        ...(data.head?.ref ? { ref: data.head.ref } : {}),
      },
      usedWebCookies: false,
    };
  }

  // Private repo with only browser cookies: fetch web PR page HTML
  if (hasOnlyCookies && (apiRes.status === 401 || apiRes.status === 403 || apiRes.status === 404)) {
    const webUrl = parsed.canonicalUrl;
    const htmlRes = await fetchNoRedirect(webUrl, {
      platform: "github",
      host: parsed.host,
      canonicalUrl: parsed.canonicalUrl,
      loginUrl: parsed.loginUrl,
      headers: buildGitHubWebHeaders(auth, parsed.host, new URL(webUrl).pathname),
      fetchImpl: options?.fetchImpl,
    });
    if (!htmlRes.ok) {
      if (htmlRes.status === 404) {
        throw new MrAuthRequiredError({
          host: parsed.host,
          platform: "github",
          loginUrl: parsed.loginUrl,
          canonicalUrl: parsed.canonicalUrl,
          status: 404,
          reason: "GitHub PR returned 404 (authentication may be required)",
        });
      }
      throw new Error(`GitHub PR HTML request failed (${htmlRes.status}) for ${webUrl}`);
    }
    const html = await htmlRes.text();
    if (looksLikeGitHubLoginPage(html)) {
      throw new MrAuthRequiredError({
        host: parsed.host,
        platform: "github",
        loginUrl: parsed.loginUrl,
        canonicalUrl: parsed.canonicalUrl,
        reason: "GitHub returned a sign-in page",
      });
    }
    return parseGitHubWebHtmlMetadata(html, parsed);
  }

  if (apiRes.status === 404 && !auth.token) {
    throw new MrAuthRequiredError({
      host: parsed.host,
      platform: "github",
      loginUrl: parsed.loginUrl,
      canonicalUrl: parsed.canonicalUrl,
      status: 404,
      reason: "GitHub PR returned 404 for anonymous request",
    });
  }

  throw new Error(
    `GitHub PR metadata request failed (${apiRes.status}) for ${parsed.canonicalUrl}`,
  );
}

/**
 * Fetch GitHub PR file diffs via REST API `/pulls/<num>/files` or via `<prUrl>.diff`
 * with browser cookies.
 */
export async function fetchGitHubRemoteDiffs(
  parsed: ParsedMrUrl,
  auth: ResolvedHostAuth,
  options?: GitHubProviderOptions & { preferWebDiff?: boolean },
): Promise<MrFileDiff[]> {
  if (options?.preferWebDiff && auth.cookies?.length) {
    const diffUrl = `${parsed.canonicalUrl}.diff`;
    const diffRes = await fetchNoRedirect(diffUrl, {
      platform: "github",
      host: parsed.host,
      canonicalUrl: parsed.canonicalUrl,
      loginUrl: parsed.loginUrl,
      headers: buildGitHubWebHeaders(
        auth,
        parsed.host,
        new URL(diffUrl).pathname,
        "text/plain,*/*",
      ),
      fetchImpl: options?.fetchImpl,
    });
    if (!diffRes.ok) {
      throw new Error(
        `GitHub web diff request failed (${diffRes.status}) for ${diffUrl}`,
      );
    }
    const diffText = await diffRes.text();
    return parseUnifiedDiff(diffText);
  }

  const apiBase = githubApiBase(parsed);
  const perPage = 100;
  const maxPages = 100;
  const files: MrFileDiff[] = [];

  for (let page = 1; page <= maxPages; page++) {
    const filesUrl = `${apiBase}/repos/${parsed.projectPath}/pulls/${parsed.iid}/files?per_page=${perPage}&page=${page}`;
    const res = await fetchNoRedirect(filesUrl, {
      platform: "github",
      host: parsed.host,
      canonicalUrl: parsed.canonicalUrl,
      loginUrl: parsed.loginUrl,
      headers: buildGitHubApiHeaders(auth),
      fetchImpl: options?.fetchImpl,
    });

    if (!res.ok) {
      if (page === 1 && res.status === 404 && auth.cookies?.length) {
        return await fetchGitHubRemoteDiffs(parsed, auth, {
          ...options,
          preferWebDiff: true,
        });
      }
      throw new Error(
        `GitHub PR files request failed (${res.status}) for ${parsed.canonicalUrl}`,
      );
    }

    const items = (await res.json()) as GitHubApiPullFile[];
    if (!Array.isArray(items) || items.length === 0) {
      break;
    }

    for (const item of items) {
      const mapped = mapGitHubApiFile(item);
      if (mapped) files.push(mapped);
    }

    if (items.length < perPage) {
      break;
    }
  }

  return files;
}

export interface FetchGitHubRawFileParams {
  origin: string;
  host: string;
  projectPath: string;
  canonicalUrl?: string;
  loginUrl?: string;
  sha: string;
  filePath: string;
  auth: ResolvedHostAuth;
  fetchImpl?: typeof fetch;
}

/**
 * Fetch raw file bytes from GitHub via Contents API (`application/vnd.github.raw+json`)
 * or raw web endpoint with browser cookies.
 */
export async function fetchGitHubRawFile(
  params: FetchGitHubRawFileParams,
): Promise<Buffer> {
  const apiBase = githubApiBase({ host: params.host, origin: params.origin });
  const encPath = params.filePath
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
  const contentsUrl = `${apiBase}/repos/${params.projectPath}/contents/${encPath}?ref=${encodeURIComponent(params.sha)}`;
  const hasOnlyCookies = !params.auth.token && Boolean(params.auth.cookies?.length);

  const apiHeaders: Record<string, string> = {
    Accept: "application/vnd.github.raw+json",
    "User-Agent": "openbaton-mr",
  };
  if (params.auth.token) {
    apiHeaders.Authorization = `Bearer ${params.auth.token}`;
  }

  const res = await fetchNoRedirect(contentsUrl, {
    platform: "github",
    host: params.host,
    canonicalUrl: params.canonicalUrl ?? `${params.origin}/${params.projectPath}`,
    loginUrl: params.loginUrl ?? `${params.origin}/login`,
    headers: apiHeaders,
    fetchImpl: params.fetchImpl,
    allowAuthStatus: hasOnlyCookies,
  });

  if (res.ok) {
    return Buffer.from(await res.arrayBuffer());
  }

  if (hasOnlyCookies && (res.status === 401 || res.status === 403 || res.status === 404)) {
    const rawWebUrl = `${params.origin}/${params.projectPath}/raw/${encodeURIComponent(params.sha)}/${encPath}`;
    const webRes = await fetchNoRedirect(rawWebUrl, {
      platform: "github",
      host: params.host,
      canonicalUrl: params.canonicalUrl ?? `${params.origin}/${params.projectPath}`,
      loginUrl: params.loginUrl ?? `${params.origin}/login`,
      headers: buildGitHubWebHeaders(
        params.auth,
        params.host,
        new URL(rawWebUrl).pathname,
        "*/*",
      ),
      fetchImpl: params.fetchImpl,
    });
    if (webRes.ok) {
      return Buffer.from(await webRes.arrayBuffer());
    }
    throw new Error(
      `GitHub raw file fetch failed (${webRes.status}) for "${params.filePath}" at ${params.sha}`,
    );
  }

  throw new Error(
    `GitHub raw file fetch failed (${res.status}) for "${params.filePath}" at ${params.sha}`,
  );
}
