import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveHostAuth, type ResolvedHostAuth } from "../../mr/auth.js";
import { ensureCommitsInBareRepo } from "../../mr/git-diff.js";
import { parseMrUrl } from "../../mr/url.js";
import { redactProxyCredentials } from "../../proxy.js";
import { GIT_OP_TIMEOUT_MS, WORKTREE_CHECKOUT_TIMEOUT_MS } from "./types.js";
import {
  escapeMinimatchPath,
  mergeCodeRabbitYamlPathFilters,
  normalizeRepoRelativePath,
} from "./yaml-filters.js";

export function isSafeGitShaOrRef(value: string): boolean {
  const trimmed = value.trim();
  return Boolean(trimmed) && !trimmed.startsWith("-") && !/[\s\0]/.test(trimmed);
}

/** Return the exact list of modified/added/deleted paths between `baseSha` and `HEAD`. */
export function listGitDiffPaths(
  cwd: string,
  baseSha: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!isSafeGitShaOrRef(baseSha)) {
    return [];
  }
  const res = runGitOptional(
    ["-C", cwd, "-c", "core.quotepath=false", "diff", "--name-only", baseSha, "HEAD"],
    { env },
  );
  if (!res.ok || !res.stdout) return [];
  return [
    ...new Set(
      res.stdout
        .split(/\r?\n/)
        .map((line) => normalizeRepoRelativePath(line))
        .filter(Boolean),
    ),
  ];
}

function runGitChecked(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): string {
  const res = spawnSync("git", args, {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: options.timeoutMs ?? GIT_OP_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0) {
    const detail = redactProxyCredentials(
      (res.stderr || res.stdout || `git ${args[0]} failed`).trim(),
    );
    throw new Error(detail);
  }
  return (res.stdout || "").trim();
}

function runGitOptional(
  args: string[],
  options: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): { ok: boolean; stdout: string; stderr: string } {
  const res = spawnSync("git", args, {
    cwd: options.cwd,
    env: {
      ...(options.env ?? process.env),
      GIT_TERMINAL_PROMPT: "0",
    },
    encoding: "utf8",
    timeout: options.timeoutMs ?? GIT_OP_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: res.status === 0,
    stdout: (res.stdout || "").trim(),
    stderr: (res.stderr || "").trim(),
  };
}

function scrubBareGitConfig(bareDir: string): void {
  const cfgPath = path.join(bareDir, "config");
  if (!fs.existsSync(cfgPath)) return;
  const raw = fs.readFileSync(cfgPath, "utf8");
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let skipSection = false;

  for (const line of lines) {
    const sectionMatch = /^\s*\[([^\]]+)\]\s*$/.exec(line);
    if (sectionMatch) {
      const header = sectionMatch[1].trim().toLowerCase();
      skipSection =
        header.startsWith("remote ") ||
        header === "remote" ||
        header.startsWith("http") ||
        header.startsWith("https") ||
        header.startsWith("credential") ||
        header.startsWith("url ");
      if (!skipSection) {
        kept.push(line);
      }
      continue;
    }
    if (skipSection) continue;
    if (/^\s*(extraheader|cookiefile|askpass|password|token)\s*=/i.test(line)) {
      continue;
    }
    kept.push(line);
  }

  fs.writeFileSync(cfgPath, `${kept.join("\n").trimEnd()}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

function applyCodeRabbitPathFilters(params: {
  worktreeDir: string;
  originalYaml: string | null;
  isTracked: boolean;
  excludedPaths: readonly string[] | undefined;
  env: NodeJS.ProcessEnv;
  indexExcludedRef: { done: boolean };
}): void {
  const { worktreeDir, originalYaml, isTracked, excludedPaths, env, indexExcludedRef } = params;
  const excludeFilters = [
    ...new Set(
      (excludedPaths ?? [])
        .map((p) => escapeMinimatchPath(p))
        .filter(Boolean),
    ),
  ].map((p) => `!${p}`);

  const yamlFile = path.join(worktreeDir, ".coderabbit.yaml");
  if (excludeFilters.length === 0) {
    if (originalYaml !== null) {
      fs.writeFileSync(yamlFile, originalYaml, { encoding: "utf8", mode: 0o600 });
    } else if (fs.existsSync(yamlFile)) {
      fs.rmSync(yamlFile, { force: true });
    }
    return;
  }

  const nextText = mergeCodeRabbitYamlPathFilters(originalYaml, excludeFilters);
  fs.writeFileSync(yamlFile, nextText, { encoding: "utf8", mode: 0o600 });

  if (indexExcludedRef.done) return;
  indexExcludedRef.done = true;

  if (isTracked) {
    runGitChecked(
      [
        "-C",
        worktreeDir,
        "update-index",
        "--skip-worktree",
        "--assume-unchanged",
        ".coderabbit.yaml",
      ],
      { env },
    );
  } else {
    const rawExcludePath = runGitChecked(
      ["-C", worktreeDir, "rev-parse", "--git-path", "info/exclude"],
      { env },
    );
    const excludeFile = path.isAbsolute(rawExcludePath)
      ? rawExcludePath
      : path.resolve(worktreeDir, rawExcludePath);
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true, mode: 0o700 });
    const prevExclude = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, "utf8") : "";
    const existingLines = new Set(
      prevExclude
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    if (!existingLines.has(".coderabbit.yaml")) {
      const prefix = prevExclude && !prevExclude.endsWith("\n") ? `${prevExclude}\n` : prevExclude;
      fs.writeFileSync(excludeFile, `${prefix}.coderabbit.yaml\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    }
  }
}

