import {
  buildCookieHeader,
  fetchNoRedirect,
  MrAuthRequiredError,
  type ResolvedHostAuth,
} from "../auth.js";
import { countPatchPlusMinus } from "../git-diff.js";
import { isLfsPointerPatch } from "../lfs.js";
import type { MrCommitRef, MrFileDiff, MrFileStatus } from "../types.js";
import type { ParsedMrUrl } from "../url.js";

export interface GitLabMrMetadata {
  title: string;
  webUrl: string;
  base: MrCommitRef;
  head: MrCommitRef;
}

export interface GitLabProviderOptions {
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}

export interface GitLabRemoteDiffsOptions extends GitLabProviderOptions {
  onFilesPage?: (
    files: MrFileDiff[],
    info: { loadedCount: number; totalCount?: number },
  ) => void;
}

function checkAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) {
    throw signal.reason;
  }
  const err = new Error(typeof signal.reason === "string" ? signal.reason : "Aborted");
  err.name = "AbortError";
  throw err;
}

interface GitLabApiDiffItem {
  old_path?: string;
  new_path?: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
  diff?: string;
}

interface GitLabWebDiffLine {
  type?: string | null;
  old_line?: number | null;
  new_line?: number | null;
  text?: string;
}

interface GitLabWebDiffFile {
  old_path?: string;
  new_path?: string;
  new_file?: boolean;
  renamed_file?: boolean;
  deleted_file?: boolean;
  added_lines?: number;
  removed_lines?: number;
  diff?: string;
  highlighted_diff_lines?: GitLabWebDiffLine[];
  diff_lines?: GitLabWebDiffLine[];
}

function buildGitLabHeaders(
  auth: ResolvedHostAuth,
  host: string,
  pathname: string,
  mode: "cookie" | "token",
  accept = "application/json",
): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "User-Agent": "openbaton-mr",
  };
  if (mode === "cookie" && auth.cookies?.length) {
    const cookieHeader = buildCookieHeader(auth.cookies, host, pathname);
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
  } else if (mode === "token" && auth.token) {
    headers["PRIVATE-TOKEN"] = auth.token;
  }
  return headers;
}

async function fetchGitLabWithAuth(
  url: string,
  parsed: Pick<ParsedMrUrl, "host" | "canonicalUrl" | "loginUrl">,
  auth: ResolvedHostAuth,
  options?: {
    fetchImpl?: typeof fetch;
    accept?: string;
    forceCookie?: boolean;
    signal?: AbortSignal;
  },
): Promise<Response> {
  checkAborted(options?.signal);
  const pathname = new URL(url).pathname;
  const useCookieFirst =
    options?.forceCookie === true ||
    (auth.method === "browser-cookies" && Boolean(auth.cookies?.length));

  const primaryMode: "cookie" | "token" | null = useCookieFirst
    ? auth.cookies?.length
      ? "cookie"
      : null
    : auth.token
      ? "token"
      : auth.cookies?.length
        ? "cookie"
        : null;

  const fallbackMode: "cookie" | "token" | null =
    primaryMode === "cookie" && auth.token && !options?.forceCookie
      ? "token"
      : primaryMode === "token" && auth.cookies?.length
        ? "cookie"
        : null;

  const runFetch = async (mode: "cookie" | "token" | null) => {
    const headers = mode
      ? buildGitLabHeaders(auth, parsed.host, pathname, mode, options?.accept)
      : { Accept: options?.accept ?? "application/json", "User-Agent": "openbaton-mr" };
    return await fetchNoRedirect(url, {
      platform: "gitlab",
      host: parsed.host,
      canonicalUrl: parsed.canonicalUrl,
      loginUrl: parsed.loginUrl,
      headers,
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
    });
  };

  try {
    return await runFetch(primaryMode);
  } catch (error) {
    if (error instanceof MrAuthRequiredError && fallbackMode) {
      return await runFetch(fallbackMode);
    }
    throw error;
  }
}

