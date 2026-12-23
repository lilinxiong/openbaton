import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startUiServer, normalizeUiTabAlias, type UiServer } from "../src/commands/ui.js";
import { startTrace } from "../src/lib/trace/index.js";
import { fixtureAdapterEnv } from "./home.js";
import { I18N } from "../ui/src/i18n.js";

let home: string;
let env: NodeJS.ProcessEnv;
let server: UiServer;

beforeEach(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-trace-ui-"));
  env = fixtureAdapterEnv({ HOME: home, USERPROFILE: home, BATON_TRACE: "1" });
  server = await startUiServer({ env, cwd: home, autoShutdown: false, initialTab: "traces" });
});

afterEach(async () => {
  await server.close();
  fs.rmSync(home, { recursive: true, force: true });
});

function request(route: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("X-Baton-Token", server.token);
  return fetch(server.origin + route, { ...init, headers });
}

test("trace list and exports require the UI token and same origin", async () => {
  const trace = startTrace({ runtime: "claude", model: "fixture-model", prompt: "private fixture" }, env);
  trace.event("tool.start", { id: "tool-1", name: "read" });
  trace.finish("success");
  const detail = `/api/traces/${trace.id}`;
  for (const route of ["/api/traces", detail, detail + "?format=perfetto"]) {
    expect((await fetch(server.origin + route)).status).toBe(401);
    expect((await request(route, { headers: { Origin: "https://example.test" } })).status).toBe(403);
  }
  const list = await request("/api/traces");
  expect(list.headers.get("Cache-Control")).toBe("no-store");
  const body = await list.json();
  expect(body.traces).toEqual([expect.objectContaining({ id: trace.id, runtime: "claude", model: "fixture-model", status: "success" })]);
  expect(JSON.stringify(body)).not.toContain("private fixture");

  const jsonl = await request(detail + "?format=jsonl");
  expect(jsonl.status).toBe(200);
  expect(jsonl.headers.get("Content-Type")).toContain("application/x-ndjson");
  expect(jsonl.headers.get("Content-Disposition")).toContain(".jsonl");
  expect(jsonl.headers.get("Cache-Control")).toBe("no-store");
  const events = (await jsonl.text()).trim().split("\n").map(line => JSON.parse(line));
  expect(events.map(event => event.type)).toEqual(["run.start", "tool.start", "run.end"]);
  expect(events[0].data.prompt).toBe("private fixture");

  const perfetto = await request(detail + "?format=perfetto");
  expect(perfetto.headers.get("Content-Disposition")).toContain(".json");
  expect((await perfetto.json()).traceEvents).toEqual(expect.arrayContaining([expect.objectContaining({ ph: "X", name: "fixture-model" })]));
});

test("trace routes handle empty history, unsupported format, unknown ID and invalid method", async () => {
  expect(await (await request("/api/traces")).json()).toEqual({ traces: [] });
  expect((await request("/api/traces/not-a-trace")).status).toBe(404);
  expect((await request("/api/traces/not-a-trace?format=html")).status).toBe(400);
  expect((await request("/api/traces", { method: "POST" })).status).toBe(405);
});

test("trace navigation and sensitive content reminder are localized", () => {
  expect(normalizeUiTabAlias("traces")).toBe("__traces__");
  expect(normalizeUiTabAlias("trace")).toBe("__traces__");
  expect(I18N.en.traceDownloadNotice).toContain("business content");
  expect(I18N["zh-CN"].traceDownloadNotice).toContain("业务内容");
});

test("native trace download writes private uniquely named files under Downloads", async () => {
  const trace = startTrace({ runtime: "claude", model: "fixture" }, env);
  trace.finish("success");
  const endpoint = `/api/traces/${trace.id}/download?format=jsonl`;
  expect((await fetch(server.origin + endpoint, { method: "POST" })).status).toBe(401);
  const first = await request(endpoint, { method: "POST" });
  expect(first.status).toBe(200);
  const destination = (await first.json()).path;
  expect(path.dirname(destination)).toBe(path.join(home, "Downloads"));
  expect(fs.statSync(destination).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(destination, "utf8")).toContain("run.end");
  const second = (await (await request(endpoint, { method: "POST" })).json()).path;
  expect(second).not.toBe(destination);
  expect(fs.existsSync(second)).toBe(true);
  const perfetto = await request(`/api/traces/${trace.id}/download?format=perfetto`, { method: "POST" });
  expect(JSON.parse(fs.readFileSync((await perfetto.json()).path, "utf8")).traceEvents.length).toBeGreaterThan(0);
});

test("native download rejects a symlinked Downloads directory", async () => {
  const trace = startTrace({ runtime: "claude", model: "fixture" }, env);
  trace.finish("success");
  const other = path.join(home, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(home, "Downloads"));
  expect((await request(`/api/traces/${trace.id}/download`, { method: "POST" })).status).toBe(400);
  expect(fs.readdirSync(other)).toEqual([]);
});
