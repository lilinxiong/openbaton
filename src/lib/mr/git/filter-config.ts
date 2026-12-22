import { runGit } from "./exec.js";

export const NO_GIT_CREDENTIAL_ARGS = ["-c", "credential.helper=", "-c", "core.askpass=", "-c", "credential.interactive=never"];

/** No checkout-controlled helper should receive interactive credentials. */
export function nonInteractiveGitEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = { ...(env ?? process.env), SSH_ASKPASS_REQUIRE: "never" };
  delete safe.GIT_ASKPASS;
  delete safe.SSH_ASKPASS;
  return safe;
}

/** Resolve effective filter names without reading the worktree or running filters. */
export function safeGitFilterArgs(repoDir: string, env?: NodeJS.ProcessEnv): string[] {
  const config = runGit(["-C", repoDir, "config", "--includes", "--null", "--name-only", "--list"], {
    env, timeoutMs: 5_000,
  });
  if (config.status !== 0) throw new Error("Cannot safely read the local Git filter configuration");
  const keys = config.stdout.split("\0").filter(Boolean);
  if (keys.some(key => /^includeif\.onbranch:/i.test(key))) {
    throw new Error("Branch-dependent Git config includes prevent safe automatic preparation; adjust the include or prepare the checkout manually");
  }
  if (keys.some(key => /^lfs\.(?:extension\.|customtransfer\.|standalonetransferagent$)/i.test(key))) {
    throw new Error("Custom Git LFS extensions or transfers prevent safe automatic preparation; prepare the checkout manually");
  }
  const drivers = new Set<string>();
  for (const key of keys) {
    const match = /^filter\.([\s\S]+)\.(?:clean|smudge|process|required)$/i.exec(key);
    if (match && match[1] !== "lfs") drivers.add(match[1]);
  }
  const args: string[] = [];
  for (const key of new Set(keys.filter(key => /^credential\.[\s\S]+\.helper$/i.test(key)))) {
    args.push("-c", `${key}=`);
  }
  args.push(...NO_GIT_CREDENTIAL_ARGS);
  for (const driver of drivers) {
    args.push("-c", `filter.${driver}.clean=`, "-c", `filter.${driver}.smudge=`,
      "-c", `filter.${driver}.process=`, "-c", `filter.${driver}.required=false`);
  }
  // The known LFS commands safely recognize hydrated files during status.
  // Skip downloading during checkout; the explicit LFS initialization follows.
  args.push("-c", "filter.lfs.clean=git-lfs clean -- %f",
    "-c", "filter.lfs.smudge=git-lfs smudge --skip -- %f",
    "-c", "filter.lfs.process=git-lfs filter-process --skip",
    "-c", "filter.lfs.required=true");
  return args;
}

/** Normal LFS installation is useful for fresh clones, but do not change custom filters. */
export function hasCustomLfsFilters(repoDir: string, env?: NodeJS.ProcessEnv): boolean {
  const config = runGit(["-C", repoDir, "config", "--includes", "--null", "--get-regexp", "^filter\\.lfs\\.(clean|smudge|process|required)$"], {
    env, timeoutMs: 5_000,
  });
  if (config.status === 1) return false; // No matching configuration.
  if (config.status !== 0) throw new Error("Cannot safely read the local Git LFS filter configuration");
  const standard = new Set([
    "filter.lfs.clean\ngit-lfs clean -- %f",
    "filter.lfs.smudge\ngit-lfs smudge -- %f",
    "filter.lfs.smudge\ngit-lfs smudge --skip -- %f",
    "filter.lfs.process\ngit-lfs filter-process",
    "filter.lfs.process\ngit-lfs filter-process --skip",
    "filter.lfs.required\ntrue",
  ]);
  return config.stdout.split("\0").filter(Boolean).some(entry => !standard.has(entry));
}
