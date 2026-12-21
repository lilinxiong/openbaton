import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "bun:test";
import { spawnUpdatedUiServer, startUiServer, type UiServer } from "../src/commands/ui.js";
import {
  LOCAL_CHECKOUT_UPDATE_HINT,
  PACKAGE_NAME,
  type ApplySelfUpdateOptions,
  type ApplyUpdateResult,
  type CheckForUpdateOptions,
  type UpdateCheckResult,
} from "../src/lib/self-update.js";
import { I18N } from "../ui/src/i18n.ts";
import { fixtureAdapterEnv } from "./home.ts";

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  while (openServers.length) {
    const server = openServers.pop()!;
    await server.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolatedEnv() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-update-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-update-cwd-"));
  tempDirs.push(home, cwd);
  return {
    home,
    cwd,
    env: fixtureAdapterEnv({ HOME: home }),
  };
}

function makeCheckResult(overrides: Partial<UpdateCheckResult> = {}): UpdateCheckResult {
  return {
    packageName: PACKAGE_NAME,
    currentVersion: "2.7.0",
    latestVersion: "2.8.0",
    targetVersion: "2.8.0",
    targetSpecifier: "latest",
    updateAvailable: true,
    installMethod: "npm-global",
    packageRoot: "/usr/local/lib/node_modules/@zhouliuya/openbaton",
    registryUrl: "https://registry.npmjs.org",
    checkedAt: "2026-12-09T04:00:00.000Z",
    fromCache: false,
    distTags: { latest: "2.8.0" },
    ...overrides,
  };
}

function makeApplyResult(overrides: Partial<ApplyUpdateResult> = {}): ApplyUpdateResult {
  return {
    ok: true,
    status: "updated",
    installMethod: "npm-global",
    packageRoot: "/usr/local/lib/node_modules/@zhouliuya/openbaton",
    previousVersion: "2.7.0",
    targetVersion: "2.8.0",
    installedVersion: "2.8.0",
    registryUrl: "https://registry.npmjs.org",
    synced: true,
    appRefreshed: false,
    newBatonPath: "/usr/local/bin/baton",
    logs: ["added 1 package in 2s", "synced global files"],
    message: "Updated OpenBaton from v2.7.0 to v2.8.0.",
    ...overrides,
  };
}

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method || "GET",
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

interface SseEvent {
  event: string;
  data: unknown;
}

class SseReader {
  private readonly events: SseEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private buffer = "";
  private closed = false;
  private req: http.ClientRequest | null = null;

