import { isRecord } from "../../types.js";
import { parseMrUrl } from "../mr/url.js";

export interface ReviewTraceScope {
  path?: string;
  count?: number;
  batch?: number;
  batches?: number;
}

export function reviewRef(url: unknown): string | undefined {
  if (typeof url !== "string") return;
  try {
    const { projectPath, platform, iid } = parseMrUrl(url);
    const repo = projectPath.split("/").pop();
    if (repo && /^[\p{L}\p{N}_.-]+$/u.test(repo)) {
      return repo.slice(0, 32) + (platform === "github" ? "#" : "!") + iid;
    }
  } catch { /* Never expose an unrecognized URL. */ }
}

// Older traces only carry the serialized MR request. Accept known envelopes
// and project just file labels and the MR reference, never arbitrary text.
function legacyScope(prompt: unknown) {
  if (typeof prompt !== "string" || prompt.length > 4 * 1024 * 1024 || !prompt.startsWith("{")) return;
  try {
    const value: unknown = JSON.parse(prompt);
    if (!isRecord(value)) return;
    if (Array.isArray(value.hunks)) return { path: value.path, count: 1 };
    if (!Array.isArray(value.files) || !isRecord(value.files[0])) return;
    const file = value.files[0];
    if (!("status" in file || "fileId" in file || "diffSnippet" in file || "annotatedDiff" in file ||
      "segmentId" in file || reviewRef(value.canonicalUrl))) return;
    return { path: file.path, count: value.files.length, ref: reviewRef(value.canonicalUrl) };
  } catch { return; }
}

export function reviewTitle(data: Record<string, unknown>): string | undefined {
  if (!["review", "synthesis", "prefilter", "planner", "reconcile"].includes(String(data.stage))) return;
  const scope = isRecord(data.reviewScope) ? data.reviewScope : undefined;
  const legacy = scope ? undefined : legacyScope(data.prompt);
  const ref = typeof data.reviewRef === "string" ? data.reviewRef : legacy?.ref;
  const path = scope?.path ?? legacy?.path;
  const count = scope?.count ?? legacy?.count ?? data.totalFiles;
  const name = typeof path === "string" ? path.split(/[\\/]/).pop() : undefined;
  const parts: string[] = [];
  if (ref && /^[\p{L}\p{N}_.-]{1,32}[#!]\d+$/u.test(ref)) parts.push(ref);
  if (name && /^[\p{L}\p{N}_.@+()\[\]-]+$/u.test(name) && !name.includes("[REDACTED]")) {
    const short = name.length > 48 ? "…" + name.slice(-47) : name;
    parts.push(short + (typeof count === "number" && count > 1 ? " +" + (count - 1) : ""));
  }
  const { batch, batches } = scope ?? {};
  if (typeof batch === "number" && typeof batches === "number" && batches > 1) parts.push(batch + "/" + batches);
  return parts.join(" · ") || undefined;
}
