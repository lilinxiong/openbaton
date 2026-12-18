import assert from "node:assert/strict";
import path from "node:path";
import { PassThrough } from "node:stream";
import { spawn, type ChildProcess } from "node:child_process";
import { describe, it } from "bun:test";
import { runUi } from "../src/commands/ui.js";
import { isolated, registerUiTestCleanup } from "./helpers/batch-a-ui.js";

registerUiTestCleanup();

describe("baton ui --server-only hosted mode", () => {
  it("emits single-line baton_ui_ready JSON, keeps running after SSE disconnect, and exits cleanly on stdin EOF", async () => {
    const { cwd, env } = isolated();
    const stdoutLines: string[] = [];
    const stdin = new PassThrough();

    let resolveReady!: (payload: {
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }) => void;
    const readyPromise = new Promise<{
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }>((resolve) => {
      resolveReady = resolve;
    });

    const runPromise = runUi(["--server-only", "--port", "0"], {
      cwd,
      env,
      stdin,
      idleGraceMs: 40,
      heartbeatIntervalMs: 0,
      stdout: {
        write: (chunk) => {
          stdoutLines.push(chunk);
          const trimmed = chunk.trim();
          if (trimmed.startsWith("{")) {
            resolveReady(JSON.parse(trimmed));
          }
        },
      },
    });

    const ready = await readyPromise;
    assert.equal(ready.type, "baton_ui_ready");
    assert.equal(ready.origin, `http://127.0.0.1:${ready.port}`);
    assert.equal(ready.url, `${ready.origin}/?token=${encodeURIComponent(ready.token)}`);
    assert.equal(ready.token.length, 64);
    assert.equal(ready.pid, process.pid);
    assert.equal(stdoutLines.length, 1);

    // Connect and disconnect an SSE client; server must NOT auto-shutdown
    const sseController = new AbortController();
    const sseRes = await fetch(`${ready.origin}/api/events`, {
      headers: { "X-Baton-Token": ready.token },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    await reader.read();
    sseController.abort();
    await reader.cancel().catch(() => {});

    // Wait longer than idleGraceMs (40ms) and verify server still answers requests
    await new Promise((resolve) => setTimeout(resolve, 120));
    const stateRes = await fetch(`${ready.origin}/api/state`, {
      headers: { "X-Baton-Token": ready.token },
    });
    assert.equal(stateRes.status, 200);

    // Closing stdin triggers graceful shutdown
    stdin.end();
    const exitCode = await runPromise;
    assert.equal(exitCode, 0);
  });

  it("handles real subprocess startup, SIGTERM, and stdin EOF cleanly", async () => {
    const { cwd, env } = isolated();
    const cliEntry = path.resolve(import.meta.dir, "..", "bin", "baton.ts");

    const spawnServerOnly = () => {
      const child = spawn(process.execPath, [cliEntry, "ui", "--server-only", "--port", "0"], {
        cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const readyPromise = new Promise<{
        type: string;
        origin: string;
        url: string;
        port: number;
        token: string;
        pid: number;
      }>((resolve, reject) => {
        let buf = "";
        const timer = setTimeout(() => reject(new Error("Timed out waiting for baton_ui_ready")), 8000);
        child.stdout!.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          const nl = buf.indexOf("\n");
          if (nl >= 0) {
            const line = buf.slice(0, nl).trim();
            clearTimeout(timer);
            resolve(JSON.parse(line));
          }
        });
        child.once("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          reject(new Error(`Server exited early (code=${code}, signal=${signal})`));
        });
      });
      return { child, readyPromise };
    };

    const waitExit = (child: ChildProcess) =>
      new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill("SIGKILL");
          reject(new Error("Timed out waiting for server-only child exit"));
        }, 5000);
        child.once("exit", (code, signal) => {
          clearTimeout(timer);
          resolve({ code, signal });
        });
      });

    // 1. Subprocess exits cleanly on stdin EOF
    const first = spawnServerOnly();
    const ready1 = await first.readyPromise;
    assert.equal(ready1.type, "baton_ui_ready");
    assert.equal(ready1.pid, first.child.pid);
    const page1 = await fetch(ready1.url);
    assert.equal(page1.status, 200);
    first.child.stdin!.end();
    const exit1 = await waitExit(first.child);
    assert.equal(exit1.code, 0);

    // 2. Subprocess exits cleanly on SIGTERM
    const second = spawnServerOnly();
    const ready2 = await second.readyPromise;
    assert.equal(ready2.type, "baton_ui_ready");
    second.child.kill("SIGTERM");
    const exit2 = await waitExit(second.child);
    assert.equal(exit2.code, 0);
  });

  it("supports --server-only --auto-shutdown: emits ready JSON, skips stdin EOF exit, and shuts down after SSE disconnect", async () => {
    const { cwd, env } = isolated();
    const stdoutLines: string[] = [];
    const stdin = new PassThrough();

    let resolveReady!: (payload: {
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }) => void;
    const readyPromise = new Promise<{
      type: string;
      origin: string;
      url: string;
      port: number;
      token: string;
      pid: number;
    }>((resolve) => {
      resolveReady = resolve;
    });

    const runPromise = runUi(["--server-only", "--port", "0", "--auto-shutdown"], {
      cwd,
      env,
      stdin,
      idleGraceMs: 40,
      startupGraceMs: 2000,
      heartbeatIntervalMs: 0,
      stdout: {
        write: (chunk) => {
          stdoutLines.push(chunk);
          const trimmed = chunk.trim();
          if (trimmed.startsWith("{")) {
            resolveReady(JSON.parse(trimmed));
          }
        },
      },
    });

    const ready = await readyPromise;
    assert.equal(ready.type, "baton_ui_ready");
    assert.equal(stdoutLines.length, 1);

    // Closing stdin must NOT close a --server-only --auto-shutdown server
    stdin.end();
    await new Promise((resolve) => setTimeout(resolve, 60));
    const stateRes = await fetch(`${ready.origin}/api/state`, {
      headers: { "X-Baton-Token": ready.token },
    });
    assert.equal(stateRes.status, 200);

    // Connect then disconnect SSE; server must auto-shutdown after idleGraceMs
    const sseController = new AbortController();
    const sseRes = await fetch(`${ready.origin}/api/events`, {
      headers: { "X-Baton-Token": ready.token },
      signal: sseController.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    await reader.read();
    sseController.abort();
    await reader.cancel().catch(() => {});

    const exitCode = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for --auto-shutdown server exit")), 2000),
      ),
    ]);
    assert.equal(exitCode, 0);
  });

  it("closes --server-only --auto-shutdown after startupGraceMs if no SSE client connects", async () => {
    const { cwd, env } = isolated();
    const runPromise = runUi(["--server-only", "--port", "0", "--auto-shutdown"], {
      cwd,
      env,
      idleGraceMs: 40,
      startupGraceMs: 60,
      heartbeatIntervalMs: 0,
      stdout: { write: () => {} },
    });

    const exitCode = await Promise.race([
      runPromise,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Timed out waiting for startupGraceMs shutdown")), 2000),
      ),
    ]);
    assert.equal(exitCode, 0);
  });
});
