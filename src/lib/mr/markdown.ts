import path from "node:path";
import { writeFileAtomicSync } from "../fs-utils.js";
import { mrReviewsDir } from "../paths.js";
import type { MrPlatform, MrReviewComment } from "./types.js";

export type MrMarkdownTarget =
  | string
  | {
      homeDir?: string;
      env?: NodeJS.ProcessEnv;
    };

export interface MrReviewMarkdownPathInput {
  host: string;
  projectPath: string;
  iid: number | string;
  platform: MrPlatform;
}

export interface MrReviewMarkdownMeta extends MrReviewMarkdownPathInput {
  canonicalUrl: string;
  title?: string;
  webUrl?: string;
  baseSha?: string;
  headSha?: string;
  generatedAt?: number;
}

function resolveReviewsDir(target?: MrMarkdownTarget): string {
  if (typeof target === "string") {
    return mrReviewsDir(target);
  }
  if (target?.homeDir) {
    return mrReviewsDir(target.homeDir);
  }
  return mrReviewsDir({ env: target?.env });
}

export function sanitizeMarkdownSegment(
  raw: string,
  fallback: string,
  maxLength: number,
): string {
  let cleaned = String(raw || "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/\.\.+/g, ".")
    .replace(/-+/g, "-")
    .replace(/^[.-]+|[.-]+$/g, "");

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[.-]+$/g, "");
  }

  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }

  return cleaned;
}

export function getMrReviewMarkdownPath(
  input: MrReviewMarkdownPathInput,
  target?: MrMarkdownTarget,
): string {
  const dir = path.resolve(resolveReviewsDir(target));
  const safeHost = sanitizeMarkdownSegment(input.host, "host", 60);
  const safeProject = sanitizeMarkdownSegment(input.projectPath, "project", 100);
  const safeIid = sanitizeMarkdownSegment(String(input.iid), "0", 24);
  const kindTag = input.platform === "github" ? "pr" : "mr";
  const filename = `${safeHost}-${safeProject}-${kindTag}-${safeIid}.md`;
  const resolved = path.resolve(dir, filename);
  if (path.dirname(resolved) !== dir || path.basename(resolved) !== filename) {
    throw new Error(`Unsafe markdown review filename "${filename}"`);
  }
  return resolved;
}

function inferCodeFenceLang(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase().slice(1);
  const map: Record<string, string> = {
    ts: "ts",
    tsx: "tsx",
    js: "js",
    jsx: "jsx",
    mjs: "js",
    cjs: "js",
    py: "python",
    go: "go",
    rs: "rust",
    rb: "ruby",
    java: "java",
    kt: "kotlin",
    swift: "swift",
    c: "c",
    cc: "cpp",
    cpp: "cpp",
    h: "c",
    hpp: "cpp",
    cs: "csharp",
    sh: "bash",
    bash: "bash",
    zsh: "bash",
    json: "json",
    yaml: "yaml",
    yml: "yaml",
    toml: "toml",
    css: "css",
    scss: "scss",
    html: "html",
    xml: "xml",
    sql: "sql",
    md: "markdown",
  };
  return map[ext] ?? "";
}

function safeCodeFence(content: string): string {
  let maxRun = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  return "`".repeat(maxRun + 1);
}

function formatCommentLocation(comment: MrReviewComment): string {
  if (comment.side === "file") {
    return "File-level";
  }
  const parts: string[] = [];
  if (comment.side === "old" && comment.oldLine !== undefined) {
    parts.push(`Old line ${comment.oldLine}`);
  } else if (comment.side === "new" && comment.newLine !== undefined) {
    parts.push(`New line ${comment.newLine}`);
  } else if (comment.newLine !== undefined) {
    parts.push(`Line ${comment.newLine}`);
  } else if (comment.oldLine !== undefined) {
    parts.push(`Old line ${comment.oldLine}`);
  }
  if (comment.hunkIndex !== undefined) {
    parts.push(`Hunk #${comment.hunkIndex}`);
  }
  return parts.length > 0 ? parts.join(" · ") : "File-level";
}

export function renderMrReviewMarkdown(
  meta: MrReviewMarkdownMeta,
  comments: readonly MrReviewComment[],
): string {
  const platformLabel = meta.platform === "github" ? "GitHub PR" : "GitLab MR";
  const title = (meta.title || `${platformLabel} #${meta.iid}`).trim();
  const url = (meta.webUrl || meta.canonicalUrl).trim();
  const generatedIso = new Date(meta.generatedAt ?? Date.now()).toISOString();

  const lines: string[] = [
    `# Code Review Comments — ${title}`,
    "",
    `- **URL**: ${url}`,
    `- **Platform**: ${platformLabel} #${meta.iid}`,
    `- **Repository**: ${meta.host}/${meta.projectPath}`,
  ];

  if (meta.baseSha) {
    lines.push(`- **Base SHA**: \`${meta.baseSha}\``);
  }
  if (meta.headSha) {
    lines.push(`- **Head SHA**: \`${meta.headSha}\``);
  }
  lines.push(`- **Generated**: ${generatedIso}`);
  lines.push(`- **Total Comments**: ${comments.length}`);
  lines.push("");
  lines.push(
    "> Agent instructions: Read each review comment below in order, inspect the referenced file and line/hunk context in the workspace, apply clean minimal fixes, and run relevant checks.",
  );
  lines.push("");

  if (comments.length === 0) {
    lines.push("_No review comments recorded yet._");
    lines.push("");
    return lines.join("\n");
  }

  const byFile = new Map<string, MrReviewComment[]>();
  for (const comment of comments) {
    const group = byFile.get(comment.path);
    if (group) {
      group.push(comment);
    } else {
      byFile.set(comment.path, [comment]);
    }
  }

  const sortedPaths = Array.from(byFile.keys()).sort((a, b) => a.localeCompare(b));
  for (const filePath of sortedPaths) {
    const fileComments = byFile.get(filePath)!;
    lines.push(`## \`${filePath}\``);
    lines.push("");

    fileComments.forEach((comment, idx) => {
      const location = formatCommentLocation(comment);
      lines.push(`### ${idx + 1}. ${location}`);
      lines.push(`- **Comment ID**: \`${comment.id}\``);
      lines.push(`- **Location**: ${location}`);
      if (comment.risk) {
        lines.push(`- **Risk**: \`${comment.risk}\``);
      }
      if (comment.sourceEngine) {
        const modelSuffix = comment.sourceModel ? ` (${comment.sourceModel})` : "";
        lines.push(`- **Adopted From**: ${comment.sourceEngine}${modelSuffix}`);
      }
      lines.push("");

      if (comment.codeSnippet !== undefined && comment.codeSnippet.length > 0) {
        const fence = safeCodeFence(comment.codeSnippet);
        const lang = inferCodeFenceLang(filePath);
        lines.push(`${fence}${lang}`);
        lines.push(comment.codeSnippet);
        lines.push(fence);
        lines.push("");
      }

      lines.push("**Comment / Fix Instruction:**");
      lines.push("");
      lines.push(comment.body.trim());
      lines.push("");
    });
  }

  return lines.join("\n");
}

export function syncMrReviewMarkdown(
  meta: MrReviewMarkdownMeta,
  comments: readonly MrReviewComment[],
  target?: MrMarkdownTarget,
): string {
  const filePath = getMrReviewMarkdownPath(meta, target);
  const content = renderMrReviewMarkdown(meta, comments);
  writeFileAtomicSync(filePath, content, { dirMode: 0o700, fileMode: 0o600 });
  return filePath;
}
