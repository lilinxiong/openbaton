import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import vm from "node:vm";
import { type ChildProcess } from "node:child_process";
import { describe, it } from "bun:test";
import { run, VERSION } from "../src/cli.js";
import { runConfig } from "../src/commands/config.js";
import { initProject } from "../src/commands/init.js";
import { parseUiArgs, runUi, startUiServer } from "../src/commands/ui.js";
import { loadUiPrefs, saveUiPrefs } from "../src/commands/ui-prefs.js";
import { UI_BROWSER_NOT_FOUND } from "../src/lib/app-window.js";
import { loadConfig, saveConfig } from "../src/lib/config.js";
import { configPath } from "../src/lib/paths.js";
import { renderUiPage } from "../src/ui/page.js";
import { isolated, makeCatalog, openServers, registerUiTestCleanup, SseReader } from "./helpers/batch-a-ui.js";

registerUiTestCleanup();

describe("baton ui CLI args", () => {
  it("parses valid --browser and --port options and rejects invalid input", () => {
    assert.deepEqual(parseUiArgs([]), {});
    assert.deepEqual(parseUiArgs(["--browser", "/usr/bin/chrome", "--port", "4321"]), {
      browser: "/usr/bin/chrome",
      port: 4321,
    });
    assert.deepEqual(parseUiArgs(["--port", "0"]), { port: 0 });
    assert.deepEqual(parseUiArgs(["--port", "65535"]), { port: 65535 });
    assert.deepEqual(parseUiArgs(["--server-only", "--port", "0"]), {
      serverOnly: true,
      port: 0,
    });
    assert.deepEqual(parseUiArgs(["--server-only", "--port", "0", "--auto-shutdown"]), {
      serverOnly: true,
      port: 0,
      autoShutdown: true,
    });

    assert.throws(
      () => parseUiArgs(["--server-only", "--browser", "/usr/bin/chrome"]),
      /--server-only cannot be combined with --browser/,
    );
    assert.throws(
      () => parseUiArgs(["--auto-shutdown"]),
      /--auto-shutdown requires --server-only/,
    );
    assert.throws(() => parseUiArgs(["extra"]), /unknown argument: extra/);
    assert.throws(() => parseUiArgs(["--unknown"]), /unknown option: --unknown/);
    assert.throws(() => parseUiArgs(["--browser"]), /--browser requires a value/);
    assert.throws(() => parseUiArgs(["--browser", "   "]), /--browser must not be empty/);
    assert.throws(() => parseUiArgs(["--port", "-1"]), /0 to 65535/);
    assert.throws(() => parseUiArgs(["--port", "65536"]), /0 to 65535/);
    assert.throws(() => parseUiArgs(["--port", "12.5"]), /0 to 65535/);
    assert.throws(() => parseUiArgs(["--port", "abc"]), /0 to 65535/);
  });
});

