import { runGitAsync } from "./exec.js";

// Treat repository documentation as untrusted text, never as shell input.
export function setupNotes(file: string, text: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line =>
    /^#{1,6}\s+.*(?:\b(?:init(?:ialization)?|setup|set up|getting started|quick start|install(?:ation)?|bootstrap)\b|初始化|快速开始|环境搭建|环境配置|安装)/i.test(line));
  if (start < 0) return [];
  const level = lines[start].match(/^#+/)![0].length;
  const end = lines.findIndex((line, i) => i > start && (line.match(/^#+(?=\s)/)?.[0].length ?? Infinity) <= level);
  return [file + "\n" + lines.slice(start, end < 0 ? undefined : end).join("\n").trim().slice(0, 1800)];
}

export async function initializeReviewRepo(cwd: string, env?: NodeJS.ProcessEnv): Promise<string[]> {
  const run = (args: string[]) => runGitAsync(args, {
    cwd, env: { ...(env ?? process.env), GIT_SSH_COMMAND: "ssh -o BatchMode=yes" },
    timeoutMs: 15 * 60_000,
  });
  const notes: string[] = [];
  const tree = await run(["ls-tree", "--name-only", "HEAD"]);
  const readme = tree.stdout.split("\n").find(name => /^readme(?:\.(?:md|rst|txt))?$/i.test(name));
  if (readme) {
    const doc = await run(["show", "HEAD:" + readme]);
    if (doc.status === 0) notes.push(...setupNotes(readme, doc.stdout));
  }
  const lfs = await run(["grep", "-q", "-E", "filter=lfs([[:space:]]|$)", "HEAD", "--", ".gitattributes", ":(glob)**/.gitattributes"]);
  if (lfs.status === 0) {
    for (const args of [["lfs", "install", "--local", "--skip-repo"], ["lfs", "pull", "origin"]]) {
      if ((await run(args)).status !== 0) {
        notes.push("⚠ git " + args.join(" ") + " failed");
        break;
      }
    }
  }
  return notes;
}