  constructor(url: string) {
    this.req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        this.closed = true;
        this.notify();
        return;
      }
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        this.buffer += chunk;
        this.flushFrames();
      });
      res.on("end", () => {
        this.closed = true;
        this.notify();
      });
    });
    this.req.on("error", () => {
      this.closed = true;
      this.notify();
    });
  }

  private notify(): void {
    while (this.waiters.length) {
      this.waiters.shift()!();
    }
  }

  private flushFrames(): void {
    while (true) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx === -1) break;
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice("event:".length).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
      }
      if (dataLines.length) {
        const rawData = dataLines.join("\n");
        let parsed: unknown = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // keep raw string
        }
        this.events.push({ event, data: parsed });
        this.notify();
      }
    }
  }

  async waitFor(
    predicate: (ev: SseEvent) => boolean,
    timeoutMs = 3000,
  ): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = this.events.find(predicate);
      if (found) return found;
      if (this.closed) {
        throw new Error(`SSE stream closed before matching event arrived. Received: ${JSON.stringify(this.events)}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event. Received: ${JSON.stringify(this.events)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          const idx = this.waiters.indexOf(onWake);
          if (idx !== -1) this.waiters.splice(idx, 1);
          resolve();
        }, remaining);
        const onWake = () => {
          clearTimeout(timer);
          resolve();
        };
        this.waiters.push(onWake);
      });
    }
  }

  allEvents(): SseEvent[] {
    return [...this.events];
  }

  close(): void {
    this.closed = true;
    this.req?.destroy();
    this.notify();
  }
}

describe("UI self-update APIs & SSE streaming", () => {
  it("enforces token/origin auth and HTTP methods on /api/update/* endpoints", async () => {
    const { cwd, env } = isolatedEnv();
    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      version: "2.7.0",
      autoShutdown: false,
      heartbeatIntervalMs: 0,
      checkForUpdateFn: async () => makeCheckResult(),
    });
    openServers.push(server);

    const noTokenCheck = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check",
    });
    assert.equal(noTokenCheck.status, 401);

    const badOriginApply = await rawHttpRequest({
      port: server.port,
      path: "/api/update/apply",
      method: "POST",
      headers: {
        "x-baton-token": server.token,
        origin: "https://evil.example",
      },
    });
    assert.equal(badOriginApply.status, 403);

    const wrongMethodCheck = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check",
      method: "POST",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(wrongMethodCheck.status, 405);

    const wrongMethodApply = await rawHttpRequest({
      port: server.port,
      path: "/api/update/apply",
      method: "GET",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(wrongMethodApply.status, 405);

    const wrongMethodRestart = await rawHttpRequest({
      port: server.port,
      path: "/api/update/restart",
      method: "GET",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(wrongMethodRestart.status, 405);
    assert.equal((await rawHttpRequest({ port: server.port, path: "/api/update/status" })).status, 401);
    assert.equal(
      (await rawHttpRequest({ port: server.port, path: "/api/update/status", method: "POST", headers: { "x-baton-token": server.token } })).status,
      405,
    );
  });

  it("handles GET /api/update/check parameters, installMethod flags, and error mapping", async () => {
    const { cwd, env } = isolatedEnv();
    const calls: CheckForUpdateOptions[] = [];
    let nextMode: "npm" | "local" | "unknown" | "invalid" | "proxy_err" = "npm";

    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      version: "2.7.0",
      autoShutdown: false,
      heartbeatIntervalMs: 0,
      checkForUpdateFn: async (opts = {}) => {
        calls.push(opts);
        if (nextMode === "invalid") {
          throw new Error(`Invalid semver version: "${opts.version}"`);
        }
        if (nextMode === "proxy_err") {
          throw new Error("Fetch failed via http://alice:supersecret@127.0.0.1:7890");
        }
        if (nextMode === "local") {
          return makeCheckResult({ installMethod: "local-checkout" });
        }
        if (nextMode === "unknown") {
          return makeCheckResult({ installMethod: "unknown" });
        }
        return makeCheckResult({
          currentVersion: opts.currentVersion || "2.7.0",
          targetVersion: opts.version || "2.8.0",
          latestVersion: "2.8.0",
          fromCache: !opts.force,
        });
      },
    });
    openServers.push(server);

    const res1 = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check?force=1&version=2.9.0",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(res1.status, 200);
    const body1 = JSON.parse(res1.body);
    assert.equal(body1.canSelfUpdate, true);
    assert.equal(body1.targetVersion, "2.9.0");
    assert.equal(body1.fromCache, false);
    assert.equal(body1.localCheckoutHint, LOCAL_CHECKOUT_UPDATE_HINT);
    assert.equal(body1.releasesUrl, "https://github.com/lilinxiong/openbaton/releases");
    assert.equal(body1.job, null);
    assert.equal(calls[0]?.force, true);
    assert.equal(calls[0]?.version, "2.9.0");
    assert.equal(calls[0]?.currentVersion, "2.7.0");

    nextMode = "local";
    const resLocal = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(resLocal.status, 200);
    assert.equal(JSON.parse(resLocal.body).canSelfUpdate, false);

    nextMode = "unknown";
    const resUnknown = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(resUnknown.status, 200);
    assert.equal(JSON.parse(resUnknown.body).canSelfUpdate, false);

    nextMode = "invalid";
    const resInvalid = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check?version=bad!",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(resInvalid.status, 400);

    nextMode = "proxy_err";
    const resProxyErr = await rawHttpRequest({
      port: server.port,
      path: "/api/update/check",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(resProxyErr.status, 502);
    assert.ok(!resProxyErr.body.includes("supersecret"));
  });

  it("enforces single-flight locking on POST /api/update/apply, streams SSE update events, and reports job state", async () => {
    const { cwd, env } = isolatedEnv();
    let releaseInstall!: () => void;
    const installGate = new Promise<void>((resolve) => {
      releaseInstall = resolve;
    });

    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      version: "2.7.0",
      autoShutdown: false,
      heartbeatIntervalMs: 0,
      checkForUpdateFn: async () => makeCheckResult(),
      applySelfUpdateFn: async (opts: ApplySelfUpdateOptions = {}) => {
        opts.onProgress?.({
          stage: "checking",
          message: "Checking registry...",
          stream: "info",
          timestamp: new Date().toISOString(),
          currentVersion: "2.7.0",
          targetVersion: "2.8.0",
        });
        opts.onProgress?.({
          stage: "installing",
          message: "npm install -g @zhouliuya/openbaton@2.8.0",
          logLine: "added 1 package via http://user:secretpass@127.0.0.1:7890",
          stream: "stdout",
          timestamp: new Date().toISOString(),
          currentVersion: "2.7.0",
          targetVersion: "2.8.0",
        });
        await installGate;
        opts.onProgress?.({
          stage: "syncing",
          message: "Syncing global files...",
          stream: "info",
          timestamp: new Date().toISOString(),
          currentVersion: "2.7.0",
          targetVersion: "2.8.0",
        });
        const result = makeApplyResult({
          logs: ["added 1 package", "synced global files"],
        });
        opts.onProgress?.({
          stage: "completed",
          message: result.message,
          stream: "info",
          timestamp: new Date().toISOString(),
          currentVersion: "2.7.0",
          targetVersion: "2.8.0",
        });
        return result;
      },
    });
    openServers.push(server);

    const sse = new SseReader(`${server.origin}/api/events?token=${encodeURIComponent(server.token)}`);
    try {
      await sse.waitFor((ev) => ev.event === "lifecycle");

      const startRes = await rawHttpRequest({
        port: server.port,
        path: "/api/update/apply",
        method: "POST",
        headers: {
          "x-baton-token": server.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({}),
      });
      assert.equal(startRes.status, 202);
      const startBody = JSON.parse(startRes.body);
      assert.equal(startBody.started, true);
      assert.equal(startBody.job.status, "running");

      // Second concurrent call must return 409
      const dupRes = await rawHttpRequest({
        port: server.port,
        path: "/api/update/apply",
        method: "POST",
        headers: { "x-baton-token": server.token },
      });
      assert.equal(dupRes.status, 409);
      assert.equal(JSON.parse(dupRes.body).job.id, startBody.job.id);

      // Restart while update is running must also return 409
      const busyRestart = await rawHttpRequest({
        port: server.port,
        path: "/api/update/restart",
        method: "POST",
        headers: { "x-baton-token": server.token },
      });
      assert.equal(busyRestart.status, 409);

      const installEvent = await sse.waitFor(
        (ev) =>
          ev.event === "update" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { stage?: string }).stage === "installing",
      );
      assert.ok(!JSON.stringify(installEvent.data).includes("secretpass"));
      const liveStatus = JSON.parse((await rawHttpRequest({ port: server.port, path: "/api/update/status", headers: { "x-baton-token": server.token } })).body);
      assert.equal(liveStatus.job.stage, "installing");
      assert.ok(typeof liveStatus.job.stageStartedAt === "string");
      assert.deepEqual(
        liveStatus.job.stages.map((s: { stage: string; status: string }) => [s.stage, s.status]),
        [["checking", "completed"], ["installing", "running"]],
      );

      releaseInstall();

      const completedEvent = await sse.waitFor(
        (ev) =>
          ev.event === "update" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { status?: string }).status === "completed",
      );
      const completedData = completedEvent.data as {
        status: string;
        stage: string;
        stages: Array<{ stage: string; status: string }>;
        result: ApplyUpdateResult;
      };
      assert.equal(completedData.stage, "completed");
      assert.equal(completedData.result.status, "updated");
      assert.equal(completedData.result.installedVersion, "2.8.0");
      assert.deepEqual(
        completedData.stages.map((s) => [s.stage, s.status]),
        [["checking", "completed"], ["installing", "completed"], ["syncing", "completed"], ["refreshing_app", "skipped"]],
      );

      const checkAfter = await rawHttpRequest({
        port: server.port,
        path: "/api/update/check",
        headers: { "x-baton-token": server.token },
      });
      assert.equal(checkAfter.status, 200);
      const checkBody = JSON.parse(checkAfter.body);
      assert.equal(checkBody.job.id, startBody.job.id);
      assert.equal(checkBody.job.status, "completed");
      assert.equal(checkBody.job.result.installedVersion, "2.8.0");
    } finally {
      sse.close();
    }
  });

  it("broadcasts failed SSE update events when applySelfUpdate rejects or returns ok=false", async () => {
    const { cwd, env } = isolatedEnv();
    let mode: "reject" | "fail_result" = "reject";

    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      version: "2.7.0",
      autoShutdown: false,
      heartbeatIntervalMs: 0,
      applySelfUpdateFn: async () => {
        if (mode === "reject") {
          throw new Error("Network failure via http://bob:pw123@127.0.0.1:7890");
        }
        return makeApplyResult({
          ok: false,
          status: "local_checkout",
          installMethod: "local-checkout",
          installedVersion: null,
          synced: false,
          message: "Refusing to auto-update local checkout",
          hint: LOCAL_CHECKOUT_UPDATE_HINT,
          error: "Refusing to auto-update local checkout",
        });
      },
    });
    openServers.push(server);

    const sse = new SseReader(`${server.origin}/api/events?token=${encodeURIComponent(server.token)}`);
    try {
      await sse.waitFor((ev) => ev.event === "lifecycle");

      const res1 = await rawHttpRequest({
        port: server.port,
        path: "/api/update/apply",
        method: "POST",
        headers: { "x-baton-token": server.token },
      });
      assert.equal(res1.status, 202);
      const job1Id = JSON.parse(res1.body).job.id;

      const failed1 = await sse.waitFor(
        (ev) =>
          ev.event === "update" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { jobId?: string; status?: string }).jobId === job1Id &&
          (ev.data as { status?: string }).status === "failed",
      );
      const failedData1 = failed1.data as { error: string };
      assert.ok(!failedData1.error.includes("pw123"));

      mode = "fail_result";
      const res2 = await rawHttpRequest({
        port: server.port,
        path: "/api/update/apply",
        method: "POST",
        headers: { "x-baton-token": server.token },
      });
      assert.equal(res2.status, 202);
      const job2Id = JSON.parse(res2.body).job.id;

      const failed2 = await sse.waitFor(
        (ev) =>
          ev.event === "update" &&
          typeof ev.data === "object" &&
          ev.data !== null &&
          (ev.data as { jobId?: string; status?: string }).jobId === job2Id &&
          (ev.data as { status?: string }).status === "failed",
      );
      const failedData2 = failed2.data as { result: ApplyUpdateResult };
      assert.equal(failedData2.result.status, "local_checkout");
      assert.equal(failedData2.result.hint, LOCAL_CHECKOUT_UPDATE_HINT);
    } finally {
      sse.close();
    }
  });

  it("handles POST /api/update/restart and gracefully closes the old server after response flushes", async () => {
    const { cwd, env } = isolatedEnv();
    let restartCalled = 0;

    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      version: "2.7.0",
      autoShutdown: false,
      heartbeatIntervalMs: 0,
      restartServerFn: async () => {
        restartCalled += 1;
        return { url: "http://127.0.0.1:45678/?token=fresh-token" };
      },
    });
    openServers.push(server);

    const res = await rawHttpRequest({
      port: server.port,
      path: "/api/update/restart",
      method: "POST",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(res.status, 200);
    assert.equal(restartCalled, 1);
    assert.deepEqual(JSON.parse(res.body), {
      ok: true,
      mode: "redirect",
      url: "http://127.0.0.1:45678/?token=fresh-token",
    });

    await Promise.race([
      server.waitForClose(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("Old UI server did not close after /api/update/restart")), 2000),
      ),
    ]);
  });

  it("returns 500 if restartServerFn fails and keeps old server running", async () => {
    const { cwd, env } = isolatedEnv();
    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      version: "2.7.0",
      autoShutdown: false,
      heartbeatIntervalMs: 0,
      restartServerFn: async () => {
        throw new Error("spawn failed with http://u:secret99@127.0.0.1:7890");
      },
    });
    openServers.push(server);

    const res = await rawHttpRequest({
      port: server.port,
      path: "/api/update/restart",
      method: "POST",
      headers: { "x-baton-token": server.token },
    });
    assert.equal(res.status, 500);
    assert.ok(!res.body.includes("secret99"));
  });

  it("spawnUpdatedUiServer passes --auto-shutdown alongside --server-only --port 0", async () => {
    const { cwd, env } = isolatedEnv();
    const fakeBin = path.join(cwd, "baton");
    fs.writeFileSync(fakeBin, "#!/bin/sh\n", { mode: 0o755 });

    const spawned: Array<{ command: string; args: string[] }> = [];
    const fakeSpawn = ((command: string, args: string[]) => {
      spawned.push({ command, args });
      const child = new EventEmitter() as EventEmitter & {
        stdout: PassThrough;
        stderr: PassThrough;
        killed: boolean;
        kill: () => boolean;
        unref: () => void;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      child.unref = () => {};
      queueMicrotask(() => {
        child.stdout.write(
          `${JSON.stringify({ type: "baton_ui_ready", url: "http://127.0.0.1:41234/?token=abc" })}\n`,
        );
      });
      return child as unknown as ReturnType<typeof import("node:child_process").spawn>;
    }) as typeof import("node:child_process").spawn;

    const restarted = await spawnUpdatedUiServer({
      cwd,
      env,
      preferredBatonPath: fakeBin,
      spawnImpl: fakeSpawn,
    });

    assert.equal(restarted.url, "http://127.0.0.1:41234/?token=abc");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0]?.command, fakeBin);
    assert.deepEqual(spawned[0]?.args, ["ui", "--server-only", "--port", "0", "--auto-shutdown"]);
  });
});

describe("UI self-update i18n, manual commands, and built bundle", () => {
  it("serves GET /api/update/status without checkForUpdateFn and tracks stages for up_to_date, refresh, and failure", async () => {
    const { cwd, env } = isolatedEnv();
    let checkCalls = 0;
    let mode: "up_to_date" | "with_refresh" | "fail_install" = "up_to_date";
    const server = await startUiServer({
      cwd, env, port: 0, version: "2.7.0", autoShutdown: false, heartbeatIntervalMs: 0,
      checkForUpdateFn: async () => { checkCalls += 1; return makeCheckResult(); },
      applySelfUpdateFn: async (opts: ApplySelfUpdateOptions = {}) => {
        const ts = () => new Date().toISOString();
        opts.onProgress?.({ stage: "checking", message: "Checking...", stream: "info", timestamp: ts() });
        if (mode === "up_to_date") return makeApplyResult({ status: "up_to_date", installedVersion: "2.7.0", message: "Up to date" });
        opts.onProgress?.({ stage: "installing", message: "Installing...", stream: "info", timestamp: ts() });
        if (mode === "fail_install") return makeApplyResult({ ok: false, status: "failed", installedVersion: null, message: "Install failed", error: "Install failed" });
        opts.onProgress?.({ stage: "syncing", message: "Syncing...", stream: "info", timestamp: ts() });
        opts.onProgress?.({ stage: "refreshing_app", message: "Refreshing...", stream: "info", timestamp: ts() });
        return makeApplyResult({ appRefreshed: true });
      },
    });
    openServers.push(server);
    const getStatus = async () => JSON.parse((await rawHttpRequest({ port: server.port, path: "/api/update/status", headers: { "x-baton-token": server.token } })).body).job;
    const runApply = async () => {
      const id = JSON.parse((await rawHttpRequest({ port: server.port, path: "/api/update/apply", method: "POST", headers: { "x-baton-token": server.token } })).body).job.id;
      for (let i = 0; i < 40; i++) { const job = await getStatus(); if (job?.id === id && job.status !== "running") return job; await new Promise((r) => setTimeout(r, 15)); }
      throw new Error("update job did not finish");
    };
    assert.equal(await getStatus(), null);
    assert.equal(checkCalls, 0);
    const upToDate = await runApply();
    assert.deepEqual(upToDate.stages.map((s: { stage: string; status: string }) => [s.stage, s.status]), [["checking", "completed"], ["installing", "skipped"], ["syncing", "skipped"], ["refreshing_app", "skipped"]]);
    mode = "fail_install";
    const failed = await runApply();
    assert.deepEqual(failed.stages.map((s: { stage: string; status: string }) => [s.stage, s.status]), [["checking", "completed"], ["installing", "failed"]]);
    mode = "with_refresh";
    const refreshed = await runApply();
    assert.deepEqual(refreshed.stages.map((s: { stage: string; status: string }) => [s.stage, s.status]), [["checking", "completed"], ["installing", "completed"], ["syncing", "completed"], ["refreshing_app", "completed"]]);
    assert.equal(checkCalls, 0);
  });

  it("uses baton update --sync-only in AboutView manual fallback commands", () => {
    const aboutSrc = fs.readFileSync(
      path.resolve(import.meta.dir, "..", "ui", "src", "components", "AboutView.tsx"),
      "utf8",
    );
    assert.ok(aboutSrc.includes("bun add -g @zhouliuya/openbaton@latest && baton update --sync-only"));
    assert.ok(aboutSrc.includes("pnpm add -g @zhouliuya/openbaton@latest && baton update --sync-only"));
    assert.ok(aboutSrc.includes("npm i -g @zhouliuya/openbaton@latest && baton update --sync-only"));
    assert.ok(aboutSrc.includes("updateInfo.registryUrl"));
    assert.ok(aboutSrc.includes('t("updateRegistry")'));
    assert.equal(/&& baton update["'`]/.test(aboutSrc), false);

    const assetsDir = path.resolve(import.meta.dir, "..", "dist", "ui", "assets");
    if (fs.existsSync(assetsDir)) {
      const jsFiles = fs.readdirSync(assetsDir).filter((file) => file.endsWith(".js"));
      assert.ok(jsFiles.length > 0);
      const bundle = jsFiles.map((file) => fs.readFileSync(path.join(assetsDir, file), "utf8")).join("\n");
      assert.ok(bundle.includes("&& baton update --sync-only"));
      assert.ok(bundle.includes("updateRegistry"));
      assert.equal(/&& baton update["'`]/.test(bundle), false);
    }
  });

  it("keeps zh-CN and en update i18n keys and placeholders aligned", () => {
    const zhKeys = Object.keys(I18N["zh-CN"]).filter((k) => k.startsWith("update"));
    const enKeys = Object.keys(I18N.en).filter((k) => k.startsWith("update"));
    assert.ok(zhKeys.length >= 25);
    assert.deepEqual(zhKeys.sort(), enKeys.sort());
    assert.equal(I18N["zh-CN"].updateRegistry, "软件源");
    assert.equal(I18N.en.updateRegistry, "Registry");

    const extractPlaceholders = (text: string) =>
      [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort();

    for (const key of zhKeys) {
      assert.ok(I18N["zh-CN"][key].trim().length > 0, `empty zh-CN key: ${key}`);
      assert.ok(I18N.en[key].trim().length > 0, `empty en key: ${key}`);
      assert.deepEqual(
        extractPlaceholders(I18N["zh-CN"][key]),
        extractPlaceholders(I18N.en[key]),
        `placeholder mismatch for i18n key ${key}`,
      );
    }
  });
});
