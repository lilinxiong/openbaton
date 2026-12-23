import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hostHome } from "../../lib/paths.js";
import type { Hono } from "hono";
import { exportTrace, listTraces, openTrace } from "../../lib/trace-export.js";
import { followTrace, followTraceList, readTraceEvent, readTraceHistory, validateTraceCursor } from "../../lib/trace-live.js";
import { HttpError } from "../ui-prefs.js";
import { createNdjsonStreamResponse, disallowOtherMethods, jsonResponse, type UiHonoEnv } from "./shared.js";

export function registerTraceRoutes(app: Hono<UiHonoEnv>, env: NodeJS.ProcessEnv, activeAbortControllers = new Set<AbortController>()): void {
  app.get("/api/traces", (c) => jsonResponse(c, 200, { traces: listTraces(env) }));
  app.get("/api/traces/live", (c) => createNdjsonStreamResponse(c, {
    activeAbortControllers,
    pingIntervalMs: 10_000,
    run: ({ write, signal }) => followTraceList(env, signal, write),
    onError: (_error, write) => write({ type: "error", error: "Trace history unavailable" }),
  }));
  app.get("/api/traces/:id/live", (c) => {
    const id = c.req.param("id");
    const cursor = validateCursor(c.req.query("cursor"));
    requireTraceFile(id, env);
    // Reject invalid cursors before emitting streaming headers.
    if (cursor !== undefined) withCursorError(() => validateTraceCursor(id, cursor, env));
    return createNdjsonStreamResponse(c, {
      activeAbortControllers,
      pingIntervalMs: 10_000,
      run: ({ write, signal }) => followTrace(id, cursor, env, signal, write),
      onError: (_error, write) => write({ type: "error", error: "Trace unavailable" }),
    });
  });
  app.get("/api/traces/:id/history", (c) => {
    const id = c.req.param("id");
    requireTraceFile(id, env);
    const before = validateCursor(c.req.query("before"));
    return jsonResponse(c, 200, withCursorError(() => readTraceHistory(id, before, env)));
  });
  app.get("/api/traces/:id/event", (c) => {
    const id = c.req.param("id");
    requireTraceFile(id, env);
    const cursor = validateCursor(c.req.query("cursor"));
    if (cursor === undefined) throw new HttpError(400, "cursor is required");
    const event = withCursorError(() => readTraceEvent(id, cursor, env));
    if (!event) throw new HttpError(404, "Trace event not found");
    return jsonResponse(c, 200, { event });
  });
  app.get("/api/traces/:id", (c) => {
    const id = c.req.param("id");
    const format = validateFormat(c.req.query("format"));
    if (!listTraces(env).some((trace) => trace.id === id)) {
      throw new HttpError(404, "Trace not found");
    }
    const body = exportTrace(id, format, env);
    const filename = `agent-trace-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}.${format === "jsonl" ? "jsonl" : "json"}`;
    return new Response(body, {
      headers: {
        "Content-Type": format === "jsonl" ? "application/x-ndjson; charset=utf-8" : "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.post("/api/traces/:id/download", (c) => {
    const id = c.req.param("id");
    const format = validateFormat(c.req.query("format"));
    if (!listTraces(env).some(trace => trace.id === id)) throw new HttpError(404, "Trace not found");
    const body = exportTrace(id, format, env);
    return jsonResponse(c, 200, { path: saveTraceDownload(id, format, body, env) });
  });
  disallowOtherMethods(app, "/api/traces/live");
  disallowOtherMethods(app, "/api/traces/:id/live");
  disallowOtherMethods(app, "/api/traces/:id/history");
  disallowOtherMethods(app, "/api/traces/:id/event");
  disallowOtherMethods(app, "/api/traces/:id/download");
  disallowOtherMethods(app, "/api/traces");
  disallowOtherMethods(app, "/api/traces/:id");
}


function validateCursor(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const cursor = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(cursor)) throw new HttpError(400, "Invalid trace cursor");
  return cursor;
}

function requireTraceFile(id: string, env: NodeJS.ProcessEnv): void {
  try {
    const fd = openTrace(id, env);
    fs.closeSync(fd);
  } catch {
    throw new HttpError(404, "Trace not found");
  }
}

function withCursorError<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof RangeError) throw new HttpError(400, "Invalid trace cursor");
    throw new HttpError(404, "Trace unavailable");
  }
}

function validateFormat(raw: string | undefined): "jsonl" | "perfetto" {
  const format = raw ?? "jsonl";
  if (format !== "jsonl" && format !== "perfetto") {
    throw new HttpError(400, "format must be jsonl or perfetto");
  }
  return format;
}

function saveTraceDownload(id: string, format: "jsonl" | "perfetto", body: string, env: NodeJS.ProcessEnv): string {
  const dir = path.join(hostHome(env), "Downloads");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) throw new HttpError(400, "Downloads is not a directory");
  const filename = `agent-trace-${id.replace(/[^a-zA-Z0-9_-]/g, "_")}-${randomUUID()}.${format === "jsonl" ? "jsonl" : "json"}`;
  const destination = path.join(dir, filename);
  const fd = fs.openSync(destination, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
  try {
    fs.writeFileSync(fd, body);
  } catch (error) {
    fs.unlinkSync(destination);
    throw error;
  } finally {
    fs.closeSync(fd);
  }
  return destination;
}
