import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { describe, it } from "bun:test";
import {
  DEFAULT_UI_BACKGROUND_HANDSHAKE_MS,
  DEFAULT_UI_STARTUP_GRACE_MS,
  runUi,
} from "../src/commands/ui.js";
import { MACOS_APP_BUILD_TIMEOUT_MS } from "../src/lib/macos-app.js";
import { isolated, registerUiTestCleanup, SseReader } from "./helpers/batch-a-ui.js";

registerUiTestCleanup();

describe("baton ui background IPC handshake", () => {
  const uiModulePath = path.resolve(import.meta.dir, "..", "src", "commands", "ui.ts");

  function spawnDaemonChildHarness(options: {
    cwd: string;
    startupGraceMs?: number;
    idleGraceMs?: number;
    heartbeatIntervalMs?: number;
    onSpawn?: (child: ChildProcess, messages: unknown[]) => void;
  }) {
    let spawnedChild: ChildProcess | null = null;
    const ipcMessages: unknown[] = [];

    const spawnBackgroundImpl = ((_cmd: string, args: readonly string[], spawnOpts: Parameters<typeof spawn>[2]) => {
      const uiIdx = args.indexOf("ui");
      const uiArgs = uiIdx >= 0 ? args.slice(uiIdx + 1) : ["--foreground"];
      const runnerFile = path.join(options.cwd, `daemon-runner-${Date.now()}-${Math.random().toString(16).slice(2)}.ts`);
      const runnerScript = [
        `import { runUi } from ${JSON.stringify(uiModulePath)};`,
        `const args = process.argv.slice(2);`,
        `const code = await runUi(args, {`,
        `  cwd: process.cwd(),`,
        `  env: process.env,`,
        `  startupGraceMs: ${options.startupGraceMs ?? 1500},`,
        `  idleGraceMs: ${options.idleGraceMs ?? 80},`,
        `  heartbeatIntervalMs: ${options.heartbeatIntervalMs ?? 0},`,
        `});`,
        `process.exitCode = code;`,
      ].join("\n");
      fs.writeFileSync(runnerFile, runnerScript, "utf8");
      const child = spawn(process.execPath, [runnerFile, ...uiArgs], spawnOpts);
      spawnedChild = child;
      child.on("message", (msg) => {
        ipcMessages.push(msg);
      });
      options.onSpawn?.(child, ipcMessages);
      return child;
    }) as unknown as typeof spawn;

    return {
      spawnBackgroundImpl,
      getChild: () => spawnedChild,
      ipcMessages,
    };
  }

  function waitForChildExit(child: ChildProcess, timeoutMs = 4000): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    if (child.exitCode !== null || child.signalCode !== null) {
      return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error("Timed out waiting for daemon child process to exit"));
      }, timeoutMs);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  it("aligns DEFAULT_UI_BACKGROUND_HANDSHAKE_MS above macOS Swift compile timeout + startup grace + buffer", () => {
    assert.equal(MACOS_APP_BUILD_TIMEOUT_MS, 300_000);
    assert.equal(DEFAULT_UI_STARTUP_GRACE_MS, 15_000);
    assert.ok(
      DEFAULT_UI_BACKGROUND_HANDSHAKE_MS > MACOS_APP_BUILD_TIMEOUT_MS + DEFAULT_UI_STARTUP_GRACE_MS,
      `Expected handshake (${DEFAULT_UI_BACKGROUND_HANDSHAKE_MS}) > compile (${MACOS_APP_BUILD_TIMEOUT_MS}) + grace (${DEFAULT_UI_STARTUP_GRACE_MS})`,
    );
    assert.ok(DEFAULT_UI_BACKGROUND_HANDSHAKE_MS >= 90_000);
  });

  it("fails background startup with clear error when launcher exits with code 23 before SSE connects", async () => {
    const { cwd, env } = isolated();
    const failBrowser = path.join(cwd, "fail-launcher-23.sh");
    fs.writeFileSync(failBrowser, "#!/bin/sh\nexit 23\n", { mode: 0o755 });

    const harness = spawnDaemonChildHarness({ cwd, startupGraceMs: 2000 });
    const stdoutChunks: string[] = [];

    let caught: (Error & { code?: string }) | undefined;
    try {
      await runUi(["--browser", failBrowser, "--port", "0"], {
        cwd,
        env,
        stdout: { write: (s) => stdoutChunks.push(s) },
        spawnBackgroundImpl: harness.spawnBackgroundImpl,
      });
    } catch (error) {
      caught = error as Error & { code?: string };
    }

    assert.ok(caught, "Expected runUi background mode to reject when launcher exits with code 23");
    assert.equal(caught.code, "UI_LAUNCHER_EXIT");
    assert.match(caught.message, /code=23/);
    assert.equal(stdoutChunks.join(""), "");
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_ready"),
      false,
    );
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_error"),
      true,
    );

    const child = harness.getChild();
    assert.ok(child);
    const exit = await waitForChildExit(child);
    assert.equal(exit.code, 23);
  });

  it("fails background startup cleanly when startup grace expires before any SSE client connects", async () => {
    const { cwd, env } = isolated();
    const pidFile = path.join(cwd, "hung-browser.pid");
    const hungBrowser = path.join(cwd, "hung-launcher.sh");
    fs.writeFileSync(
      hungBrowser,
      `#!/bin/sh\necho $$ > ${JSON.stringify(pidFile)}\nsleep 5\n`,
      { mode: 0o755 },
    );

    const harness = spawnDaemonChildHarness({ cwd, startupGraceMs: 120 });
    const stdoutChunks: string[] = [];

    let caught: (Error & { code?: string }) | undefined;
    try {
      await runUi(["--browser", hungBrowser, "--port", "0"], {
        cwd,
        env,
        stdout: { write: (s) => stdoutChunks.push(s) },
        spawnBackgroundImpl: harness.spawnBackgroundImpl,
      });
    } catch (error) {
      caught = error as Error & { code?: string };
    } finally {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        if (Number.isFinite(pid) && pid > 0) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // already exited
          }
        }
      }
    }

    assert.ok(caught, "Expected runUi background mode to reject on startup grace expiration");
    assert.equal(caught.code, "UI_STARTUP_TIMEOUT");
    assert.match(caught.message, /UI_STARTUP_TIMEOUT/);
    assert.equal(stdoutChunks.join(""), "");
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_ready"),
      false,
    );

    const child = harness.getChild();
    assert.ok(child);
    const exit = await waitForChildExit(child);
    assert.equal(exit.code, 1);
  });

  it("defers baton_ui_ready until first SSE connection and keeps daemon alive until idle shutdown", async () => {
    const { cwd, env } = isolated();
    const stateFile = path.join(cwd, "browser-sse-state.json");
    const stopFile = path.join(cwd, "stop-browser");
    const sseBrowser = path.join(cwd, "sse-launcher.sh");

    const browserJs = [
      `import fs from "node:fs";`,
      `const appArg = process.argv.find((a) => a.startsWith("--app="));`,
      `const rawUrl = appArg ? appArg.slice("--app=".length) : "";`,
      `const parsed = new URL(rawUrl);`,
      `const token = parsed.searchParams.get("token") || "";`,
      `const startedAt = Date.now();`,
      `fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({ phase: "launched", startedAt, origin: parsed.origin, token }));`,
      `await new Promise((r) => setTimeout(r, 120));`,
      `const controller = new AbortController();`,
      `const poll = setInterval(() => {`,
      `  if (fs.existsSync(${JSON.stringify(stopFile)})) {`,
      `    clearInterval(poll);`,
      `    controller.abort();`,
      `  }`,
      `}, 20);`,
      `try {`,
      `  const res = await fetch(\`\${parsed.origin}/api/events?token=\${encodeURIComponent(token)}\`, { signal: controller.signal });`,
      `  const reader = res.body.getReader();`,
      `  const first = await reader.read();`,
      `  fs.writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify({`,
      `    phase: "sse_connected",`,
      `    startedAt,`,
      `    sseConnectedAt: Date.now(),`,
      `    origin: parsed.origin,`,
      `    token,`,
      `    firstChunkBytes: first.value ? first.value.byteLength : 0,`,
      `  }));`,
      `  while (true) {`,
      `    const next = await reader.read();`,
      `    if (next.done) break;`,
      `  }`,
      `} catch {`,
      `  // aborted via stopFile`,
      `} finally {`,
      `  clearInterval(poll);`,
      `}`,
    ].join("\n");
    const browserScript = path.join(cwd, "sse-launcher.mjs");
    fs.writeFileSync(browserScript, browserJs, "utf8");
    fs.writeFileSync(
      sseBrowser,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(browserScript)} "$@"\n`,
      { mode: 0o755 },
    );

    let readyAt = 0;
    const harness = spawnDaemonChildHarness({
      cwd,
      startupGraceMs: 2500,
      idleGraceMs: 80,
      onSpawn: (child) => {
        child.on("message", (msg) => {
          if ((msg as { type?: string }).type === "baton_ui_ready") {
            readyAt = Date.now();
          }
        });
      },
    });
    const stdoutChunks: string[] = [];

    const code = await runUi(["--browser", sseBrowser, "--port", "0"], {
      cwd,
      env,
      stdout: { write: (s) => stdoutChunks.push(s) },
      spawnBackgroundImpl: harness.spawnBackgroundImpl,
    });

    assert.equal(code, 0);
    assert.match(stdoutChunks.join(""), /OpenBaton UI listening at http:\/\/127\.0\.0\.1:\d+\/ \(browser: .*, background\)/);

    const deadline = Date.now() + 2000;
    let browserState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as {
      phase: string;
      startedAt: number;
      sseConnectedAt?: number;
      origin: string;
      token: string;
    };
    while (browserState.phase !== "sse_connected" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15));
      browserState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as typeof browserState;
    }
    assert.equal(browserState.phase, "sse_connected");
    assert.ok(browserState.sseConnectedAt && browserState.sseConnectedAt >= browserState.startedAt + 100);
    assert.ok(readyAt > 0, "Expected baton_ui_ready IPC message");
    assert.ok(
      readyAt >= browserState.startedAt + 100,
      `Expected baton_ui_ready (${readyAt}) to wait for delayed SSE connect (startedAt=${browserState.startedAt})`,
    );

    // Daemon must remain alive after parent returns 0 while SSE client is still connected
    const stateRes = await fetch(`${browserState.origin}/api/state`, {
      headers: { "X-Baton-Token": browserState.token },
    });
    assert.equal(stateRes.status, 200);

    // Signal fake browser to close SSE -> daemon should shut down after idleGraceMs
    fs.writeFileSync(stopFile, "stop\n", "utf8");
    const child = harness.getChild();
    assert.ok(child);
    const exit = await waitForChildExit(child);
    assert.equal(exit.code, 0);
    await assert.rejects(
      fetch(`${browserState.origin}/api/state`, {
        headers: { "X-Baton-Token": browserState.token },
      }),
    );
  });

  it("fails background startup when launcher emits spawn error before SSE connects", async () => {
    const { cwd, env } = isolated();
    const nonExecBrowser = path.join(cwd, "non-exec-browser");
    fs.writeFileSync(nonExecBrowser, "#!/bin/sh\nexit 0\n", { mode: 0o644 });

    const harness = spawnDaemonChildHarness({ cwd, startupGraceMs: 2000 });
    let caught: (Error & { code?: string }) | undefined;
    try {
      await runUi(["--browser", nonExecBrowser, "--port", "0"], {
        cwd,
        env,
        stdout: { write: () => {} },
        spawnBackgroundImpl: harness.spawnBackgroundImpl,
      });
    } catch (error) {
      caught = error as Error & { code?: string };
    }

    assert.ok(caught, "Expected runUi background mode to reject on launcher spawn error");
    assert.ok(caught.code);
    assert.equal(
      harness.ipcMessages.some((m) => (m as { type?: string }).type === "baton_ui_ready"),
      false,
    );
    const child = harness.getChild();
    assert.ok(child);
    await waitForChildExit(child);
  });
});
