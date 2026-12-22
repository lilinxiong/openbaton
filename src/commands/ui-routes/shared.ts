import type { IncomingMessage, ServerResponse } from "node:http";
import type { HttpBindings } from "@hono/node-server";
import { getRequestListener } from "@hono/node-server";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { MrCommentSide, ReviewRisk } from "../../lib/mr/types.js";
import { redactProxyCredentials } from "../../lib/proxy.js";
import type { UnknownRecord } from "../../types.js";
import { HttpError, isRecord } from "../ui-prefs.js";

export const MAX_JSON_BODY_BYTES = 1024 * 1024;
const textEncoder = new TextEncoder();

export type UiHonoEnv = {
  Bindings: Partial<HttpBindings>;
};

export type UiHonoContext = Context<UiHonoEnv>;

export type NodeRouteHandler = (
  pathname: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
  signal?: AbortSignal,
) => Promise<boolean>;

export function createUiHonoApp(): Hono<UiHonoEnv> {
  const app = new Hono<UiHonoEnv>();
  app.onError((error, c) => {
    if (error instanceof HttpError) {
      return errorResponse(c, error.status, error.message);
    }
    return errorResponse(c, 500, error);
  });
  app.notFound((c) => errorResponse(c, 404, "Not found"));
  return app;
}

export function jsonResponse(_c: UiHonoContext, status: number, payload: unknown): Response {
  return new Response(`${JSON.stringify(payload)}\n`, {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function htmlResponse(_c: UiHonoContext, status: number, html: string): Response {
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

export function errorResponse(c: UiHonoContext, status: number, error: unknown): Response {
  const rawMessage = error instanceof Error ? error.message : String(error);
  return jsonResponse(c, status, { error: redactProxyCredentials(rawMessage) });
}

export function assertMethod(method: string, expected: string): void {
  if (method.toUpperCase() !== expected) {
    throw new HttpError(405, "Method not allowed");
  }
}

export function methodNotAllowed(): never {
  throw new HttpError(405, "Method not allowed");
}

export function disallowOtherMethods(app: Hono<UiHonoEnv>, pathPattern: string): void {
  app.all(pathPattern, () => methodNotAllowed());
}

export async function readOptionalJsonBodyFromContext(
  c: UiHonoContext,
  maxBytes: number = MAX_JSON_BODY_BYTES,
): Promise<UnknownRecord | undefined> {
  const bodyStream = c.req.raw.body;
  if (!bodyStream) return undefined;

  const reader = bodyStream.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new HttpError(413, "Request body too large");
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
  if (!isRecord(parsed)) {
    throw new HttpError(400, "Invalid request body: expected JSON object");
  }
  return parsed;
}

export function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new HttpError(400, `${field} must be a non-empty string`);
  }
  return value.trim();
}

export function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) {
    throw new HttpError(400, `${field} must be a positive integer`);
  }
  return value;
}

export function optionalCommentSide(value: unknown): MrCommentSide | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (value !== "old" && value !== "new" && value !== "file") {
    throw new HttpError(400, "side must be old, new, or file");
  }
  return value;
}

export function optionalCommentRisk(value: unknown): ReviewRisk | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (
    value !== "none" &&
    value !== "unknown" &&
    value !== "low" &&
    value !== "medium" &&
    value !== "high"
  ) {
    throw new HttpError(400, "risk must be one of none, unknown, low, medium, high");
  }
  return value;
}

export interface NdjsonStreamOptions {
  activeAbortControllers: Set<AbortController>;
  pingIntervalMs: number;
  run: (helpers: {
    write: (payload: Record<string, unknown> | object) => void;
    signal: AbortSignal;
  }) => Promise<void>;
  onError?: (error: unknown, write: (payload: Record<string, unknown>) => void) => void;
  onFinally?: () => void;
}

