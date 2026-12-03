import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import {
  buildAppWindowArgs,
  launchAppWindow,
  resolveChromiumBrowser,
  resolveUiProfileDir,
  UI_BROWSER_NOT_FOUND,
} from "../src/lib/app-window.js";
import {
  ensureMacOsAppBundle,
  isMacOsNativeShellAvailable,
  MACOS_APP_BUILD_TIMEOUT_MS,
  resolveMacOsAppBinary,
  resolveMacOsAppBundleDir,
} from "../src/lib/macos-app.js";
import type { CodedError } from "../src/types.js";

function makeExists(paths: readonly string[]) {
  const allowed = new Set(paths);
  return (target: string) => allowed.has(target);
}

describe("app-window browser discovery", () => {
  it("prefers explicit browser option over BATON_UI_BROWSER and candidates", () => {
    const explicit = "/custom/bin/my-chromium";
    const envBrowser = "/env/bin/chrome";
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

    const match = resolveChromiumBrowser({
      browser: explicit,
      env: { HOME: "/tmp/home", BATON_UI_BROWSER: envBrowser },
      platform: "darwin",
      existsSync: makeExists([explicit, envBrowser, macChrome]),
    });

    assert.deepEqual(match, { executable: explicit, source: "option" });
  });

  it("resolves macOS .app bundle path when passed explicitly", () => {
    const bundle = "/Applications/Custom Chromium.app";
    const binary = "/Applications/Custom Chromium.app/Contents/MacOS/Custom Chromium";

    const match = resolveChromiumBrowser({
      browser: bundle,
      env: { HOME: "/tmp/home" },
      platform: "darwin",
      existsSync: makeExists([binary]),
    });

    assert.deepEqual(match, { executable: binary, source: "option" });

    // Trailing slash (e.g. shell tab-completion) and case-insensitive .APP suffix
    const trailingMatch = resolveChromiumBrowser({
      browser: "/Applications/Custom Chromium.app/",
      env: { HOME: "/tmp/home" },
      platform: "darwin",
      existsSync: makeExists([binary]),
    });
    assert.deepEqual(trailingMatch, { executable: binary, source: "option" });

    const upperBinary = "/Applications/Custom Chromium.APP/Contents/MacOS/Custom Chromium";
    const upperMatch = resolveChromiumBrowser({
      browser: "/Applications/Custom Chromium.APP//",
      env: { HOME: "/tmp/home" },
      platform: "darwin",
      existsSync: makeExists([upperBinary]),
    });
    assert.deepEqual(upperMatch, { executable: upperBinary, source: "option" });
  });

  it("uses BATON_UI_BROWSER when explicit option is absent", () => {
    const envBrowser = "/opt/browsers/brave";
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

    const match = resolveChromiumBrowser({
      env: { HOME: "/tmp/home", BATON_UI_BROWSER: envBrowser },
      platform: "darwin",
      existsSync: makeExists([envBrowser, macChrome]),
    });

    assert.deepEqual(match, { executable: envBrowser, source: "env" });
  });

  it("resolves BATON_UI_BROWSER command name via PATH", () => {
    const match = resolveChromiumBrowser({
      env: { HOME: "/tmp/home", PATH: "/usr/local/bin:/opt/chrome/bin", BATON_UI_BROWSER: "chromium" },
      platform: "linux",
      existsSync: makeExists(["/opt/chrome/bin/chromium"]),
    });

    assert.deepEqual(match, { executable: "/opt/chrome/bin/chromium", source: "env" });
  });

  it("ignores whitespace-only BATON_UI_BROWSER and falls back to candidates", () => {
    const macEdge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    const match = resolveChromiumBrowser({
      env: { HOME: "/tmp/home", BATON_UI_BROWSER: "   " },
      platform: "darwin",
      existsSync: makeExists([macEdge]),
    });

    assert.deepEqual(match, { executable: macEdge, source: "candidate" });
  });

  it("discovers macOS candidates in Chrome -> Edge -> Brave -> Chromium -> Vivaldi order", () => {
    const edge = "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge";
    const brave = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
    const chromium = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    const vivaldi = "/Applications/Vivaldi.app/Contents/MacOS/Vivaldi";

    assert.equal(
      resolveChromiumBrowser({
        env: { HOME: "/tmp/home" },
        platform: "darwin",
        existsSync: makeExists([vivaldi, chromium, brave, edge]),
      }).executable,
      edge,
    );
    assert.equal(
      resolveChromiumBrowser({
        env: { HOME: "/tmp/home" },
        platform: "darwin",
        existsSync: makeExists([vivaldi, chromium, brave]),
      }).executable,
      brave,
    );
    assert.equal(
      resolveChromiumBrowser({
        env: { HOME: "/tmp/home" },
        platform: "darwin",
        existsSync: makeExists([vivaldi, chromium]),
      }).executable,
      chromium,
    );
    assert.equal(
      resolveChromiumBrowser({
        env: { HOME: "/tmp/home" },
        platform: "darwin",
        existsSync: makeExists([vivaldi]),
      }).executable,
      vivaldi,
    );
  });

  it("discovers Windows candidates in Edge -> Chrome -> Brave order", () => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const chrome = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
    const brave = "C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe";
    const env = {
      USERPROFILE: "C:\\Users\\tester",
      PROGRAMFILES: "C:\\Program Files",
      "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      LOCALAPPDATA: "C:\\Users\\tester\\AppData\\Local",
    };

    assert.equal(
      resolveChromiumBrowser({ env, platform: "win32", existsSync: makeExists([brave, chrome, edge]) }).executable,
      edge,
    );
    assert.equal(
      resolveChromiumBrowser({ env, platform: "win32", existsSync: makeExists([brave, chrome]) }).executable,
      chrome,
    );
    assert.equal(
      resolveChromiumBrowser({ env, platform: "win32", existsSync: makeExists([brave]) }).executable,
      brave,
    );
  });

  it("discovers Linux candidates in documented priority order", () => {
    const env = { HOME: "/tmp/home", PATH: "/usr/local/bin:/usr/bin" };
    assert.equal(
      resolveChromiumBrowser({
        env,
        platform: "linux",
        existsSync: makeExists([
          "/usr/bin/brave-browser",
          "/usr/bin/microsoft-edge",
          "/usr/bin/chromium-browser",
          "/usr/bin/chromium",
          "/usr/bin/google-chrome-stable",
          "/usr/local/bin/google-chrome",
        ]),
      }).executable,
      "/usr/local/bin/google-chrome",
    );
    assert.equal(
      resolveChromiumBrowser({
        env,
        platform: "linux",
        existsSync: makeExists([
          "/usr/bin/brave-browser",
          "/usr/bin/microsoft-edge",
          "/usr/bin/chromium-browser",
          "/usr/bin/chromium",
          "/usr/bin/google-chrome-stable",
        ]),
      }).executable,
      "/usr/bin/google-chrome-stable",
    );
    assert.equal(
      resolveChromiumBrowser({
        env,
        platform: "linux",
        existsSync: makeExists(["/usr/bin/brave-browser", "/usr/bin/microsoft-edge"]),
      }).executable,
      "/usr/bin/microsoft-edge",
    );
  });

  it("fails closed with UI_BROWSER_NOT_FOUND when no browser exists or explicit override is invalid", () => {
    let missingErr: CodedError | undefined;
    try {
      resolveChromiumBrowser({
        env: { HOME: "/tmp/empty", PATH: "" },
        platform: "linux",
        existsSync: () => false,
      });
    } catch (err) {
      missingErr = err as CodedError;
    }
    assert.ok(missingErr);
    assert.equal(missingErr.code, UI_BROWSER_NOT_FOUND);
    assert.match(missingErr.message, /BATON_UI_BROWSER/);
    assert.match(missingErr.message, /--app/);

    // Explicit invalid override must NOT fall back to candidates.
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    let overrideErr: CodedError | undefined;
    try {
      resolveChromiumBrowser({
        browser: "/nonexistent/browser",
        env: { HOME: "/tmp/home", BATON_UI_BROWSER: macChrome },
        platform: "darwin",
        existsSync: makeExists([macChrome]),
      });
    } catch (err) {
      overrideErr = err as CodedError;
    }
    assert.ok(overrideErr);
    assert.equal(overrideErr.code, UI_BROWSER_NOT_FOUND);
    assert.match(overrideErr.message, /\/nonexistent\/browser/);
  });
});