function normalizeGitLabPatch(
  rawDiff: string,
  oldPath: string,
  newPath: string,
  status: MrFileStatus,
): string {
  const trimmed = rawDiff.replace(/\r\n/g, "\n").replace(/\n+$/, "");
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

function mapGitLabApiDiffItem(item: GitLabApiDiffItem): MrFileDiff | null {
  const newPath = item.new_path || item.old_path || "";
  const oldPath = item.old_path || newPath;
  if (!newPath) return null;

  let status: MrFileStatus = "M";
  if (item.new_file) status = "A";
  else if (item.deleted_file) status = "D";
  else if (item.renamed_file || oldPath !== newPath) status = "R";

  const patch = normalizeGitLabPatch(item.diff ?? "", oldPath, newPath, status);
  const { plus, minus } = countPatchPlusMinus(patch);

  return {
    path: newPath,
    oldPath,
    status,
    plus,
    minus,
    patch,
    ...(isLfsPointerPatch(patch) ? { isLfsPointer: true } : {}),
  };
}

function reconstructPatchFromWebLines(lines: readonly GitLabWebDiffLine[]): string {
  const out: string[] = [];
  for (const line of lines) {
    const text = typeof line.text === "string" ? line.text : "";
    if (line.type === "match") {
      out.push(text.startsWith("@@") ? text : `@@ ${text} @@`);
    } else if (line.type === "new") {
      out.push(text.startsWith("+") ? text : `+${text}`);
    } else if (line.type === "old") {
      out.push(text.startsWith("-") ? text : `-${text}`);
    } else {
      out.push(text.startsWith(" ") ? text : ` ${text}`);
    }
  }
  return out.join("\n");
}

function mapGitLabWebDiffFile(item: GitLabWebDiffFile): MrFileDiff | null {
  const newPath = item.new_path || item.old_path || "";
  const oldPath = item.old_path || newPath;
  if (!newPath) return null;

  let status: MrFileStatus = "M";
  if (item.new_file) status = "A";
  else if (item.deleted_file) status = "D";
  else if (item.renamed_file || oldPath !== newPath) status = "R";

  const rawBody =
    typeof item.diff === "string" && item.diff.trim()
      ? item.diff
      : reconstructPatchFromWebLines(
          item.diff_lines ?? item.highlighted_diff_lines ?? [],
        );

  const patch = normalizeGitLabPatch(rawBody, oldPath, newPath, status);
  const counts = countPatchPlusMinus(patch);
  const plus =
    typeof item.added_lines === "number" ? item.added_lines : counts.plus;
  const minus =
    typeof item.removed_lines === "number" ? item.removed_lines : counts.minus;

  return {
    path: newPath,
    oldPath,
    status,
    plus,
    minus,
    patch,
    ...(isLfsPointerPatch(patch) ? { isLfsPointer: true } : {}),
  };
}

/**
 * Fetch GitLab MR metadata (title, webUrl, base/head SHAs and branch refs).
 */
export async function fetchGitLabMrMetadata(
  parsed: ParsedMrUrl,
  auth: ResolvedHostAuth,
  options?: GitLabProviderOptions,
): Promise<GitLabMrMetadata> {
  const encProject = encodeURIComponent(parsed.projectPath);
  const mrApiUrl = `${parsed.origin}/api/v4/projects/${encProject}/merge_requests/${parsed.iid}`;
  const res = await fetchGitLabWithAuth(mrApiUrl, parsed, auth, {
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });

  if (!res.ok) {
    if (
      res.status === 404 &&
      (auth.method === "none" || auth.method === "browser-cookies")
    ) {
      throw new MrAuthRequiredError({
        host: parsed.host,
        platform: "gitlab",
        loginUrl: parsed.loginUrl,
        canonicalUrl: parsed.canonicalUrl,
        status: 404,
        reason:
          "GitLab MR returned 404 (private repository or expired session; authentication required)",
      });
    }
    throw new Error(
      `GitLab MR metadata request failed (${res.status}) for ${parsed.canonicalUrl}`,
    );
  }

  const data = (await res.json()) as {
    title?: string;
    web_url?: string;
    sha?: string;
    source_branch?: string;
    target_branch?: string;
    diff_refs?: {
      base_sha?: string;
      start_sha?: string;
      head_sha?: string;
    };
  };

  let baseSha = data.diff_refs?.base_sha || data.diff_refs?.start_sha || "";
  let headSha = data.diff_refs?.head_sha || data.sha || "";

  if (!baseSha || !headSha) {
    const versionsUrl = `${parsed.origin}/api/v4/projects/${encProject}/merge_requests/${parsed.iid}/versions`;
    const verRes = await fetchGitLabWithAuth(versionsUrl, parsed, auth, {
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
    });
    if (verRes.ok) {
      const versions = (await verRes.json()) as Array<{
        base_commit_sha?: string;
        start_commit_sha?: string;
        head_commit_sha?: string;
      }>;
      if (Array.isArray(versions) && versions.length > 0) {
        baseSha = baseSha || versions[0].base_commit_sha || versions[0].start_commit_sha || "";
        headSha = headSha || versions[0].head_commit_sha || "";
      }
    }
  }

  return {
    title: data.title?.trim() || `MR !${parsed.iid}`,
    webUrl: data.web_url?.trim() || parsed.canonicalUrl,
    base: {
      sha: baseSha,
      ...(data.target_branch ? { ref: data.target_branch } : {}),
    },
    head: {
      sha: headSha,
      ...(data.source_branch ? { ref: data.source_branch } : {}),
    },
  };
}

/**
 * Fetch GitLab MR file diffs via:
 * 1) paginated `/diffs?per_page=100`
 * 2) fallback `/changes`
 * 3) fallback web `diffs_metadata.json` / `diffs_batch.json` when using browser cookies.
 */
export async function fetchGitLabRemoteDiffs(
  parsed: ParsedMrUrl,
  auth: ResolvedHostAuth,
  options?: GitLabRemoteDiffsOptions,
): Promise<MrFileDiff[]> {
  const encProject = encodeURIComponent(parsed.projectPath);
  const perPage = 100;
  const maxPages = 100;

  // 1) Paginated /diffs
  let page = 1;
  const diffFiles: MrFileDiff[] = [];
  let diffsEndpointFailed = false;

  while (page <= maxPages) {
    checkAborted(options?.signal);
    const url = `${parsed.origin}/api/v4/projects/${encProject}/merge_requests/${parsed.iid}/diffs?per_page=${perPage}&page=${page}`;
    const res = await fetchGitLabWithAuth(url, parsed, auth, {
      fetchImpl: options?.fetchImpl,
      signal: options?.signal,
    });
    if (!res.ok) {
      if (page === 1) {
        diffsEndpointFailed = true;
        break;
      }
      throw new Error(
        `GitLab MR diffs page ${page} failed (${res.status}) for ${parsed.canonicalUrl}`,
      );
    }

    const items = (await res.json()) as GitLabApiDiffItem[];
    if (!Array.isArray(items)) {
      if (page === 1) {
        diffsEndpointFailed = true;
      }
      break;
    }

    const pageFiles: MrFileDiff[] = [];
    for (const item of items) {
      const mapped = mapGitLabApiDiffItem(item);
      if (mapped) {
        diffFiles.push(mapped);
        pageFiles.push(mapped);
      }
    }

    const rawTotal = res.headers.get("x-total")?.trim();
    const parsedTotal = rawTotal ? Number.parseInt(rawTotal, 10) : Number.NaN;
    const totalCount = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined;
    if (pageFiles.length > 0) {
      options?.onFilesPage?.(pageFiles, {
        loadedCount: diffFiles.length,
        ...(totalCount !== undefined ? { totalCount } : {}),
      });
    }

    const nextPageHeader = res.headers.get("x-next-page")?.trim() ?? "";
    if (nextPageHeader) {
      const nextPage = Number.parseInt(nextPageHeader, 10);
      if (Number.isFinite(nextPage) && nextPage > page) {
        page = nextPage;
        continue;
      }
      break;
    }
    if (items.length < perPage) {
      break;
    }
    page += 1;
  }

  if (!diffsEndpointFailed) {
    return diffFiles;
  }

  // 2) Fallback /changes
  checkAborted(options?.signal);
  const changesUrl = `${parsed.origin}/api/v4/projects/${encProject}/merge_requests/${parsed.iid}/changes`;
  const changesRes = await fetchGitLabWithAuth(changesUrl, parsed, auth, {
    fetchImpl: options?.fetchImpl,
    signal: options?.signal,
  });
  if (changesRes.ok) {
    const data = (await changesRes.json()) as { changes?: GitLabApiDiffItem[] };
    if (Array.isArray(data.changes)) {
      const mappedFiles = data.changes
        .map(mapGitLabApiDiffItem)
        .filter((f): f is MrFileDiff => f !== null);
      if (mappedFiles.length > 0) {
        options?.onFilesPage?.(mappedFiles, {
          loadedCount: mappedFiles.length,
          totalCount: mappedFiles.length,
        });
      }
      return mappedFiles;
    }
  }

  // 3) Fallback web diffs_metadata.json / diffs_batch.json when using browser cookies
  if (auth.cookies?.length) {
    checkAborted(options?.signal);
    const metaUrl = `${parsed.canonicalUrl}/diffs_metadata.json`;
    const metaRes = await fetchGitLabWithAuth(metaUrl, parsed, auth, {
      fetchImpl: options?.fetchImpl,
      forceCookie: true,
      signal: options?.signal,
    });

    const webFiles: MrFileDiff[] = [];
    const seenPaths = new Set<string>();

    if (metaRes.ok) {
      const meta = (await metaRes.json()) as { diff_files?: GitLabWebDiffFile[] };
      if (Array.isArray(meta.diff_files)) {
        // diffs_metadata.json may have file list without full diff lines; load batches
      }
    }

    let batchPage = 0;
    const maxBatchPages = 100;
    while (batchPage < maxBatchPages) {
      checkAborted(options?.signal);
      const batchUrl = `${parsed.canonicalUrl}/diffs_batch.json?page=${batchPage}&per_page=20`;
      const batchRes = await fetchGitLabWithAuth(batchUrl, parsed, auth, {
        fetchImpl: options?.fetchImpl,
        forceCookie: true,
        signal: options?.signal,
      });
      if (!batchRes.ok) {
        if (batchPage === 0) break;
        throw new Error(
          `GitLab web diffs_batch.json page ${batchPage} failed (${batchRes.status})`,
        );
      }
      const batchData = (await batchRes.json()) as {
        diff_files?: GitLabWebDiffFile[];
        pagination?: { total_pages?: number };
      };
      const items = Array.isArray(batchData.diff_files) ? batchData.diff_files : [];
      if (items.length === 0) break;

      const pageFiles: MrFileDiff[] = [];
      for (const item of items) {
        const mapped = mapGitLabWebDiffFile(item);
        if (mapped && !seenPaths.has(mapped.path)) {
          seenPaths.add(mapped.path);
          webFiles.push(mapped);
          pageFiles.push(mapped);
        }
      }
      if (pageFiles.length > 0) {
        options?.onFilesPage?.(pageFiles, {
          loadedCount: webFiles.length,
        });
      }

      batchPage += 1;
      const totalPages = batchData.pagination?.total_pages;
      if (typeof totalPages === "number" && batchPage >= totalPages) {
        break;
      }
    }

    if (webFiles.length > 0) {
      return webFiles;
    }
  }

  throw new Error(
    `Failed to fetch GitLab MR diffs (${changesRes.status}) for ${parsed.canonicalUrl}`,
  );
}

export interface FetchGitLabRawFileParams {
  origin: string;
  host: string;
  projectPath: string;
  canonicalUrl?: string;
  loginUrl?: string;
  sha: string;
  filePath: string;
  auth: ResolvedHostAuth;
  lfs?: boolean;
  fetchImpl?: typeof fetch;
}

/**
 * Fetch raw blob bytes from GitLab repository files API (with `&lfs=true` when requested).
 */
export async function fetchGitLabRawFile(
  params: FetchGitLabRawFileParams,
): Promise<Buffer> {
  const encProject = encodeURIComponent(params.projectPath);
  const encFile = encodeURIComponent(params.filePath);
  const rawUrl = `${params.origin}/api/v4/projects/${encProject}/repository/files/${encFile}/raw?ref=${encodeURIComponent(params.sha)}${
    params.lfs ? "&lfs=true" : ""
  }`;

  const res = await fetchGitLabWithAuth(
    rawUrl,
    {
      host: params.host,
      canonicalUrl: params.canonicalUrl ?? `${params.origin}/${params.projectPath}`,
      loginUrl: params.loginUrl ?? `${params.origin}/users/sign_in`,
    },
    params.auth,
    {
      fetchImpl: params.fetchImpl,
      accept: "*/*",
    },
  );

  if (!res.ok) {
    throw new Error(
      `GitLab raw file fetch failed (${res.status}) for "${params.filePath}" at ${params.sha}`,
    );
  }

  return Buffer.from(await res.arrayBuffer());
}
