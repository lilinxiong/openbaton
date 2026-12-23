import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { hostHome } from "../../lib/paths.js";
import type { Hono } from "hono";
import { exportTrace, listTraces } from "../../lib/trace-export.js";
import { HttpError } from "../ui-prefs.js";
import { disallowOtherMethods, jsonResponse, type UiHonoEnv } from "./shared.js";

export function registerTraceRoutes(app: Hono<UiHonoEnv>, env: NodeJS.ProcessEnv): void {
  app.get("/api/traces", (c) => jsonResponse(c, 200, { traces: listTraces(env) }));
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
  disallowOtherMethods(app, "/api/traces/:id/download");
  disallowOtherMethods(app, "/api/traces");
  disallowOtherMethods(app, "/api/traces/:id");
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