describe("CLI dispatch and proxy integration", () => {
  it("dispatches `baton config --ui` and `baton ui` without normal-browser fallback", async () => {
    const { cwd, env } = isolated();
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    // 1. Fails cleanly with UI_BROWSER_NOT_FOUND when no Chromium browser exists
    const missingCode = await run(["config", "--ui", "--browser", "/nonexistent/chromium"], {
      cwd,
      env,
      stdout: { write: (s) => stdoutChunks.push(s) },
      stderr: { write: (s) => stderrChunks.push(s) },
    });
    assert.equal(missingCode, 1);
    assert.match(stderrChunks.join(""), new RegExp(UI_BROWSER_NOT_FOUND));

    // 2. Dispatches `baton config --ui` -> launches --app window and shuts down on SSE disconnect
    const launchedUrls: string[] = [];
    const stdout2: string[] = [];
    const exitCode = await run(["config", "--ui", "--port", "0"], {
      cwd,
      env,
      stdout: { write: (s) => stdout2.push(s) },
      stderr: { write: () => {} },
      idleGraceMs: 60,
      startupGraceMs: 500,
      launchAppWindow: (url) => {
        launchedUrls.push(url);
        const child = new EventEmitter() as ChildProcess;
        const parsed = new URL(url);
        const sseUrl = `${parsed.origin}/api/events?token=${encodeURIComponent(parsed.searchParams.get("token") || "")}`;
        const sse = new SseReader(sseUrl);
        void sse.waitFor((ev) => ev.event === "lifecycle").then(() => {
          setTimeout(() => sse.close(), 30);
        });
        return {
          browser: "/mock/chromium",
          source: "option",
          args: [`--app=${url}`],
          userDataDir: path.join(cwd, "profile"),
          child,
        };
      },
    });
    assert.equal(exitCode, 0);
    assert.equal(launchedUrls.length, 1);
    assert.match(launchedUrls[0], /^http:\/\/127\.0\.0\.1:\d+\/\?token=[0-9a-f]{64}$/);
    assert.match(stdout2.join(""), /OpenBaton UI listening at http:\/\/127\.0\.0\.1:\d+\//);

    // 3. `runUi` closes after startupGraceMs if child exits 0 before any SSE client connects
    const noSseCode = await runUi(["--port", "0"], {
      cwd,
      env,
      stdout: { write: () => {} },
      startupGraceMs: 60,
      launchAppWindow: (url) => {
        const child = new EventEmitter() as ChildProcess;
        setTimeout(() => child.emit("exit", 0, null), 10);
        return {
          browser: "/mock/chromium",
          source: "option",
          args: [`--app=${url}`],
          userDataDir: path.join(cwd, "profile"),
          child,
        };
      },
    });
    assert.equal(noSseCode, 0);

    // 3b. `runUi` closes after startupGraceMs even if browser process stays alive without connecting SSE
    const hungBrowserCode = await Promise.race([
      runUi(["--port", "0"], {
        cwd,
        env,
        stdout: { write: () => {} },
        startupGraceMs: 60,
        launchAppWindow: (url) => {
          const child = new EventEmitter() as ChildProcess;
          return {
            browser: "/mock/chromium",
            source: "option",
            args: [`--app=${url}`],
            userDataDir: path.join(cwd, "profile"),
            child,
          };
        },
      }),
      new Promise<number>((_, reject) =>
        setTimeout(() => reject(new Error("runUi hung when browser never connected SSE")), 2000),
      ),
    ]);
    assert.equal(hungBrowserCode, 0);

    // 3c. `runUi` returns non-zero when browser exits non-zero before SSE connects
    const crashedBrowserCode = await runUi(["--port", "0"], {
      cwd,
      env,
      stdout: { write: () => {} },
      startupGraceMs: 500,
      launchAppWindow: (url) => {
        const child = new EventEmitter() as ChildProcess;
        setTimeout(() => child.emit("exit", 2, null), 10);
        return {
          browser: "/mock/chromium",
          source: "option",
          args: [`--app=${url}`],
          userDataDir: path.join(cwd, "profile"),
          child,
        };
      },
    });
    assert.equal(crashedBrowserCode, 2);

    // 4. Regular `baton config` without --ui remains intact
    await initProject(cwd, { env, cli: "alpha" });
    const cfgOut: string[] = [];
    const cfgCode = await runConfig(
      ["--cli", "alpha", "--execution-model", "alpha-fast", "--enable", "--json"],
      {
        cwd,
        env,
        stdout: { write: (s) => cfgOut.push(s) },
        adapterProvider: (cli) => ({ discoverModels: async () => makeCatalog(cli) }),
      },
    );
    assert.equal(cfgCode, 0);
    assert.deepEqual(loadConfig(cwd, { env }).cli.alpha?.execution_models, ["alpha-fast"]);
  });

  it("injects effective proxy env into `baton models` when initialized and ignores BATON_NOT_INITIALIZED", async () => {
    const { cwd, env } = isolated();
    const seenEnvs: Array<NodeJS.ProcessEnv | undefined> = [];

    // 1. Uninitialized home: does not fail with BATON_NOT_INITIALIZED
    const out1: string[] = [];
    const code1 = await run(["models", "--host", "alpha", "--json"], {
      cwd,
      env,
      stdout: { write: (s) => out1.push(s) },
      stderr: { write: () => {} },
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          return makeCatalog(cli);
        },
      }),
    });
    assert.equal(code1, 0);
    assert.equal(seenEnvs[0]?.HTTP_PROXY, undefined);

    // 2. Initialized with global proxy & per-CLI direct override
    await initProject(cwd, { env });
    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: {
          enabled: true,
          http_proxy: "http://127.0.0.1:7890",
          https_proxy: "https://127.0.0.1:7891",
          no_proxy: "localhost",
        },
        cli: {
          alpha: { enabled: true },
          beta: { enabled: true, proxy: { mode: "direct" } },
        },
      },
      { env },
    );

    const code2 = await run(["models", "--host", "alpha", "--json"], {
      cwd,
      env,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          return makeCatalog(cli);
        },
      }),
    });
    assert.equal(code2, 0);
    assert.equal(seenEnvs[1]?.HTTP_PROXY, "http://127.0.0.1:7890");
    assert.equal(seenEnvs[1]?.HTTPS_PROXY, "https://127.0.0.1:7891");
    assert.equal(seenEnvs[1]?.NO_PROXY, "localhost");

    const code3 = await run(["models", "--host", "beta", "--json"], {
      cwd,
      env,
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      adapterProvider: (cli) => ({
        discoverModels: async (opts) => {
          seenEnvs.push(opts?.env);
          return makeCatalog(cli);
        },
      }),
    });
    assert.equal(code3, 0);
    assert.equal(seenEnvs[2]?.HTTP_PROXY, undefined);
    assert.equal(seenEnvs[2]?.HTTPS_PROXY, undefined);
  });

  it("serves repository logo at /favicon.png and supports --foreground & background IPC handshake", async () => {
    const { cwd, env } = isolated();
    assert.deepEqual(parseUiArgs(["--foreground", "--port", "0"]), { foreground: true, port: 0 });

    // 1. Verify /favicon.png serves PNG bytes and /api/ui-prefs persists lang across random ports
    const srv = await startUiServer({ cwd, env, autoShutdown: false, heartbeatIntervalMs: 0 });
    try {
      const iconRes = await fetch(`${srv.origin}/favicon.png`);
      assert.equal(iconRes.status, 200);
      assert.equal(iconRes.headers.get("content-type"), "image/png");
      const bytes = new Uint8Array(await iconRes.arrayBuffer());
      assert.equal(bytes[0], 0x89);
      assert.equal(bytes[1], 0x50); // P
      assert.equal(bytes[2], 0x4e); // N
      assert.equal(bytes[3], 0x47); // G

      const prefPut = await fetch(`${srv.origin}/api/ui-prefs`, {
        method: "PUT",
        headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
        body: JSON.stringify({ lang: "en" }),
      });
      assert.equal(prefPut.status, 200);
      assert.deepEqual(await prefPut.json(), { ok: true, uiPrefs: { lang: "en" } });

      const badPref = await fetch(`${srv.origin}/api/ui-prefs`, {
        method: "PUT",
        headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
        body: JSON.stringify({ lang: "fr" }),
      });
      assert.equal(badPref.status, 400);
    } finally {
      await srv.close();
    }

    const srv2 = await startUiServer({ cwd, env, autoShutdown: false, heartbeatIntervalMs: 0 });
    try {
      const stateRes = await fetch(`${srv2.origin}/api/state`, {
        headers: { "X-Baton-Token": srv2.token },
      });
      const stateBody = (await stateRes.json()) as { uiPrefs?: { lang?: string } };
      assert.deepEqual(stateBody.uiPrefs, { lang: "en" });

      const htmlRes = await fetch(srv2.url);
      const html = await htmlRes.text();
      assert.ok(html.includes('"lang":"en"'));
    } finally {
      await srv2.close();
    }

    // 2. Verify default background mode spawns detached --foreground child and handles IPC ready
    const fakeBrowser = path.join(cwd, "fake-chromium");
    fs.writeFileSync(fakeBrowser, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const spawnCalls: Array<{ args: readonly string[]; detached?: boolean }> = [];
    let disconnected = false;
    let unreffed = false;
    const stdoutChunks: string[] = [];

    const code = await runUi(["--browser", fakeBrowser], {
      cwd,
      env,
      stdout: { write: (s) => stdoutChunks.push(s) },
      spawnBackgroundImpl: ((_cmd: string, args: readonly string[], opts: { detached?: boolean }) => {
        spawnCalls.push({ args, detached: opts?.detached });
        const fakeChild = new EventEmitter() as EventEmitter & {
          disconnect: () => void;
          unref: () => void;
          kill: () => void;
        };
        fakeChild.disconnect = () => {
          disconnected = true;
        };
        fakeChild.unref = () => {
          unreffed = true;
        };
        fakeChild.kill = () => {};
        queueMicrotask(() => {
          fakeChild.emit("message", {
            type: "baton_ui_ready",
            origin: "http://127.0.0.1:45678",
            browser: fakeBrowser,
          });
        });
        return fakeChild as never;
      }) as never,
    });

    assert.equal(code, 0);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].detached, true);
    assert.ok(spawnCalls[0].args.includes("--foreground"));
    assert.ok(disconnected);
    assert.ok(unreffed);
    assert.match(stdoutChunks.join(""), /background/);
  });
});

