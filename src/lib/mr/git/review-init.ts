import { hasCustomLfsFilters, safeGitFilterArgs } from "./filter-config.js";
import { runGitAsync, type GitProgress } from "./exec.js";

const MAX_README_BYTES = 128 * 1024;

// Preserve the complete bounded document as untrusted text for the review UI.
export function readmeNotes(file: string, text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= MAX_README_BYTES) return [file + "\n" + text];
  const bounded = new TextDecoder().decode(bytes.subarray(0, MAX_README_BYTES), { stream: true });
  return [file + "\n" + bounded + "\n\n[README truncated at 128 KiB]"];
}

interface LfsAuthentication {
  remoteUrl: string;
  username: string;
  token: string;
}

// Git LFS includes GIT_* environment variables in diagnostic logs. Keep the
// secret in a separate variable and supply it only through the credential pipe.
const LFS_CREDENTIAL_HELPER = `!f() {
  [ "$1" = get ] || return 0
  protocol= host= remote_path=
  while IFS= read -r line && [ -n "$line" ]; do
    case "$line" in
      protocol=*) protocol=\${line#protocol=} ;;
      host=*) host=\${line#host=} ;;
      path=*) remote_path=\${line#path=} ;;
    esac
  done
  [ "$protocol" = https ] && [ "$host" = "$BATON_MR_LFS_HOST" ] || return 0
  case "$remote_path" in
    "$BATON_MR_LFS_PATH"|"$BATON_MR_LFS_PATH.git"|"$BATON_MR_LFS_PATH.git/info/lfs"|"$BATON_MR_LFS_PATH.git/info/lfs/"*) ;;
    *) return 0 ;;
  esac
  printf 'username=%s\\npassword=%s\\n' "$BATON_MR_LFS_USERNAME" "$BATON_MR_LFS_TOKEN"
}; f`;

export async function initializeReviewRepo(
  cwd: string, env: NodeJS.ProcessEnv,
  onStage?: (stage: "readme" | "lfs") => void,
  onProgress?: (progress: GitProgress) => void,
  auth?: LfsAuthentication,
): Promise<string[]> {
  const filterArgs = safeGitFilterArgs(cwd, env);
  const run = (args: string[], commandEnv = env, applyFilters = true) => runGitAsync(applyFilters ? [...filterArgs, ...args] : args, {
    cwd, env: { ...commandEnv, GIT_SSH_COMMAND: "ssh -o BatchMode=yes", LC_ALL: "C", GIT_LFS_FORCE_PROGRESS: "1" },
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
    if (!hasCustomLfsFilters(cwd, env) &&
        (await run(["lfs", "install", "--local", "--skip-repo"], env, false)).status !== 0) {
      throw new Error("Git LFS initialization failed");
    }
    let pullArgs = ["lfs", "pull", "origin"];
    let pullEnv = env;
    if (auth && !/[\r\n\0]/.test(auth.token)) {
      const origin = await run(["remote", "get-url", "origin"]);
      const repoUrl = auth.remoteUrl.replace(/\.git$/, "");
      if (origin.status === 0 && [repoUrl, `${repoUrl}.git`].includes(origin.stdout.trim())) {
        const endpoint = `${repoUrl}.git/info/lfs`;
        const parsed = new URL(repoUrl);
        // Keep repository-supplied endpoint overrides away from the MR token.
        // Reset inherited helpers to prevent recording the token in credential stores.
        pullArgs = [
          "-c", `lfs.url=${endpoint}`,
          "-c", `remote.origin.lfsurl=${endpoint}`,
          "-c", "credential.helper=",
          "-c", "credential.useHttpPath=true",
          "-c", `credential.${repoUrl}.helper=${LFS_CREDENTIAL_HELPER}`,
          "-c", `credential.${repoUrl}.git.helper=${LFS_CREDENTIAL_HELPER}`,
          ...pullArgs,
        ];
        pullEnv = {
          ...env,
          BATON_MR_LFS_HOST: parsed.host,
          BATON_MR_LFS_PATH: parsed.pathname.slice(1),
          BATON_MR_LFS_USERNAME: auth.username,
          BATON_MR_LFS_TOKEN: auth.token,
          GIT_TRACE: "0", GIT_TRANSFER_TRACE: "0", GIT_CURL_VERBOSE: "0",
          GIT_TRACE_CURL: "0", GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0",
        };
      }
    }
    if ((await run(pullArgs, pullEnv)).status !== 0) {
      throw new Error("Git LFS download failed");
    }
  }
  return notes;
}