function escapeSparseCheckoutPattern(repoRelativePath: string): string {
  const normalized = normalizeRepoRelativePath(repoRelativePath);
  return `/${normalized.replace(/[\\[\]*?#!]/g, "\\$&")}`;
}

function tryDirectCleanAlignedPath(options: {
  repoDir: string;
  baseSha: string;
  headSha: string;
  hasExcludedPaths: boolean;
  forceWorktree: boolean;
  targetPaths?: readonly string[];
  env: NodeJS.ProcessEnv;
}): { cwd: string; safeBase: string } | null {
  if (options.hasExcludedPaths || options.forceWorktree) return null;
  const repoHead = runGitOptional(["-C", options.repoDir, "rev-parse", "HEAD"], {
    env: options.env,
  });
  const targetHead = runGitOptional(
    ["-C", options.repoDir, "rev-parse", `${options.headSha}^{commit}`],
    { env: options.env },
  );
  if (!repoHead.ok || !targetHead.ok || repoHead.stdout !== targetHead.stdout) {
    return null;
  }

  const hasBase = runGitOptional(
    ["-C", options.repoDir, "cat-file", "-e", `${options.baseSha}^{commit}`],
    { env: options.env },
  ).ok;
  if (!hasBase) return null;

  const mergeBase = runGitOptional(
    ["-C", options.repoDir, "merge-base", options.baseSha, options.headSha],
    { env: options.env },
  );
  if (!mergeBase.ok || !mergeBase.stdout) return null;

  const statusRes = runGitOptional(["-C", options.repoDir, "status", "--porcelain"], {
    env: options.env,
  });
  if (!statusRes.ok || statusRes.stdout !== "") return null;

  if (options.targetPaths && options.targetPaths.length > 0) {
    const keepSet = new Set(
      options.targetPaths.map((p) => normalizeRepoRelativePath(p)).filter(Boolean),
    );
    const diffPaths = listGitDiffPaths(options.repoDir, mergeBase.stdout, options.env);
    if (diffPaths.some((p) => !keepSet.has(p))) {
      return null;
    }
  }

  return { cwd: options.repoDir, safeBase: mergeBase.stdout };
}

export interface PreparedCodeRabbitWorkspace {
  reviewCwd: string;
  safeBase: string;
  setExcludedPaths: (excludedPaths: readonly string[]) => void;
  cleanup: () => void;
}

