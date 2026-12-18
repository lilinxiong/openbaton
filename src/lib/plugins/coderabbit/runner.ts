import { spawn } from "node:child_process";
import path from "node:path";
import type { Config } from "../../config.js";
import {
  canonicalPath,
  isExecutableFile,
  pathExecutableCandidates,
  stripMrAuthEnv,
} from "../../mr/engines.js";
import { hostHome } from "../../paths.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
  resolveEffectiveProxyFromParts,
} from "../../proxy.js";
import {
  DEFAULT_PLUGIN_ACTION_TIMEOUT_MS,
  type CodeRabbitInstallSource,
  type PluginSubprocessRequest,
  type PluginSubprocessResult,
} from "./types.js";

export function makeAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === "AbortError") {
    return reason;
  }
  const msg =
    reason instanceof Error
      ? reason.message
      : typeof reason === "string" && reason
        ? reason
        : "Operation aborted";
  return Object.assign(new Error(msg), { name: "AbortError" });
}

export function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function defaultPluginSubprocessRunner(
  req: PluginSubprocessRequest,
): Promise<PluginSubprocessResult> {
  if (req.signal?.aborted) {
    return Promise.reject(makeAbortError(req.signal.reason));
  }

  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(req.command, req.args, {
        cwd: req.cwd,
        env: req.env,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(
        new Error(
          `Failed to spawn ${req.command}: ${redactProxyCredentials(
            error instanceof Error ? error.message : String(error),
          )}`,
        ),
      );
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let exited = false;
    let killRequested = false;
    let aborted = false;
    let timedOutMessage: string | null = null;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;

    const killChild = () => {
      if (
        killRequested ||
        settled ||
        exited ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        return;
      }
      killRequested = true;
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore if process already exited
      }
      forceKillTimer = setTimeout(() => {
        if (
          !settled &&
          !exited &&
          child.exitCode === null &&
          child.signalCode === null
        ) {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore if process already exited
          }
        }
      }, 1_000);
      forceKillTimer.unref?.();
    };

    const timeoutMs = req.timeoutMs ?? DEFAULT_PLUGIN_ACTION_TIMEOUT_MS;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            timedOutMessage = `${req.command} timed out after ${timeoutMs}ms`;
            killChild();
          }, timeoutMs)
        : undefined;

    const onAbort = () => {
      aborted = true;
      killChild();
    };
    req.signal?.addEventListener("abort", onAbort, { once: true });

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      req.signal?.removeEventListener("abort", onAbort);
    };

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutChunks.push(buf);
      if (req.onStdoutChunk) {
        try {
          req.onStdoutChunk(buf.toString("utf8"));
        } catch {
          // ignore streaming callback errors
        }
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stderrChunks.push(buf);
      if (req.onStderrChunk) {
        try {
          req.onStderrChunk(buf.toString("utf8"));
        } catch {
          // ignore streaming callback errors
        }
      }
    });

    child.once("exit", () => {
      exited = true;
    });

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(makeAbortError(req.signal?.reason));
        return;
      }
      reject(
        new Error(
          `${req.command} process error: ${redactProxyCredentials(error.message)}`,
        ),
      );
    });

    child.once("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (aborted) {
        reject(makeAbortError(req.signal?.reason));
        return;
      }
      if (timedOutMessage) {
        reject(new Error(timedOutMessage));
        return;
      }
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

export function buildPluginProxyEnv(
  config: Config | undefined,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const effectiveProxy = resolveEffectiveProxyFromParts(config?.proxy, undefined);
  if (effectiveProxy && hasProxyUrlFields(effectiveProxy)) {
    return applyProxyEnv(baseEnv, effectiveProxy);
  }
  return { ...baseEnv };
}

export function buildCodeRabbitReviewEnv(
  config: Config,
  baseEnv: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const stripped = stripMrAuthEnv(baseEnv);
  for (const key of Object.keys(stripped)) {
    const upper = key.toUpperCase();
    if (
      upper === "GIT_ASKPASS" ||
      upper === "SSH_ASKPASS" ||
      upper === "GIT_CONFIG_PARAMETERS" ||
      upper === "GIT_CONFIG_COUNT" ||
      upper.startsWith("GIT_CONFIG_KEY_") ||
      upper.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete stripped[key];
    }
  }
  stripped.GIT_TERMINAL_PROMPT = "0";
  return buildPluginProxyEnv(config, stripped);
}

function codeRabbitExeNames(): string[] {
  return process.platform === "win32"
    ? ["coderabbit.exe", "coderabbit.cmd", "coderabbit"]
    : ["coderabbit"];
}

/**
 * Resolve the CodeRabbit CLI binary across explicit override, standard user/homebrew paths, and PATH.
 */
export function resolveCodeRabbitBinary(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const override = (env.BATON_CODERABBIT_PATH || "").trim();
  if (override) {
    const resolved = path.resolve(override);
    return isExecutableFile(resolved) ? resolved : null;
  }

  const names = codeRabbitExeNames();
  const home = hostHome(env);
  const candidates: string[] = [];

  if (home) {
    for (const name of names) {
      candidates.push(path.join(home, ".local", "bin", name));
    }
  }
  if (process.platform !== "win32") {
    candidates.push("/opt/homebrew/bin/coderabbit", "/usr/local/bin/coderabbit");
  }
  candidates.push(...pathExecutableCandidates(env, names));

  for (const raw of candidates) {
    const candidate = path.resolve(raw);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function isInsideDir(targetPath: string, parentDir: string): boolean {
  const rel = path.relative(parentDir, targetPath);
  return Boolean(rel && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Detect how a resolved CodeRabbit binary was installed.
 */
export function detectCodeRabbitInstallSource(
  binaryPath: string | null,
  env: NodeJS.ProcessEnv = process.env,
): CodeRabbitInstallSource {
  if (!binaryPath || !binaryPath.trim()) {
    return "none";
  }
  const resolved = path.resolve(binaryPath);
  const real = canonicalPath(resolved);
  const home = hostHome(env);

  if (home) {
    const localBinDir = path.resolve(home, ".local", "bin");
    const coderabbitDir = path.resolve(home, ".coderabbit");
    if (
      isInsideDir(resolved, localBinDir) ||
      isInsideDir(real, localBinDir) ||
      isInsideDir(resolved, coderabbitDir) ||
      isInsideDir(real, coderabbitDir)
    ) {
      return "official-script";
    }
  }

  if (
    resolved.startsWith("/opt/homebrew/") ||
    real.startsWith("/opt/homebrew/") ||
    real.includes("/Caskroom/coderabbit") ||
    real.includes("/Cellar/coderabbit")
  ) {
    return "homebrew";
  }

  return "path";
}
