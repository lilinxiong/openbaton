import MarkdownIt from "markdown-it";
import { runGitAsync, type GitProgress } from "./exec.js";

// Treat repository documentation as untrusted text, never as shell input.
export function setupNotes(file: string, text: string): string[] {
  const tokens = new MarkdownIt({ html: false }).parse(text.slice(0, 128_000), {});
  const headings = tokens.flatMap((token, index) => {
    if (token.type !== "heading_open" || !token.map || token.level !== 0) return [];
    return [{ line: token.map[0], level: Number(token.tag.slice(1)), title: tokens[index + 1]?.content ?? "" }];
  });
  const start = headings.find(h =>
    /\b(?:init(?:ialization)?|setup|set up|getting started|quick start|install(?:ation)?|bootstrap)\b|初始化|快速开始|环境搭建|环境配置|安装/i.test(h.title));
  if (!start) return [];
  const end = headings.find(h => h.line > start.line && h.level <= start.level);
  const section = text.split(/\r\n?|\n/).slice(start.line, end?.line).join("\n").trim();
  return [file + "\n" + section.slice(0, 1800)];
}

export async function initializeReviewRepo(
  cwd: string, env?: NodeJS.ProcessEnv,
  onStage?: (stage: "readme" | "lfs") => void,
  onProgress?: (progress: GitProgress) => void,
): Promise<string[]> {
  const run = (args: string[]) => runGitAsync(args, {
    cwd, env: { ...(env ?? process.env), GIT_SSH_COMMAND: "ssh -o BatchMode=yes", LC_ALL: "C", GIT_LFS_FORCE_PROGRESS: "1" },
    timeoutMs: 15 * 60_000,
    onProgress,
  });
  onStage?.("readme");
  const notes: string[] = [];
  const tree = await run(["ls-tree", "--name-only", "HEAD"]);
  const readme = tree.stdout.split("\n").find(name => /^readme(?:\.(?:md|rst|txt))?$/i.test(name));
  if (readme) {
    const doc = await run(["show", "HEAD:" + readme]);
    if (doc.status === 0) notes.push(...setupNotes(readme, doc.stdout));
  }
  const lfs = await run(["grep", "-q", "-E", "filter=lfs([[:space:]]|$)", "HEAD", "--", ".gitattributes", ":(glob)**/.gitattributes"]);
  if (lfs.status === 0) {
    onStage?.("lfs");
    for (const args of [["lfs", "install", "--local", "--skip-repo"], ["lfs", "pull", "origin"]]) {
      if ((await run(args)).status !== 0) {
        notes.push("⚠ git " + args.join(" ") + " failed");
        break;
      }
    }
  }
  return notes;
}