describe("app-window launch args and process spawning", () => {
  it("builds required standalone --app flags and ~/.baton/ui-profile dir", () => {
    const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-home-"));
    try {
      const env = { HOME: tempHome };
      const profileDir = resolveUiProfileDir(env);
      assert.equal(profileDir, path.join(tempHome, ".baton", "ui-profile"));

      const args = buildAppWindowArgs("http://127.0.0.1:43210/?token=abc", { env });
      assert.deepEqual(args, [
        "--app=http://127.0.0.1:43210/?token=abc",
        `--user-data-dir=${profileDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-features=Translate",
        "--window-size=980,720",
      ]);
    } finally {
      fs.rmSync(tempHome, { recursive: true, force: true });
    }
  });

  it("spawns resolved Chromium executable directly with --app flags and never falls back to open/xdg-open", () => {
    const calls: Array<{ command: string; args: readonly string[]; options: unknown }> = [];
    const fakeChild = { pid: 12345 } as never;
    const browserPath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const env = { HOME: "/tmp/baton-home-test" };

    const result = launchAppWindow("http://127.0.0.1:51234", {
      env,
      platform: "darwin",
      existsSync: makeExists([browserPath]),
      spawnImpl: ((command: string, args: readonly string[], options: unknown) => {
        calls.push({ command, args, options });
        return fakeChild;
      }) as never,
    });

    assert.equal(calls.length, 1);
    assert.equal(calls[0].command, browserPath);
    assert.ok(!["open", "xdg-open", "cmd", "powershell"].includes(calls[0].command));
    assert.deepEqual(calls[0].args, [
      "--app=http://127.0.0.1:51234",
      `--user-data-dir=${path.join("/tmp/baton-home-test", ".baton", "ui-profile")}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-features=Translate",
      "--window-size=980,720",
    ]);
    assert.equal((calls[0].options as { env?: NodeJS.ProcessEnv }).env, env);
    assert.equal(result.browser, browserPath);
    assert.equal(result.source, "candidate");
    assert.equal(result.child, fakeChild);
  });

  it("throws UI_BROWSER_NOT_FOUND without spawning any fallback browser tab", () => {
    let spawned = false;
    assert.throws(
      () =>
        launchAppWindow("http://127.0.0.1:51234", {
          env: { HOME: "/tmp/empty", PATH: "" },
          platform: "linux",
          existsSync: () => false,
          spawnImpl: (() => {
            spawned = true;
            return {} as never;
          }) as never,
        }),
      (err: CodedError) => err.code === UI_BROWSER_NOT_FOUND,
    );
    assert.equal(spawned, false);
  });

  it("resolves macOS native OpenBaton.app bundle paths and returns null on non-darwin", () => {
    const env = { HOME: "/tmp/baton-macos-app-test" };
    assert.equal(MACOS_APP_BUILD_TIMEOUT_MS, 60_000);
    assert.equal(resolveMacOsAppBundleDir(env), "/tmp/baton-macos-app-test/.baton/OpenBaton.app");
    assert.equal(
      resolveMacOsAppBinary(env),
      "/tmp/baton-macos-app-test/.baton/OpenBaton.app/Contents/MacOS/OpenBaton",
    );
    assert.equal(isMacOsNativeShellAvailable(env, "linux"), false);
    assert.equal(isMacOsNativeShellAvailable(env, "win32"), false);
    assert.equal(ensureMacOsAppBundle({ env, platform: "linux" }), null);
  });
});