describe("renderUiPage and Vite static assets", () => {
  it("injects escaped bootstrap config, lang, theme, title, and same-origin Vite assets", () => {
    const html = renderUiPage({
      token: "tok</script><img onerror=1>",
      version: "2.3.0",
      initialLang: "en",
      initialTheme: "dark",
      initialInsightsRefreshSec: 30,
      initialInsightsPageSize: 20,
      initialActiveTab: "__insights__",
    });

    assert.match(html, /<html lang="en" data-theme="dark"/);
    assert.match(html, /<title>OpenBaton<\/title>/);
    assert.match(html, /src="\/assets\/[^"]+\.js"/);
    assert.match(html, /href="\/assets\/[^"]+\.css"/);
    assert.doesNotMatch(html, /https?:\/\//i);
    assert.ok(!html.includes("tok</script>"), "bootstrap JSON must escape </script>");
    assert.ok(html.includes("window.__BATON_BOOTSTRAP__ ="));
    assert.ok(html.includes(`"insightsRefreshSec":30`));
    assert.ok(html.includes(`"insightsPageSize":20`));
    assert.ok(html.includes(`"activeTab":"__insights__"`));
  });

  it("serves built Vite /assets/* with proper Content-Type and blocks path traversal", async () => {
    const { cwd, env } = isolated();
    const server = await startUiServer({ cwd, env, port: 0, autoShutdown: false, heartbeatIntervalMs: 0 });
    try {
      const html = renderUiPage({ token: server.token, version: "2.3.0", initialLang: "zh-CN" });
      const jsMatch = /src="(\/assets\/[^"]+\.js)"/.exec(html);
      const cssMatch = /href="(\/assets\/[^"]+\.css)"/.exec(html);
      assert.ok(jsMatch?.[1], "expected built JS asset path");
      assert.ok(cssMatch?.[1], "expected built CSS asset path");

      const jsRes = await fetch(`${server.origin}${jsMatch[1]}`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") || "", /javascript/);
      assert.equal(jsRes.headers.get("x-content-type-options"), "nosniff");
      assert.ok((await jsRes.text()).length > 1000);

      const cssRes = await fetch(`${server.origin}${cssMatch[1]}`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") || "", /text\/css/);
      assert.ok((await cssRes.text()).length > 100);

      const traversalRes = await fetch(`${server.origin}/assets/..%2F..%2Fpackage.json`);
      assert.equal(traversalRes.status, 404);

      const missingRes = await fetch(`${server.origin}/assets/does-not-exist.js`);
      assert.equal(missingRes.status, 404);

      const postRes = await fetch(`${server.origin}${jsMatch[1]}`, { method: "POST" });
      assert.equal(postRes.status, 405);

      const unauthAbout = await fetch(`${server.origin}/api/about`);
      assert.equal(unauthAbout.status, 401);

      const aboutRes = await fetch(`${server.origin}/api/about`, {
        headers: { "X-Baton-Token": server.token },
      });
      assert.equal(aboutRes.status, 200);
      const aboutData = (await aboutRes.json()) as {
        name: string;
        packageName: string;
        license: string;
        configDir: string;
        serverOrigin: string;
        adapters: Array<{ id: string }>;
      };
      assert.equal(aboutData.name, "OpenBaton");
      assert.equal(aboutData.packageName, "@zhouliuya/openbaton");
      assert.equal(aboutData.license, "MIT");
      assert.ok(aboutData.configDir.length > 0);
      assert.equal(aboutData.serverOrigin, server.origin);
      assert.ok(Array.isArray(aboutData.adapters));
    } finally {
      await server.close();
    }
  });
});

