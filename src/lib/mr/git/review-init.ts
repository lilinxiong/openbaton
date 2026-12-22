import { runGitAsync, type GitProgress } from "./exec.js";

const MAX_README_BYTES = 128 * 1024;

// Preserve the complete bounded document as untrusted text for the review UI.
export function readmeNotes(file: string, text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= MAX_README_BYTES) return [file + "\n" + text];
  const bounded = new TextDecoder().decode(bytes.subarray(0, MAX_README_BYTES), { stream: true });
  return [file + "\n" + bounded + "\n\n[README truncated at 128 KiB]"];
}

export async function initializeReviewRepo(
  cwd: string, env: NodeJS.ProcessEnv,
  onStage?: (stage: "readme" | "lfs") => void,
  onProgress?: (progress: GitProgress) => void,
): Promise<string[]> {
  const run = (args: string[]) => runGitAsync(args, {
    cwd, env: { ...env, GIT_SSH_COMMAND: "ssh -o BatchMode=yes", LC_ALL: "C", GIT_LFS_FORCE_PROGRESS: "1" },
    timeoutMs: 15 * 60_000,
    onProgress,
  });
  onStage?.("readme");
  const notes: string[] = [];
  const tree = await run(["ls-tree", "--name-only", "HEAD"]);
  const readme = tree.stdout.split("\n").find(name => /^readme(?:\.(?:md|rst|txt))?$/i.test(name));
  if (readme) {
    const doc = await run(["show", "HEAD:" + readme]);
    if (doc.status === 0) notes.push(...readmeNotes(readme, doc.stdout));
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
