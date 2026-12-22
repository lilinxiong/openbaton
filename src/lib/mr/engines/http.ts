import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
  type EffectiveProxy,
} from "../../proxy.js";
import { resolveCurlBinary } from "./binaries.js";
import {
  makeAbortError,
  resolveEffectiveIdleTimeoutMs,
  resolveEffectiveTotalTimeoutMs,
  stripMrAuthEnv,
} from "./env-proxy.js";
import { createIsolatedFetch } from "./isolated-fetch.js";
import { stripLeadingSseComments } from "./extractors.js";
import type { ReviewFetchLike } from "./types.js";

function escapeCurlConfigValue(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll(/[\r\n]/g, " ");
}

/** Execute an HTTP GET/POST JSON or streaming request via `curl` with an isolated proxy environment. */
export async function postJsonViaCurl(options: {
  method?: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  disableTimeouts?: boolean;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  onRawChunk?: (chunk: string) => void;
  noBuffer?: boolean;
}): Promise<{ status: number; text: string }> {
  const url = new URL(options.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Unsupported API URL protocol");
  }
  const curlBin = resolveCurlBinary(options.env);
  if (!curlBin) {
    throw new Error("Proxy HTTP request requires curl in PATH");
  }
  if (options.signal?.aborted) {
    throw makeAbortError(options.signal.reason);
  }

  const method = options.method ?? "POST";
  const hasBody = method !== "GET" && options.body !== undefined;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-curl-"));
  const cfgFile = path.join(tmpDir, "curl.cfg");
  const lines = [
    `url = "${escapeCurlConfigValue(options.url)}"`,
    `request = "${method}"`,
    ...Object.entries(options.headers).map(
      ([k, v]) => `header = "${escapeCurlConfigValue(`${k}: ${v}`)}"`,
    ),
  ];
  if (process.platform !== "win32") {
    fs.chmodSync(tmpDir, 0o700);
  }
  fs.writeFileSync(cfgFile, `${lines.join("\n")}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });

  const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(options.timeoutMs, options.idleTimeoutMs);
  const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(
    options.timeoutMs,
    options.totalTimeoutMs,
    options.idleTimeoutMs,
  );

  try {
    return await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const curlArgs = [
        "-q",
        "-sS",
        "--globoff",
        "--proto",
        "=http,https",
        ...(options.onRawChunk || options.noBuffer ? ["-N"] : []),
        ...(!options.disableTimeouts ? ["--max-time", String(Math.max(1, Math.ceil(totalTimeoutMs / 1000)))] : []),
        "--config",
        cfgFile,
        ...(hasBody ? ["--data-binary", "@-"] : []),
        "--write-out",
        "\n%{http_code}",
      ];
      const child = spawn(
        curlBin,
        curlArgs,
        {
          env: options.env,
          stdio: [hasBody ? "pipe" : "ignore", "pipe", "pipe"],
        },
      );

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let settled = false;
      let aborted = false;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      let totalTimer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (idleTimer) clearTimeout(idleTimer);
        if (totalTimer) clearTimeout(totalTimer);
        if (options.signal) {
          options.signal.removeEventListener("abort", onAbort);
        }
      };

      const resetIdle = () => {
        if (settled || options.disableTimeouts) return;
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          if (!child.killed) child.kill("SIGTERM");
          if (!settled) {
            settled = true;
            cleanup();
            reject(new Error(`API request timed out after ${idleTimeoutMs}ms`));
          }
        }, idleTimeoutMs);
      };

      const onAbort = () => {
        aborted = true;
        if (!child.killed) child.kill("SIGTERM");
      };

      resetIdle();
      if (!options.disableTimeouts) totalTimer = setTimeout(() => {
        if (!child.killed) child.kill("SIGTERM");
        if (!settled) {
          settled = true;
          cleanup();
          reject(new Error(`API request timed out after ${totalTimeoutMs}ms`));
        }
      }, totalTimeoutMs);

      if (options.signal) {
        options.signal.addEventListener("abort", onAbort, { once: true });
      }

      child.stdout?.on("data", (c: Buffer | string) => {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        stdoutChunks.push(buf);
        resetIdle();
        options.onRawChunk?.(buf.toString("utf8"));
      });
      child.stderr?.on("data", (c: Buffer | string) => {
        stderrChunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
        resetIdle();
      });

      child.once("error", (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(redactProxyCredentials(err.message)));
      });

      child.once("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (aborted) {
          reject(makeAbortError(options.signal?.reason));
          return;
        }
        const rawOut = Buffer.concat(stdoutChunks).toString("utf8");
        const lastNewline = rawOut.lastIndexOf("\n");
        const statusStr = lastNewline >= 0 ? rawOut.slice(lastNewline + 1).trim() : "";
        const bodyText = lastNewline >= 0 ? rawOut.slice(0, lastNewline) : rawOut;
        const status = Number.parseInt(statusStr, 10);
        if (code !== 0 || !Number.isFinite(status)) {
          const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();
          reject(
            new Error(
              redactProxyCredentials(
                stderrText || `curl failed with exit code ${code ?? "unknown"}`,
              ),
            ),
          );
          return;
        }
        resolve({ status, text: bodyText });
      });

      if (hasBody) {
        child.stdin?.on("error", () => {});
        child.stdin?.end(options.body ?? "", "utf8");
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Perform an HTTP JSON/streaming request via `fetch` or `curl` (for configured proxy modes). */
export async function httpJsonRequest(options: {
  method?: "GET" | "POST";
  url: string;
  headers: Record<string, string>;
  body?: string;
  effectiveProxy: EffectiveProxy | null;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  signal?: AbortSignal;
  fetchOverride?: ReviewFetchLike;
  onRawChunk?: (chunk: string) => void;
}): Promise<{ status: number; text: string; contentType: string }> {
  const method = options.method ?? "POST";
  if (
    !options.fetchOverride &&
    options.effectiveProxy &&
    options.effectiveProxy.source === "global" &&
    hasProxyUrlFields(options.effectiveProxy)
  ) {
    const proxyEnv = applyProxyEnv(
      stripMrAuthEnv(options.baseEnv),
      options.effectiveProxy,
    );
    const res = await postJsonViaCurl({
      method,
      url: options.url,
      headers: options.headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
      env: proxyEnv,
      timeoutMs: options.timeoutMs,
      idleTimeoutMs: options.idleTimeoutMs,
      totalTimeoutMs: options.totalTimeoutMs,
      signal: options.signal,
      onRawChunk: options.onRawChunk,
    });
    return { ...res, contentType: "" };
  }

  const doFetch = options.fetchOverride ?? (options.effectiveProxy && options.effectiveProxy.source !== "global"
    ? createIsolatedFetch(options.effectiveProxy) : globalThis.fetch);
  const controller = new AbortController();
  const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(options.timeoutMs, options.idleTimeoutMs);
  const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(
    options.timeoutMs,
    options.totalTimeoutMs,
    options.idleTimeoutMs,
  );
  let timedOutMessage: string | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const resetIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      timedOutMessage = `API request timed out after ${idleTimeoutMs}ms`;
      controller.abort(new Error(timedOutMessage));
    }, idleTimeoutMs);
  };

  resetIdle();
  const totalTimer = setTimeout(() => {
    timedOutMessage = `API request timed out after ${totalTimeoutMs}ms`;
    controller.abort(new Error(timedOutMessage));
  }, totalTimeoutMs);

  const onExternalAbort = () => {
    controller.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      throw makeAbortError(options.signal.reason);
    }
    options.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  try {
    const response = await doFetch(options.url, {
      method,
      headers: options.headers,
      ...(method !== "GET" && options.body !== undefined ? { body: options.body } : {}),
      signal: controller.signal,
    });
    resetIdle();
    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

    if (options.onRawChunk && response.body && response.status >= 200 && response.status < 300) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let fullText = "";
      const isSseBuffer = (): boolean =>
        contentType.includes("text/event-stream") ||
        fullText.trimStart().startsWith(":") ||
        /^(?:data|event|id|retry):/.test(stripLeadingSseComments(fullText));
      const onStreamAbort = () => {
        reader.cancel().catch(() => {});
      };
      controller.signal.addEventListener("abort", onStreamAbort, { once: true });
      try {
        while (true) {
          if (controller.signal.aborted) {
            if (options.signal?.aborted) {
              throw makeAbortError(options.signal.reason);
            }
            throw new Error(timedOutMessage ?? `API request timed out after ${idleTimeoutMs}ms`);
          }
          const { value, done } = await reader.read();
          if (done) {
            if (controller.signal.aborted) {
              if (options.signal?.aborted) {
                throw makeAbortError(options.signal.reason);
              }
              throw new Error(timedOutMessage ?? `API request timed out after ${idleTimeoutMs}ms`);
            }
            break;
          }
          resetIdle();
          const chunk = decoder.decode(value, { stream: true });
          if (chunk) {
            fullText += chunk;
            if (isSseBuffer()) {
              options.onRawChunk(chunk);
            }
          }
        }
      } finally {
        controller.signal.removeEventListener("abort", onStreamAbort);
      }
      const tail = decoder.decode();
      if (tail) {
        fullText += tail;
        if (isSseBuffer()) {
          options.onRawChunk(tail);
        }
      }
      return { status: response.status, text: fullText, contentType };
    }

    const text = await response.text();
    return { status: response.status, text, contentType };
  } catch (error) {
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }
    if (timedOutMessage) {
      throw new Error(timedOutMessage);
    }
    throw new Error(
      redactProxyCredentials(
        error instanceof Error ? error.message : String(error),
      ),
    );
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    clearTimeout(totalTimer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
  }
}