export function prepareCodeRabbitReviewWorkspace(options: {
  repoDir: string;
  canonicalUrl: string;
  baseSha: string;
  headSha: string;
  changedPaths?: readonly string[];
  excludedPaths?: readonly string[];
  targetPaths?: readonly string[];
  forceWorktree?: boolean;
  auth?: ResolvedHostAuth;
  sourceBranch?: string;
  targetBranch?: string;
  env: NodeJS.ProcessEnv;
}): PreparedCodeRabbitWorkspace {
  const { repoDir, baseSha, headSha, env } = options;
  const hasExcludedPaths = (options.excludedPaths ?? []).some(
    (p) => normalizeRepoRelativePath(p).length > 0,
  );
  const directFastPath = tryDirectCleanAlignedPath({
    repoDir,
    baseSha,
    headSha,
    hasExcludedPaths,
    forceWorktree: options.forceWorktree === true,
    targetPaths: options.targetPaths,
    env,
  });

  if (directFastPath) {
    return {
      safeBase: directFastPath.safeBase,
      reviewCwd: directFastPath.cwd,
      setExcludedPaths: (excludedPaths) => {
        if (excludedPaths.some((p) => normalizeRepoRelativePath(p).length > 0)) {
          throw new Error("Cannot inject path filters on direct clean repository fast path");
        }
      },
      cleanup: () => {},
    };
  }

  let tmpBareDir: string | null = null;
  let tmpWorktreeParent: string | null = null;

  const cleanup = () => {
    if (tmpWorktreeParent) {
      try {
        fs.rmSync(tmpWorktreeParent, { recursive: true, force: true });
      } catch {
        // ignore temp worktree cleanup errors
      }
    }
    if (tmpBareDir) {
      try {
        scrubBareGitConfig(tmpBareDir);
      } catch {
        // ignore scrub errors during cleanup
      }
      try {
        fs.rmSync(tmpBareDir, { recursive: true, force: true });
      } catch {
        // ignore temp bare repo cleanup errors
      }
    }
  };

  try {
    const rawCommonDir = runGitChecked(["-C", repoDir, "rev-parse", "--git-common-dir"], {
      env,
    });
    const commonDir = path.resolve(repoDir, rawCommonDir);
    const sourceObjectsDir = path.join(commonDir, "objects");
    if (!fs.existsSync(sourceObjectsDir)) {
      throw new Error(`Unable to locate git objects directory for ${repoDir}`);
    }

    tmpBareDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-bare-"));
    tmpWorktreeParent = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-wt-"));
    if (process.platform !== "win32") {
      fs.chmodSync(tmpBareDir, 0o700);
      fs.chmodSync(tmpWorktreeParent, 0o700);
    }
    const tmpWorktreeDir = path.join(tmpWorktreeParent, "worktree");

    runGitChecked(["init", "--bare", tmpBareDir], { env });
    const altDir = path.join(tmpBareDir, "objects", "info");
    fs.mkdirSync(altDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(altDir, "alternates"), `${sourceObjectsDir}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });

    // Ensure both commits exist in the shared object store; fetch missing commits into tmpBareDir without mutating repoDir
    const hasBaseInBare = runGitOptional(
      ["--git-dir", tmpBareDir, "cat-file", "-e", `${baseSha}^{commit}`],
      { env },
    ).ok;
    const hasHeadInBare = runGitOptional(
      ["--git-dir", tmpBareDir, "cat-file", "-e", `${headSha}^{commit}`],
      { env },
    ).ok;
    if (!hasBaseInBare || !hasHeadInBare) {
      let parsedMr: ReturnType<typeof parseMrUrl> | null = null;
      try {
        parsedMr = parseMrUrl(options.canonicalUrl);
      } catch {
        // Non-standard test URL: fall back to origin fetch without MR ref hints
      }
      const effectiveAuth =
        options.auth ??
        (parsedMr
          ? resolveHostAuth(parsedMr.host, parsedMr.platform, { env })
          : undefined);
      const fallbackRefs = parsedMr
        ? parsedMr.platform === "gitlab"
          ? [`refs/merge-requests/${parsedMr.iid}/head`]
          : [`refs/pull/${parsedMr.iid}/head`]
        : undefined;
      try {
        ensureCommitsInBareRepo({
          bareDir: tmpBareDir,
          sourceRepoDir: repoDir,
          baseSha,
          headSha,
          platform: parsedMr?.platform,
          auth: effectiveAuth,
          fallbackRefs,
          sourceBranch: options.sourceBranch,
          targetBranch: options.targetBranch,
          env,
          timeoutMs: 60_000,
        });
      } finally {
        scrubBareGitConfig(tmpBareDir);
      }
    }

    runGitChecked(["--git-dir", tmpBareDir, "cat-file", "-e", `${baseSha}^{commit}`], {
      env,
    });
    runGitChecked(["--git-dir", tmpBareDir, "cat-file", "-e", `${headSha}^{commit}`], {
      env,
    });

    let safeBase = baseSha;
    let checkoutSha = headSha;
    const mergeBaseRes = runGitOptional(
      ["--git-dir", tmpBareDir, "merge-base", baseSha, headSha],
      { env },
    );
    if (mergeBaseRes.ok && mergeBaseRes.stdout) {
      safeBase = mergeBaseRes.stdout;
    } else {
      const treeSha = runGitChecked(
        ["--git-dir", tmpBareDir, "rev-parse", `${headSha}^{tree}`],
        { env },
      );
      checkoutSha = runGitChecked(
        [
          "--git-dir",
          tmpBareDir,
          "commit-tree",
          treeSha,
          "-p",
          baseSha,
          "-m",
          "baton ephemeral code review snapshot",
        ],
        {
          env: {
            ...env,
            GIT_AUTHOR_NAME: "OpenBaton",
            GIT_AUTHOR_EMAIL: "baton@localhost",
            GIT_COMMITTER_NAME: "OpenBaton",
            GIT_COMMITTER_EMAIL: "baton@localhost",
          },
        },
      );
      safeBase = baseSha;
    }

    scrubBareGitConfig(tmpBareDir);

    const sparseTargets = [
      ...new Set(
        (options.changedPaths ?? [])
          .map((p) => p.trim().replace(/\\/g, "/").replace(/^\/+/, ""))
          .filter(Boolean),
      ),
    ];

    if (sparseTargets.length > 0) {
      runGitChecked(
        [
          "--git-dir",
          tmpBareDir,
          "worktree",
          "add",
          "-q",
          "--no-checkout",
          "--detach",
          tmpWorktreeDir,
          checkoutSha,
        ],
        { env, timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS },
      );
      runGitChecked(["-C", tmpWorktreeDir, "sparse-checkout", "init", "--no-cone"], {
        env,
        timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
      });
      const hasTrackedCoderabbitYaml = runGitOptional(
        ["--git-dir", tmpBareDir, "cat-file", "-e", `${checkoutSha}:.coderabbit.yaml`],
        { env },
      ).ok;
      if (hasTrackedCoderabbitYaml && !sparseTargets.includes(".coderabbit.yaml")) {
        sparseTargets.push(".coderabbit.yaml");
      }
      const rawSparsePath = runGitChecked(
        ["-C", tmpWorktreeDir, "rev-parse", "--git-path", "info/sparse-checkout"],
        { env },
      );
      const sparseFile = path.isAbsolute(rawSparsePath)
        ? rawSparsePath
        : path.resolve(tmpWorktreeDir, rawSparsePath);
      fs.mkdirSync(path.dirname(sparseFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(
        sparseFile,
        `${sparseTargets.map(escapeSparseCheckoutPattern).join("\n")}\n`,
        { encoding: "utf8", mode: 0o600 },
      );
      runGitChecked(["-C", tmpWorktreeDir, "checkout", "-q", checkoutSha], {
        env,
        timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS,
      });
    } else {
      runGitChecked(
        ["--git-dir", tmpBareDir, "worktree", "add", "-q", "--detach", tmpWorktreeDir, checkoutSha],
        { env, timeoutMs: WORKTREE_CHECKOUT_TIMEOUT_MS },
      );
    }

    const yamlFile = path.join(tmpWorktreeDir, ".coderabbit.yaml");
    const isTracked = runGitOptional(
      ["-C", tmpWorktreeDir, "ls-files", "--error-unmatch", ".coderabbit.yaml"],
      { env },
    ).ok;
    const originalYaml = fs.existsSync(yamlFile) ? fs.readFileSync(yamlFile, "utf8") : null;
    const indexExcludedRef = { done: false };
    const setExcludedPaths = (excludedPaths: readonly string[]) => {
      applyCodeRabbitPathFilters({
        worktreeDir: tmpWorktreeDir,
        originalYaml,
        isTracked,
        excludedPaths,
        env,
        indexExcludedRef,
      });
    };

    setExcludedPaths(options.excludedPaths ?? []);
    return {
      safeBase,
      reviewCwd: tmpWorktreeDir,
      setExcludedPaths,
      cleanup,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
