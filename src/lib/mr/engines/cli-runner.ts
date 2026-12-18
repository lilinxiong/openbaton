import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isRecord } from "../../../types.js";
import { redactProxyCredentials } from "../../proxy.js";
import {
  makeAbortError,
  resolveEffectiveIdleTimeoutMs,
  resolveEffectiveTotalTimeoutMs,
} from "./env-proxy.js";
import { unwrapStreamingEventText } from "./extractors.js";
import { createLineBuffer } from "./parser.js";
import type { CliRunRequest, CliRunResult } from "./types.js";

/** Spawn a local or built-in CLI process with idle/total timeout, abort handling, and `-o` output capture. */
export function defaultCliRunner(req: CliRunRequest): Promise<CliRunResult> {
  if (req.signal?.aborted) {
    return Promise.reject(makeAbortError(req.signal.reason));
  }

  return new Promise((resolve, reject) => {
    let tmpCwd: string | null = null;
    const cleanupTmpCwd = () => {
      if (!tmpCwd) return;
      const dir = tmpCwd;
      tmpCwd = null;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cwd cleanup errors
      }
    };

    const spawnCwd =
      req.cwd && fs.existsSync(req.cwd)
        ? req.cwd
        : (tmpCwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-cli-")));

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(req.command, req.args, {
        cwd: spawnCwd,
        env: req.env,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      cleanupTmpCwd();
      reject(
        new Error(
          `Failed to spawn ${req.cli}: ${redactProxyCredentials(
            error instanceof Error ? error.message : String(error),
          )}`,
        ),
      );
      return;
    }

    const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(req.timeoutMs, req.idleTimeoutMs);
    const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(
      req.timeoutMs,
      req.totalTimeoutMs,
      req.idleTimeoutMs,
    );

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    let exited = false;
    let killRequested = false;
    let timedOutMessage: string | null = null;
    let aborted = false;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;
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

    const resetIdleTimer = () => {
      if (settled || killRequested) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (timedOutMessage) return;
        timedOutMessage = `${req.cli} timed out after ${idleTimeoutMs}ms (idle)`;
        killChild();
      }, idleTimeoutMs);
    };

    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer);
      if (totalTimer) clearTimeout(totalTimer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      if (req.signal) {
        req.signal.removeEventListener("abort", onAbort);
      }
      cleanupTmpCwd();
    };

    const onAbort = () => {
      aborted = true;
      killChild();
    };

    resetIdleTimer();
    totalTimer = setTimeout(() => {
      if (timedOutMessage) return;
      timedOutMessage = `${req.cli} timed out after ${totalTimeoutMs}ms`;
      killChild();
    }, totalTimeoutMs);

    if (req.signal) {
      req.signal.addEventListener("abort", onAbort, { once: true });
    }

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutChunks.push(buf);
      resetIdleTimer();
      if (req.onStdoutChunk) {
        try {
          req.onStdoutChunk(buf.toString("utf8"));
        } catch {
          // ignore streaming callback errors
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      resetIdleTimer();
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
          `${req.cli} process error: ${redactProxyCredentials(error.message)}`,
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

      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      let outputFileText: string | undefined;
      if (req.outputFile && fs.existsSync(req.outputFile)) {
        try {
          outputFileText = fs.readFileSync(req.outputFile, "utf8");
        } catch {
          outputFileText = undefined;
        }
      }
      resolve({ exitCode: code, stdout, stderr, outputFileText });
    });

    child.stdin?.on("error", () => {
      // Ignore EPIPE if child exits before consuming all stdin.
    });
    child.stdin?.end(req.stdin, "utf8");
  });
}

/** Create a line-buffered JSON streaming collector that deduplicates cumulative/delta text events. */
export function createCliJsonStreamCollector(onTextChunk?: (chunk: string) => void): {
  push: (chunk: string) => void;
  flush: () => void;
  getStreamedText: () => string;
} {
  let streamedText = "";
  let lastFullText = "";
  const emitDelta = (chunk: string) => {
    if (!chunk) return;
    streamedText += chunk;
    onTextChunk?.(chunk);
  };
  const lineBuf = createLineBuffer((rawLine) => {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (!trimmed) return;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (!isRecord(parsed)) return;
      const info = unwrapStreamingEventText(parsed);
      if (info.directLine) {
        emitDelta(`${trimmed}\n`);
      } else if (info.delta) {
        emitDelta(info.delta);
      } else if (info.full) {
        if (streamedText && info.full.trim() === streamedText.trim()) {
          lastFullText = info.full;
        } else if (info.full.startsWith(lastFullText)) {
          const suffix = info.full.slice(lastFullText.length);
          lastFullText = info.full;
          if (suffix && !streamedText.endsWith(suffix)) {
            emitDelta(suffix);
          }
        } else if (!streamedText) {
          lastFullText = info.full;
          emitDelta(info.full);
        }
      }
    } catch {
      // ignore non-JSON stdout lines during live streaming
    }
  });
  return {
    push: lineBuf.push,
    flush: lineBuf.flush,
    getStreamedText: () => streamedText,
  };
}