describe("webInspector ui-prefs persistence and validation", () => {
  it("reads/writes boolean webInspector, ignores invalid disk values, and rejects non-boolean writes with 400", async () => {
    const { home, cwd, env } = isolated();
    assert.deepEqual(loadUiPrefs(env), {});

    const savedTrue = saveUiPrefs(env, { webInspector: true });
    assert.equal(savedTrue.webInspector, true);
    assert.equal(loadUiPrefs(env).webInspector, true);

    const savedFalse = saveUiPrefs(env, { webInspector: false });
    assert.equal(savedFalse.webInspector, false);
    assert.equal(loadUiPrefs(env).webInspector, false);

    assert.throws(() => saveUiPrefs(env, { webInspector: "true" as unknown as boolean }), /Invalid webInspector/);

    // Invalid value on disk is ignored on read
    fs.writeFileSync(
      path.join(home, ".baton", "ui-prefs.json"),
      JSON.stringify({ lang: "en", webInspector: "yes" }),
      "utf8",
    );
    assert.deepEqual(loadUiPrefs(env), { lang: "en" });

    // HTTP PUT /api/ui-prefs validation & bootstrap injection
    const srv = await startUiServer({ cwd, env, port: 0, autoShutdown: false, heartbeatIntervalMs: 0 });
    openServers.push(srv);

    const htmlDefault = await (await fetch(srv.url)).text();
    assert.ok(htmlDefault.includes('"webInspector":false'));

    for (const invalidVal of ["true", 1, null, {}]) {
      const badRes = await fetch(`${srv.origin}/api/ui-prefs`, {
        method: "PUT",
        headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
        body: JSON.stringify({ webInspector: invalidVal }),
      });
      assert.equal(badRes.status, 400);
    }

    const putTrue = await fetch(`${srv.origin}/api/ui-prefs`, {
      method: "PUT",
      headers: { "X-Baton-Token": srv.token, "Content-Type": "application/json" },
      body: JSON.stringify({ webInspector: true }),
    });
    assert.equal(putTrue.status, 200);
    assert.deepEqual(await putTrue.json(), { ok: true, uiPrefs: { lang: "en", webInspector: true } });

    const stateRes = await fetch(`${srv.origin}/api/state`, {
      headers: { "X-Baton-Token": srv.token },
    });
    const stateBody = (await stateRes.json()) as { uiPrefs?: { webInspector?: boolean } };
    assert.equal(stateBody.uiPrefs?.webInspector, true);

    const htmlEnabled = await (await fetch(srv.url)).text();
    assert.ok(htmlEnabled.includes('"webInspector":true'));
  });
});
