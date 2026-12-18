import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../../lib/paths.js";
import { redactProxyCredentials } from "../../lib/proxy.js";
import { detectInstallMethod, resolveUpdatedBatonBinary } from "../../lib/self-update.js";
import { isRecord } from "../ui-prefs.js";

const DEFAULT_UI_RESTART_TIMEOUT_MS = 15_000;

export interface RestartUiServerResult {
  url: string;
}

/** Spawns the newly installed UI server in server-only auto-shutdown mode for restart redirects. */
export async function spawnUpdatedUiServer(options: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  preferredBatonPath?: string | null;
  spawnImpl?: typeof spawn;
}): Promise<RestartUiServerResult> {
  const { cwd, env, preferredBatonPath, spawnImpl = spawn } = options;
  let batonBin =
    preferredBatonPath && fs.existsSync(preferredBatonPath) ? preferredBatonPath : null;
  if (!batonBin) {
    batonBin = resolveUpdatedBatonBinary({
      installMethod: detectInstallMethod({ env }),
      packageRoot: packageRoot(),
      env,
    });
  }
  if (!batonBin) {
    const devEntry = path.join(packageRoot(), "bin", "baton.ts");
    if (fs.existsSync(devEntry)) batonBin = devEntry;
  }
  if (!batonBin) {
    throw new Error("Unable to locate Baton executable to start updated UI server");
  }

  const isScript = /\.(m?js|ts)$/i.test(batonBin);
  const command = isScript ? process.execPath : batonBin;
  const args = isScript
    ? [...process.execArgv, batonBin, "ui", "--server-only", "--port", "0", "--auto-shutdown"]
    : ["ui", "--server-only", "--port", "0", "--auto-shutdown"];
  const isWinCmd = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);

  return await new Promise<RestartUiServerResult>((resolve, reject) => {
    const child = spawnImpl(command, args, {
      cwd,
      env,
      detached: true,
      shell: isWinCmd,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let settled = false;
    let outBuf = "";
    let stderrTail = "";

    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.removeAllListeners("data");
      child.stderr?.removeAllListeners("data");
      child.removeListener("error", onError);
      child.removeListener("exit", onExit);
    };

    const finish = (error: Error | null, result?: RestartUiServerResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) {
        try {
          if (!child.killed) child.kill("SIGTERM");
        } catch {
          // ignore
        }
        reject(error);
        return;
      }
      (child.stdout as { unref?: () => void } | null)?.unref?.();
      (child.stderr as { unref?: () => void } | null)?.unref?.();
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref?.();
      resolve(result!);
    };

    const timer = setTimeout(() => {
      const suffix = stderrTail.trim() ? `: ${redactProxyCredentials(stderrTail.trim())}` : "";
      finish(new Error(`Timed out waiting for restarted OpenBaton UI server${suffix}`));
    }, DEFAULT_UI_RESTART_TIMEOUT_MS);

    const onError = (err: Error) => {
      finish(err);
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const detail = stderrTail.trim()
        ? redactProxyCredentials(stderrTail.trim())
        : `code=${code ?? "null"}, signal=${signal ?? "null"}`;
      finish(new Error(`Restarted OpenBaton UI server exited before ready (${detail})`));
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");

    child.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-4096);
    });

    child.stdout?.on("data", (chunk: string) => {
      outBuf += chunk;
      let idx = outBuf.indexOf("\n");
      while (idx !== -1) {
        const line = outBuf.slice(0, idx).trim();
        outBuf = outBuf.slice(idx + 1);
        if (line) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (isRecord(parsed) && parsed.type === "baton_ui_ready" && typeof parsed.url === "string" && parsed.url) {
              finish(null, { url: parsed.url });
              return;
            }
          } catch {
            // ignore non-JSON stdout line
          }
        }
        idx = outBuf.indexOf("\n");
      }
    });

    child.once("error", onError);
    child.once("exit", onExit);
  });
}
