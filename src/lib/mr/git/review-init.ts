import path from "node:path";
import { fileURLToPath } from "node:url";
import { hasCustomLfsFilters, NO_GIT_CREDENTIAL_ARGS, nonInteractiveGitEnv, safeGitFilterArgs } from "./filter-config.js";
import { runGitAsync, type GitProgress } from "./exec.js";

const MAX_README_BYTES = 128 * 1024;

// Preserve the complete bounded document as untrusted text for the review UI.
export function readmeNotes(file: string, text: string): string[] {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= MAX_README_BYTES) return [file + "\n" + text];
  const bounded = new TextDecoder().decode(bytes.subarray(0, MAX_README_BYTES), { stream: true });
  return [file + "\n" + bounded + "\n\n[README truncated at 128 KiB]"];
}

interface ReviewRepoSource {
  remoteUrl: string;
  username: string;
  token?: string;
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

type LfsTransport = "https" | "ssh" | "local";

function localEndpoint(origin: string): boolean {
  if (path.isAbsolute(origin)) return true;
  try {
    const url = new URL(origin);
    return url.protocol === "file:" && !url.username && !url.password && !url.search && !url.hash && path.isAbsolute(fileURLToPath(url));
  } catch { return false; }
}

function projectTransport(origin: string, source: ReviewRepoSource): LfsTransport | null {
  const expected = new URL(source.remoteUrl);
  const project = expected.pathname.replace(/^\//, "").replace(/\.git$/, "");
  const matchesProject = (value: string) => value.replace(/^\//, "").replace(/\.git$/, "") === project;
  if (!origin.includes("://")) {
    const scp = /^(?:([a-zA-Z0-9_][a-zA-Z0-9._-]*)@)?([a-zA-Z0-9][a-zA-Z0-9.-]*):([^\s]+)$/.exec(origin);
    return scp && scp[2].toLowerCase() === expected.hostname && matchesProject(scp[3]) ? "ssh" : null;
  }
  try {
    const url = new URL(origin);
    if (url.hostname !== expected.hostname || url.password || url.search || url.hash || !matchesProject(url.pathname)) return null;
    if (url.protocol === "https:" && url.host === expected.host && !url.username) return "https";
    if (url.protocol === "ssh:" && (!url.username || /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(url.username))) {
      const raw = /^ssh:\/\/[^/]+(\/[^?#]*)$/i.exec(origin);
      if (raw && matchesProject(raw[1])) return "ssh";
    }
  } catch { /* malformed transport */ }
  return null;
}

function lfsEndpointArgs(endpoint: string): string[] {
  return ["-c", `lfs.url=${endpoint}`, "-c", `remote.origin.lfsurl=${endpoint}`,
    "-c", "remote.lfsdefault=origin", "-c", "lfs.remote.autodetect=false", "-c", "lfs.remote.searchall=false",
    "-c", "lfs.gitprotocol=https", "-c", "lfs.skipdownloaderrors=false", "-c", "lfs.fetchinclude=", "-c", "lfs.fetchexclude="];
}

export async function initializeReviewRepo(
  cwd: string, env: NodeJS.ProcessEnv,
  onStage?: (stage: "readme" | "lfs") => void,
  onProgress?: (progress: GitProgress) => void,
  source?: ReviewRepoSource,
): Promise<string[]> {
  const filterArgs = safeGitFilterArgs(cwd, env);
  const run = (args: string[], commandEnv = env, applyFilters = true) => runGitAsync([...(applyFilters ? filterArgs : NO_GIT_CREDENTIAL_ARGS), ...args], {
    cwd, env: { ...nonInteractiveGitEnv(commandEnv), GIT_SSH_COMMAND: "ssh -o BatchMode=yes", LC_ALL: "C", GIT_LFS_FORCE_PROGRESS: "1" },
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
    const originResult = await run(["remote", "get-url", "origin"]);
    if (originResult.status !== 0) throw new Error("Git LFS origin is unavailable");
    const origin = originResult.stdout.trim();
    let transport = source ? projectTransport(origin, source) : null;
    if (!transport && localEndpoint(origin)) {
      const rawOrigin = await run(["config", "--null", "--get-all", "remote.origin.url"]);
      const rawUrls = rawOrigin.stdout.split("\0").filter(Boolean);
      if (!source || (rawOrigin.status === 0 && rawUrls.length > 0 && rawUrls.every(remote => projectTransport(remote, source)))) {
        transport = "local";
      }
    }
    if (!transport) throw new Error("Git LFS origin does not match the MR project");
    const repoUrl = source?.remoteUrl.replace(/\.git$/, "");
    const pull = async (endpoint: string, useToken = false) => {
      // LFS also applies Git URL aliases. Reject a rewrite of the pinned
      // endpoint before initiating either SSH or HTTPS authentication.
      const rewritten = await run(["ls-remote", "--get-url", endpoint]);
      if (rewritten.status !== 0 || rewritten.stdout.trim() !== endpoint) {
        throw new Error("Git LFS endpoint is redirected by local Git configuration");
      }
      const args = lfsEndpointArgs(endpoint);
      const pullEnv: NodeJS.ProcessEnv = { ...env, GIT_TRACE: "0", GIT_TRANSFER_TRACE: "0", GIT_CURL_VERBOSE: "0",
        GIT_TRACE_CURL: "0", GIT_TRACE2: "0", GIT_TRACE2_EVENT: "0", GIT_TRACE2_PERF: "0" };
      for (const key of ["BATON_MR_LFS_HOST", "BATON_MR_LFS_PATH", "BATON_MR_LFS_USERNAME", "BATON_MR_LFS_TOKEN"]) delete pullEnv[key];
      if (useToken && repoUrl && source?.token && !/[\r\n\0]/.test(source.token)) {
        const parsed = new URL(repoUrl);
        args.push("-c", "credential.useHttpPath=true",
          "-c", `credential.${repoUrl}.helper=${LFS_CREDENTIAL_HELPER}`,
          "-c", `credential.${repoUrl}.git.helper=${LFS_CREDENTIAL_HELPER}`);
        pullEnv.BATON_MR_LFS_HOST = parsed.host;
        pullEnv.BATON_MR_LFS_PATH = parsed.pathname.slice(1);
        pullEnv.BATON_MR_LFS_USERNAME = source.username;
        pullEnv.BATON_MR_LFS_TOKEN = source.token;
      }
      return (await run([...args, "lfs", "pull", "origin"], pullEnv)).status === 0;
    };
    const httpsEndpoint = repoUrl ? `${repoUrl}.git/info/lfs` : "";
    // An explicitly pinned SSH URL preserves git-lfs-authenticate. If the
    // server lacks SSH LFS support, retry only the canonical HTTPS project API.
    let success = await pull(transport === "https" ? httpsEndpoint : origin, transport === "https");
    if (!success && transport === "ssh" && httpsEndpoint) success = await pull(httpsEndpoint, true);
    if (!success) throw new Error("Git LFS download failed");
  }
  return notes;
}