/** Creates an NDJSON streaming Response with immediate + periodic pings and abort cleanup. */
export function createNdjsonStreamResponse(
  c: UiHonoContext,
  options: NdjsonStreamOptions,
): Response {
  const controller = new AbortController();
  options.activeAbortControllers.add(controller);

  let pingTimer: ReturnType<typeof setInterval> | undefined;
  let streamClosed = false;
  let streamCtrl: ReadableStreamDefaultController<Uint8Array> | null = null;

  const stopPing = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = undefined;
    }
  };

  const abortStream = (reason: string) => {
    stopPing();
    if (!streamClosed && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
  };

  const writeNdjson = (payload: Record<string, unknown> | object) => {
    if (streamClosed || controller.signal.aborted || !streamCtrl) return;
    try {
      streamCtrl.enqueue(textEncoder.encode(`${JSON.stringify(payload)}\n`));
    } catch {
      streamClosed = true;
    }
  };

  const reqSignal = c.req.raw.signal;
  const incoming = c.env?.incoming;
  const outgoing = c.env?.outgoing;
  const socket = outgoing?.socket ?? incoming?.socket;

  const onReqAbort = () => abortStream("Client disconnected");
  const onOutgoingClose = () => {
    if (!outgoing?.writableFinished) abortStream("Client disconnected");
  };
  const onIncomingAborted = () => abortStream("Client disconnected");
  const onExternalControllerAbort = () => {
    stopPing();
  };

  const readable = new ReadableStream<Uint8Array>({
    start(ctrl) {
      streamCtrl = ctrl;
      reqSignal.addEventListener("abort", onReqAbort, { once: true });
      outgoing?.on("close", onOutgoingClose);
      incoming?.on("aborted", onIncomingAborted);
      socket?.on("close", onOutgoingClose);
      socket?.on("end", onOutgoingClose);
      socket?.on("error", onOutgoingClose);
      controller.signal.addEventListener("abort", onExternalControllerAbort, { once: true });

      if (reqSignal.aborted || outgoing?.destroyed || socket?.destroyed || incoming?.socket?.destroyed) {
        abortStream("Client disconnected");
      }

      writeNdjson({ type: "ping" });
      if (options.pingIntervalMs > 0 && !controller.signal.aborted) {
        pingTimer = setInterval(() => {
          writeNdjson({ type: "ping" });
        }, options.pingIntervalMs);
        pingTimer.unref?.();
      }

      void (async () => {
        try {
          await options.run({ write: writeNdjson, signal: controller.signal });
        } catch (error) {
          const isAborted =
            controller.signal.aborted ||
            (error instanceof Error && error.name === "AbortError");
          if (!isAborted) {
            if (options.onError) {
              options.onError(error, writeNdjson);
            } else {
              const message = redactProxyCredentials(
                error instanceof Error ? error.message : String(error),
              );
              writeNdjson({ type: "error", error: message });
            }
          }
        } finally {
          stopPing();
          options.activeAbortControllers.delete(controller);
          reqSignal.removeEventListener("abort", onReqAbort);
          outgoing?.off("close", onOutgoingClose);
          incoming?.off("aborted", onIncomingAborted);
          socket?.off("close", onOutgoingClose);
          socket?.off("end", onOutgoingClose);
          socket?.off("error", onOutgoingClose);
          controller.signal.removeEventListener("abort", onExternalControllerAbort);
          options.onFinally?.();
          if (!streamClosed) {
            streamClosed = true;
            try {
              ctrl.close();
            } catch {
              // stream already closed or cancelled
            }
          }
        }
      })();
    },
    cancel() {
      streamClosed = true;
      abortStream("Client disconnected");
    },
  });

  return new Response(readable, {
    status: 200,
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Bridges a legacy Node `(pathname, method, req, res) => Promise<boolean>` handler into Hono. */
export function bridgeNodeRouteHandler(handler: NodeRouteHandler): MiddlewareHandler<UiHonoEnv> {
  return async (c, next) => {
    const parsedUrl = new URL(c.req.url);
    const bodyBytes =
      c.req.method === "GET" || c.req.method === "HEAD"
        ? new Uint8Array(0)
        : new Uint8Array(await c.req.arrayBuffer());

    const fakeReq = {
      url: `${parsedUrl.pathname}${parsedUrl.search}`,
      method: c.req.method,
      headers: Object.fromEntries(c.req.raw.headers.entries()),
      async *[Symbol.asyncIterator]() {
        if (bodyBytes.byteLength > 0) {
          yield Buffer.from(bodyBytes);
        }
      },
    } as unknown as IncomingMessage;

    let resStatus = 200;
    let resHeaders: Record<string, string | string[]> = {};
    let resBody = "";
    let ended = false;

    const fakeRes = {
      get writableEnded() {
        return ended;
      },
      writeHead(status: number, headers?: Record<string, string | string[]>) {
        resStatus = status;
        if (headers) {
          resHeaders = headers;
        }
        return fakeRes;
      },
      end(chunk?: string | Uint8Array) {
        if (chunk !== undefined) {
          resBody += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
        }
        ended = true;
        return fakeRes;
      },
    } as unknown as ServerResponse;

    const handled = await handler(c.req.path, c.req.method.toUpperCase(), fakeReq, fakeRes, c.req.raw.signal);
    if (!handled) {
      return await next();
    }
    return new Response(resBody, {
      status: resStatus,
      headers: resHeaders as HeadersInit,
    });
  };
}

/** Exposes a Hono sub-app via the legacy `(pathname, method, req, res) => Promise<boolean>` interface. */
export function mountHonoHandlerAsNodeRoute(
  prefix: string,
  app: Hono<UiHonoEnv>,
): NodeRouteHandler {
  const listener = getRequestListener(app.fetch, { overrideGlobalObjects: false });
  return async (pathname, _method, req, res) => {
    if (!pathname.startsWith(prefix)) {
      return false;
    }
    await listener(req, res);
    return true;
  };
}
