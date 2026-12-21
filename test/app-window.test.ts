import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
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
  buildMacOsLauncherMetadata,
  defaultMacOsApplicationsDir,
  ensureMacOsAppBundle,
  installMacOsAppBundle,
  isMacOsNativeShellAvailable,
  MACOS_APP_BUILD_TIMEOUT_MS,
  MACOS_APP_SHELL_VERSION,
  openMacOsAppBundle,
  resolveInstalledMacOsAppBinary,
  resolveInstalledMacOsAppBundleDir,
  resolveMacOsAppBinary,
  resolveMacOsAppBundleDir,
  SWIFT_APP_SOURCE,
  SWIFT_APP_SOURCE_FILES,
  uninstallMacOsAppBundle,
} from "../src/lib/macos-app.js";
import { runApp } from "../src/commands/app.js";
import { run } from "../src/cli.js";
import { packageRoot } from "../src/lib/paths.js";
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
    assert.equal(MACOS_APP_BUILD_TIMEOUT_MS, 300_000);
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

describe("standalone macOS OpenBaton.app management", () => {
  it("resolves ~/Applications/OpenBaton.app by default and supports custom --dir", () => {
    const env = { HOME: "/tmp/baton-apps-home" };
    assert.equal(defaultMacOsApplicationsDir(env), "/tmp/baton-apps-home/Applications");
    assert.equal(
      resolveInstalledMacOsAppBundleDir(env),
      "/tmp/baton-apps-home/Applications/OpenBaton.app",
    );
    assert.equal(
      resolveInstalledMacOsAppBinary(env),
      "/tmp/baton-apps-home/Applications/OpenBaton.app/Contents/MacOS/OpenBaton",
    );
    assert.equal(
      resolveInstalledMacOsAppBundleDir(env, "/tmp/custom-apps"),
      "/tmp/custom-apps/OpenBaton.app",
    );
    assert.equal(
      resolveInstalledMacOsAppBinary(env, "/tmp/custom-apps"),
      "/tmp/custom-apps/OpenBaton.app/Contents/MacOS/OpenBaton",
    );
  });

  it("builds launcher metadata capturing package root, cli entry, and PATH", () => {
    const meta = buildMacOsLauncherMetadata({ HOME: "/tmp/h", PATH: "/opt/homebrew/bin:/usr/bin" });
    assert.equal(meta.version, 1);
    assert.ok(meta.packageRoot.length > 0);
    assert.ok(
      meta.cliEntry.endsWith(path.join("dist", "bin", "baton.js")) ||
        meta.cliEntry.endsWith(path.join("bin", "baton.ts")),
    );
    assert.equal(meta.installPathEnv, "/opt/homebrew/bin:/usr/bin");
  });

  it("rejects install, uninstall, and open cleanly on non-darwin platforms", () => {
    const env = { HOME: "/tmp/baton-non-darwin" };
    assert.throws(
      () => installMacOsAppBundle({ env, platform: "linux" }),
      (err: CodedError) => err.code === "MACOS_APP_UNSUPPORTED_PLATFORM",
    );
    assert.throws(
      () => uninstallMacOsAppBundle({ env, platform: "win32" }),
      (err: CodedError) => err.code === "MACOS_APP_UNSUPPORTED_PLATFORM",
    );
    assert.throws(
      () => openMacOsAppBundle({ env, platform: "linux" }),
      (err: CodedError) => err.code === "MACOS_APP_UNSUPPORTED_PLATFORM",
    );
  });

  it("falls back from native shell on macOS 15, rejects install and opens installed legacy bundles", () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-macos-legacy-"));
    try {
      const env = { HOME: tempDir };
      const executable = resolveMacOsAppBinary(env);
      fs.mkdirSync(path.dirname(executable), { recursive: true });
      fs.writeFileSync(executable, "cached app", "utf8");

      const legacy = { env, platform: "darwin" as const, darwinRelease: "24.6.0" };
      assert.equal(isMacOsNativeShellAvailable(env, "darwin", "24.6.0"), false);
      assert.equal(isMacOsNativeShellAvailable(env, "darwin", "25.0.0"), true);
      assert.equal(ensureMacOsAppBundle(legacy), null);
      assert.throws(() => installMacOsAppBundle(legacy), /MACOS_APP_UNSUPPORTED_VERSION.*macOS 26\.0/);
      const installedDir = resolveInstalledMacOsAppBundleDir(env, tempDir);
      const installedBin = resolveInstalledMacOsAppBinary(env, tempDir);
      const openedPaths: string[] = [];
      const openOptions = { ...legacy, dir: tempDir, openImpl: (appDir: string) => openedPaths.push(appDir) };
      assert.throws(() => openMacOsAppBundle(openOptions), /MACOS_APP_NOT_INSTALLED/);
      fs.mkdirSync(path.dirname(installedBin), { recursive: true });
      fs.writeFileSync(installedBin, "legacy installed app", { mode: 0o755 });
      assert.deepEqual(openMacOsAppBundle(openOptions), { appDir: installedDir, executable: installedBin });
      assert.deepEqual(openedPaths, [installedDir]);
      assert.equal(fs.readFileSync(executable, "utf8"), "cached app");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("fails closed when opening an uninstalled app and validates CLI usage", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-app-cmd-"));
    try {
      const env = { ...process.env, HOME: tempDir };
      assert.throws(
        () => openMacOsAppBundle({ dir: tempDir, env, platform: "darwin" }),
        (err: CodedError) => err.code === "MACOS_APP_NOT_INSTALLED",
      );
      await assert.rejects(() => runApp([], { cwd: tempDir, env }), /usage: baton app/);
      await assert.rejects(() => runApp(["unknown"], { cwd: tempDir, env }), /usage: baton app/);
      await assert.rejects(
        () => runApp(["install", "--dir", "   "], { cwd: tempDir, env }),
        /--dir must not be empty/,
      );

      // Simulate an installed app bundle and verify uninstall + open dispatch without running SwiftPM
      const fakeAppDir = resolveInstalledMacOsAppBundleDir(env, tempDir);
      const fakeBin = resolveInstalledMacOsAppBinary(env, tempDir);
      fs.mkdirSync(path.dirname(fakeBin), { recursive: true });
      fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

      const openedPaths: string[] = [];
      const openOut: string[] = [];
      const openCode = await run(["app", "open", "--dir", tempDir, "--json"], {
        cwd: tempDir,
        env,
        platform: "darwin",
        stdout: { write: (s) => openOut.push(s) },
        openAppImpl: (appDir) => openedPaths.push(appDir),
      });
      assert.equal(openCode, 0);
      assert.deepEqual(openedPaths, [fakeAppDir]);
      assert.equal(JSON.parse(openOut.join("")).appDir, fakeAppDir);

      const uninstallOut: string[] = [];
      const uninstallCode = await runApp(["uninstall", "--dir", tempDir, "--json"], {
        cwd: tempDir,
        env,
        platform: "darwin",
        stdout: { write: (s) => uninstallOut.push(s) },
      });
      assert.equal(uninstallCode, 0);
      assert.equal(JSON.parse(uninstallOut.join("")).removed, true);
      assert.equal(fs.existsSync(fakeAppDir), false);

      // Idempotent second uninstall
      const secondOut: string[] = [];
      const secondCode = await runApp(["uninstall", "--dir", tempDir, "--json"], {
        cwd: tempDir,
        env,
        platform: "darwin",
        stdout: { write: (s) => secondOut.push(s) },
      });
      assert.equal(secondCode, 0);
      assert.equal(JSON.parse(secondOut.join("")).removed, false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("compiles and installs OpenBaton.app with SwiftPM on macOS, writes launcher.json, and uninstalls cleanly", async () => {
    if (process.platform !== "darwin" || !isMacOsNativeShellAvailable()) {
      return;
    }
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-app-swiftpm-"));
    try {
      const installOut: string[] = [];
      const opened: string[] = [];
      const installCode = await runApp(["install", "--dir", tempDir, "--open", "--json"], {
        cwd: tempDir,
        env: process.env,
        platform: "darwin",
        stdout: { write: (s) => installOut.push(s) },
        openImpl: (appDir) => opened.push(appDir),
      });
      assert.equal(installCode, 0);
      const installed = JSON.parse(installOut.join("")) as {
        appDir: string;
        executable: string;
        launcherPath: string;
        rebuilt: boolean;
        opened: boolean;
      };
      assert.equal(installed.appDir, path.join(tempDir, "OpenBaton.app"));
      assert.equal(installed.rebuilt, true);
      assert.equal(installed.opened, true);
      assert.deepEqual(opened, [installed.appDir]);
      assert.equal(fs.existsSync(installed.executable), true);
      const infoPlist = fs.readFileSync(path.join(installed.appDir, "Contents", "Info.plist"), "utf8");
      assert.match(infoPlist, /<key>LSMinimumSystemVersion<\/key>\s*<string>26\.0<\/string>/);
      const buildVersion = execFileSync("xcrun", ["vtool", "-show-build", installed.executable], { encoding: "utf8" });
      assert.match(buildVersion, /^\s*minos 26\.0\s*$/m);
      assert.ok(Number(buildVersion.match(/^\s*sdk (\d+)\./m)?.[1]) >= 26);
      const help = execFileSync(installed.executable, ["--help"], { encoding: "utf8" });
      assert.match(help, /USAGE: OpenBaton/);
      assert.match(help, /--window-size/);
      for (const args of [
        ["--url", "invalid"],
        ["--url=invalid"],
        ["-psn_0_1234", "--unknown", "invalid"],
      ]) {
        const invalid = spawnSync(installed.executable, args, { encoding: "utf8" });
        assert.equal(invalid.status, 2);
        assert.match(invalid.stderr, /OpenBaton: invalid --url/);
      }

      assert.equal(fs.existsSync(installed.launcherPath), true);

      const launcher = JSON.parse(fs.readFileSync(installed.launcherPath, "utf8")) as {
        cliEntry: string;
        installPathEnv: string;
      };
      assert.ok(launcher.cliEntry.length > 0);
      assert.equal(launcher.installPathEnv, process.env.PATH || "");

      // Second install skips recompiling when source stamp matches
      const reinstallOut: string[] = [];
      await runApp(["install", "--dir", tempDir, "--json"], {
        cwd: tempDir,
        env: process.env,
        platform: "darwin",
        stdout: { write: (s) => reinstallOut.push(s) },
      });
      assert.equal(JSON.parse(reinstallOut.join("")).rebuilt, false);

      // Verify HELP documents baton app and --server-only
      const helpOut: string[] = [];
      const helpCode = await run(["help"], { stdout: { write: (s) => helpOut.push(s) } });
      assert.equal(helpCode, 0);
      assert.match(helpOut.join(""), /baton ui .*--server-only/);
      assert.match(helpOut.join(""), /baton app install/);
      assert.match(helpOut.join(""), /baton app uninstall/);
      assert.match(helpOut.join(""), /baton app open/);

      // Uninstall cleans up installed bundle
      const rmOut: string[] = [];
      await runApp(["uninstall", "--dir", tempDir, "--json"], {
        cwd: tempDir,
        env: process.env,
        platform: "darwin",
        stdout: { write: (s) => rmOut.push(s) },
      });
      assert.equal(JSON.parse(rmOut.join("")).removed, true);
      assert.equal(fs.existsSync(installed.appDir), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }, MACOS_APP_BUILD_TIMEOUT_MS + 30_000);

  it("loads all packaged Swift source files for the native shell", () => {
    const sourceDir = path.join(packageRoot(), "templates", "macos-app");
    const fileNames = fs.readdirSync(sourceDir).filter((name) => name.endsWith(".swift") && name !== "Package.swift").sort();
    assert.deepEqual([...SWIFT_APP_SOURCE_FILES].sort(), fileNames);
    assert.ok(fileNames.includes("main.swift"));
    assert.ok(fileNames.includes("OpenBatonApp.swift"));
    assert.equal(
      SWIFT_APP_SOURCE,
      SWIFT_APP_SOURCE_FILES.map((name) => fs.readFileSync(path.join(sourceDir, name), "utf8")).join("\n"),
    );
  });

  it("exposes shell version 11 and Swift bridges for window-shown, Web Inspector, and restartServer", () => {
    assert.equal(MACOS_APP_SHELL_VERSION, "11");
    assert.ok(SWIFT_APP_SOURCE.includes("openbaton:window-shown"));
    assert.ok(SWIFT_APP_SOURCE.includes("openbatonInspector"));
    assert.ok(SWIFT_APP_SOURCE.includes("openbatonHost"));
    assert.ok(SWIFT_APP_SOURCE.includes('action == "restartServer"'));
    assert.ok(SWIFT_APP_SOURCE.includes("isInspectable"));
    assert.equal(SWIFT_APP_SOURCE.includes("#available(macOS 13.3"), false);
    assert.ok(SWIFT_APP_SOURCE.includes('!isShowingDiagnosticPage, webView?.url?.host == "127.0.0.1"'));
    assert.match(SWIFT_APP_SOURCE, /message\.name == "openbatonInspector",\s+message\.frameInfo\.isMainFrame/);
  });

  it("includes Check for Updates… menu item above Hide OpenBaton and dispatches openbaton:check-updates", () => {
    assert.ok(SWIFT_APP_SOURCE.includes('withTitle: "Check for Updates…"'));
    assert.ok(SWIFT_APP_SOURCE.includes("@objc func checkForUpdates(_ sender: Any?)"));
    assert.ok(SWIFT_APP_SOURCE.includes("window.dispatchEvent(new CustomEvent('openbaton:check-updates'))"));
    assert.match(
      SWIFT_APP_SOURCE,
      /let appMenu = NSMenu\(title: "OpenBaton"\)[\s\S]*withTitle: "Check for Updates…"[\s\S]*#selector\(checkForUpdates\(_:\)\)[\s\S]*checkUpdatesItem\.target = self[\s\S]*NSMenuItem\.separator\(\)[\s\S]*withTitle: "Hide OpenBaton"/,
    );

    const appSource = fs.readFileSync(path.join(process.cwd(), "ui/src/App.tsx"), "utf8");
    assert.ok(appSource.includes('window.addEventListener("openbaton:check-updates"'));
    assert.ok(appSource.includes('handleSelectTab("__about__")'));
    assert.ok(appSource.includes("handleCheckUpdate(true)"));
  });

  it("uses native glass in a full-size content window and reserves the titlebar above the web view", () => {
    assert.ok(SWIFT_APP_SOURCE.includes(".fullSizeContentView"));
    assert.ok(SWIFT_APP_SOURCE.includes("titlebarAppearsTransparent = true"));
    assert.ok(SWIFT_APP_SOURCE.includes("NSGlassEffectView()"));
    assert.ok(SWIFT_APP_SOURCE.includes("titlebar.style = .clear"));
    assert.ok(SWIFT_APP_SOURCE.includes("window.titlebarSeparatorStyle = .none"));
    assert.ok(SWIFT_APP_SOURCE.includes("window.isOpaque = false"));
    assert.ok(SWIFT_APP_SOURCE.includes("window.backgroundColor = .clear"));
    assert.ok(SWIFT_APP_SOURCE.includes("titlebarBackdrop.blendingMode = .behindWindow"));
    assert.ok(SWIFT_APP_SOURCE.includes("titlebarBackdrop.bottomAnchor.constraint(equalTo: contentLayoutGuide.topAnchor)"));
    assert.ok(SWIFT_APP_SOURCE.includes("contentBackgroundView.topAnchor.constraint(equalTo: webView.topAnchor)"));
    assert.ok(SWIFT_APP_SOURCE.includes("contentBackgroundView.layer?.backgroundColor = darkBg.cgColor"));
    assert.ok(SWIFT_APP_SOURCE.includes("contentBackgroundView.layer?.backgroundColor = lightBg.cgColor"));
    assert.ok(SWIFT_APP_SOURCE.includes("webView.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor)"));
    assert.ok(SWIFT_APP_SOURCE.includes("!styleMask.contains(.fullScreen)"));
    assert.match(SWIFT_APP_SOURCE, /if inTitlebar && pastTrafficLights \{[\s\S]*?if event\.type == \.leftMouseDown, titlebarAppearsTransparent \{[\s\S]*?titlebarAppearsTransparent = false\s+defer \{ titlebarAppearsTransparent = true \}\s+super\.sendEvent\(event\)\s+return/);
  });

  it("debounces main window frame persistence instead of using synchronous setFrameAutosaveName", () => {
    assert.equal(SWIFT_APP_SOURCE.includes("setFrameAutosaveName("), false);
    assert.ok(SWIFT_APP_SOURCE.includes("window.setFrameUsingName(Self.mainWindowFrameAutosaveName)"));
    assert.ok(SWIFT_APP_SOURCE.includes("func windowDidMove(_ notification: Notification)"));
    assert.ok(SWIFT_APP_SOURCE.includes("func windowDidResize(_ notification: Notification)"));
    assert.ok(SWIFT_APP_SOURCE.includes("func windowDidEndLiveResize(_ notification: Notification)"));
    assert.ok(SWIFT_APP_SOURCE.includes("win.saveFrame(usingName: Self.mainWindowFrameAutosaveName)"));
    assert.ok(SWIFT_APP_SOURCE.includes("events.debounce(for: .milliseconds(350))"));
    assert.ok(SWIFT_APP_SOURCE.includes("scheduleFrameSave()"));
    assert.ok(SWIFT_APP_SOURCE.includes("flushFrameSave()"));
  });
});
