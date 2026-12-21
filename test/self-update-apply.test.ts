import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import {
  applySelfUpdate,
  PACKAGE_NAME,
  type SubprocessRequest,
  type UpdateProgressEvent,
} from "../src/lib/self-update.js";
import { redactProxyCredentials } from "../src/lib/proxy.js";
import {
  makeFakeRegistryFetch,
  makeIsolatedEnv,
  makeTempDir,
  registerSelfUpdateTestCleanup,
} from "./helpers/batch-a-self-update.js";

registerSelfUpdateTestCleanup();

describe("applySelfUpdate", () => {
  it("refuses auto-overwrite in local-checkout safe mode and returns update hint", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const checkout = path.join(root, "checkout");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    fs.writeFileSync(path.join(checkout, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    const env = makeIsolatedEnv(home);

    const spawned: SubprocessRequest[] = [];
    const result = await applySelfUpdate({
      cwd: checkout,
      env,
      packageRoot: checkout,
      spawnImpl: async (req) => {
        spawned.push(req);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, "local_checkout");
    assert.equal(result.installMethod, "local-checkout");
    assert.match(result.message, /local source checkout/i);
    assert.match(result.hint || "", /python3 scripts\/update_local_baton\.py/);
    assert.match(result.hint || "", /--sync-only/);
    assert.equal(spawned.length, 0);
  });

  it("streams progress, runs package manager with proxy env, and invokes post-update hooks via newly installed baton", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const prefix = path.join(root, "npm-prefix");
    const pkgRoot = path.join(prefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const newBatonBin = path.join(prefix, "bin", "baton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.dirname(newBatonBin), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(newBatonBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(newBatonBin, 0o755);

    // Enable global proxy in ~/.baton/config.toml
    fs.mkdirSync(path.join(home, ".baton"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".baton", "config.toml"),
      'schema_version = 4\n\n[proxy]\nenabled = true\nhttps_proxy = "http://127.0.0.1:7890"\n\n[cli]\n',
    );
    // Simulate installed ~/Applications/OpenBaton.app on macOS
    fs.mkdirSync(path.join(home, "Applications", "OpenBaton.app"), { recursive: true });

    const env = makeIsolatedEnv(home, { NPM_CONFIG_PREFIX: prefix });
    const events: UpdateProgressEvent[] = [];
    const calls: SubprocessRequest[] = [];

    const result = await applySelfUpdate({
      cwd: root,
      env,
      platform: "darwin",
      packageRoot: pkgRoot,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      onProgress: (ev) => events.push(ev),
      spawnImpl: async (req) => {
        calls.push(req);
        if (req.command === "npm") {
          req.onStdoutLine?.("added 1 package in 1s");
          // Simulate npm updating package.json on disk
          fs.writeFileSync(
            path.join(pkgRoot, "package.json"),
            JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }),
          );
        } else if (req.args.includes("--sync-only")) {
          req.onStdoutLine?.("updated Baton global files");
        } else if (req.args[0] === "app") {
          req.onStdoutLine?.("Updated OpenBaton.app");
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, "updated");
    assert.equal(result.previousVersion, "2.7.0");
    assert.equal(result.targetVersion, "2.8.0");
    assert.equal(result.installedVersion, "2.8.0");
    assert.equal(result.synced, true);
    assert.equal(result.appRefreshed, true);
    assert.equal(result.newBatonPath, newBatonBin);

    assert.equal(calls.length, 3);
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [
        [
          "npm",
          "install",
          "-g",
          "--prefer-online",
          "@zhouliuya/openbaton@2.8.0",
          "--registry",
          "https://registry.npmjs.org",
          "--@zhouliuya:registry=https://registry.npmjs.org",
        ],
        [newBatonBin, "update", "--sync-only"],
        [newBatonBin, "app", "install"],
      ],
    );
    // Proxy env must be passed to subprocesses
    assert.equal(calls[0].env.HTTPS_PROXY, "http://127.0.0.1:7890");
    assert.equal(calls[1].env.HTTPS_PROXY, "http://127.0.0.1:7890");

    const stages = events.map((e) => e.stage);
    assert.ok(stages.includes("checking"));
    assert.ok(stages.includes("installing"));
    assert.ok(stages.includes("syncing"));
    assert.ok(stages.includes("refreshing_app"));
    assert.equal(stages[stages.length - 1], "completed");
    assert.ok(result.logs.some((line) => line.includes("added 1 package in 1s")));
  });

  it("skips app install when ~/Applications/OpenBaton.app does not exist and handles up-to-date no-op", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const bunPkg = path.join(home, ".bun", "install", "global", "node_modules", "@zhouliuya", "openbaton");
    const bunBin = path.join(home, ".bun", "bin", "baton");
    fs.mkdirSync(bunPkg, { recursive: true });
    fs.mkdirSync(path.dirname(bunBin), { recursive: true });
    fs.writeFileSync(path.join(bunPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }));
    fs.writeFileSync(bunBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(bunBin, 0o755);
    const env = makeIsolatedEnv(home);

    const upToDateCalls: SubprocessRequest[] = [];
    const upToDate = await applySelfUpdate({
      cwd: root,
      env,
      platform: "darwin",
      packageRoot: bunPkg,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.8.0": {} },
      }),
      spawnImpl: async (req) => {
        upToDateCalls.push(req);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(upToDate.ok, true);
    assert.equal(upToDate.status, "up_to_date");
    assert.equal(upToDateCalls.length, 0);

    // --force with explicit version reinstalls even on same version and skips missing OpenBaton.app
    const forceCalls: SubprocessRequest[] = [];
    const forced = await applySelfUpdate({
      cwd: root,
      env,
      platform: "darwin",
      packageRoot: bunPkg,
      version: "2.8.0",
      force: true,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.8.0": {} },
      }),
      spawnImpl: async (req) => {
        forceCalls.push(req);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(forced.ok, true);
    assert.equal(forced.status, "updated");
    assert.equal(forced.synced, true);
    assert.equal(forced.appRefreshed, false);
    assert.deepEqual(
      forceCalls.map((c) => [c.command, ...c.args]),
      [
        ["bun", "add", "-g", "@zhouliuya/openbaton@2.8.0", "--registry", "https://registry.npmjs.org"],
        [bunBin, "update", "--sync-only"],
      ],
    );

    fs.mkdirSync(path.join(home, "Applications", "OpenBaton.app"), { recursive: true });
    for (const failure of ["MACOS_APP_UNSUPPORTED_VERSION", "build failed", "spawn failed"]) {
      const result = await applySelfUpdate({
        cwd: root,
        env,
        platform: "darwin",
        packageRoot: bunPkg,
        version: "2.8.0",
        force: true,
        fetchImpl: makeFakeRegistryFetch({
          "dist-tags": { latest: "2.8.0" },
          versions: { "2.8.0": {} },
        }),
        spawnImpl: async (req) => {
          if (req.args[0] === "app") {
            if (failure === "spawn failed") throw new Error(failure);
            return { exitCode: 1, stdout: "", stderr: failure };
          }
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      assert.equal(result.ok, true);
      assert.equal(result.status, "updated");
      assert.equal(result.synced, true);
      assert.equal(result.appRefreshed, false);
      assert.ok(result.appRefreshWarning?.includes(failure));
      assert.match(result.appRefreshWarning || "", /baton ui/);
      if (failure !== "MACOS_APP_UNSUPPORTED_VERSION") {
        assert.match(result.appRefreshWarning || "", /baton app install/);
      }
    }
  });

  it("reports failure and redacts proxy credentials if package manager fails", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const npmPkg = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(npmPkg, { recursive: true });
    fs.writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    const env = makeIsolatedEnv(home);

    const events: UpdateProgressEvent[] = [];
    const result = await applySelfUpdate({
      cwd: root,
      env,
      packageRoot: npmPkg,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      onProgress: (ev) => events.push(ev),
      spawnImpl: async () => ({
        exitCode: 1,
        stdout: "",
        stderr:
          "ERR! proxy http://alice:supersecret@127.0.0.1:7890 failed\nnpm error notarget No matching version found for @zhouliuya/openbaton@2.8.0",
      }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    assert.equal(events.at(-1)?.stage, "failed");
    assert.doesNotMatch(result.message, /supersecret/);
    assert.match(result.message, /\*\*\*:\*\*\*@127\.0\.0\.1:7890/);
    assert.ok(result.message.includes("--prefer-online"));
    assert.ok(result.message.includes("--registry https://registry.npmjs.org"));
    assert.ok(result.message.includes("--@zhouliuya:registry=https://registry.npmjs.org"));
    assert.ok(result.message.includes("No matching version found for @zhouliuya/openbaton@2.8.0"));
    const failedLog = result.logs.at(-1) ?? "";
    assert.ok(failedLog.includes("--registry https://registry.npmjs.org --@zhouliuya:registry=https://registry.npmjs.org"));
    assert.ok(failedLog.includes("No matching version found for @zhouliuya/openbaton@2.8.0"));
    assert.doesNotMatch(failedLog, /supersecret/);
  });

  it("falls back from update --sync-only to update when downgrading to an older binary that rejects --sync-only", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const prefix = path.join(root, "npm-prefix");
    const pkgRoot = path.join(prefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const oldBatonBin = path.join(prefix, "bin", "baton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.dirname(oldBatonBin), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }));
    fs.writeFileSync(oldBatonBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(oldBatonBin, 0o755);
    fs.mkdirSync(path.join(home, "Applications", "OpenBaton.app"), { recursive: true });

    const env = makeIsolatedEnv(home, { NPM_CONFIG_PREFIX: prefix });
    const calls: SubprocessRequest[] = [];
    const events: UpdateProgressEvent[] = [];

    const result = await applySelfUpdate({
      cwd: root,
      env,
      platform: "darwin",
      packageRoot: pkgRoot,
      currentVersion: "2.8.0",
      version: "2.7.0",
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      onProgress: (ev) => events.push(ev),
      spawnImpl: async (req) => {
        calls.push(req);
        if (req.command === "npm") {
          fs.writeFileSync(
            path.join(pkgRoot, "package.json"),
            JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }),
          );
          return { exitCode: 0, stdout: "added 1 package", stderr: "" };
        }
        if (req.args.includes("--sync-only")) {
          const errLine = "error: unknown option: --sync-only";
          req.onStderrLine?.(errLine);
          return { exitCode: 1, stdout: "", stderr: errLine };
        }
        if (req.args[0] === "update" && req.args.length === 1) {
          req.onStdoutLine?.("updated Baton global files");
          return { exitCode: 0, stdout: "updated Baton global files\n", stderr: "" };
        }
        if (req.args[0] === "app") {
          req.onStdoutLine?.("Updated OpenBaton.app");
          return { exitCode: 0, stdout: "Updated OpenBaton.app\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.status, "updated");
    assert.equal(result.previousVersion, "2.8.0");
    assert.equal(result.installedVersion, "2.7.0");
    assert.equal(result.synced, true);
    assert.equal(result.appRefreshed, true);
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [
        [
          "npm",
          "install",
          "-g",
          "--prefer-online",
          "@zhouliuya/openbaton@2.7.0",
          "--registry",
          "https://registry.npmjs.org",
          "--@zhouliuya:registry=https://registry.npmjs.org",
        ],
        [oldBatonBin, "update", "--sync-only"],
        [oldBatonBin, "update"],
        [oldBatonBin, "app", "install"],
      ],
    );
    assert.equal(events.at(-1)?.stage, "completed");
  });

  it("does not retry with bare update when update --sync-only fails for non-flag errors", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const prefix = path.join(root, "npm-prefix");
    const pkgRoot = path.join(prefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const newBatonBin = path.join(prefix, "bin", "baton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.dirname(newBatonBin), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(newBatonBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(newBatonBin, 0o755);

    const env = makeIsolatedEnv(home, { NPM_CONFIG_PREFIX: prefix });
    const calls: SubprocessRequest[] = [];

    const result = await applySelfUpdate({
      cwd: root,
      env,
      platform: "linux",
      packageRoot: pkgRoot,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      spawnImpl: async (req) => {
        calls.push(req);
        if (req.command === "npm") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "EACCES: permission denied" };
      },
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    assert.equal(result.synced, false);
    assert.match(result.message, /permission denied/i);
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [
        [
          "npm",
          "install",
          "-g",
          "--prefer-online",
          "@zhouliuya/openbaton@2.8.0",
          "--registry",
          "https://registry.npmjs.org",
          "--@zhouliuya:registry=https://registry.npmjs.org",
        ],
        [newBatonBin, "update", "--sync-only"],
      ],
    );
  });

  it("passes fallback mirror --registry to package manager when official registry fails during applySelfUpdate", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const prefix = path.join(root, "npm-prefix");
    const pkgRoot = path.join(prefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const newBatonBin = path.join(prefix, "bin", "baton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.mkdirSync(path.dirname(newBatonBin), { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(newBatonBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(newBatonBin, 0o755);
    fs.writeFileSync(path.join(home, ".npmrc"), "registry=http://registry.npm.bilibili.co/\n");

    const env = makeIsolatedEnv(home, { NPM_CONFIG_PREFIX: prefix });
    const calls: SubprocessRequest[] = [];
    const result = await applySelfUpdate({
      cwd: root,
      env,
      platform: "linux",
      packageRoot: pkgRoot,
      fetchImpl: async (url) => {
        if (url.startsWith("https://registry.npmjs.org/")) {
          throw new Error("ETIMEDOUT");
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async json() {
            return { "dist-tags": { latest: "2.8.0" }, versions: { "2.7.0": {}, "2.8.0": {} } };
          },
        };
      },
      spawnImpl: async (req) => {
        calls.push(req);
        if (req.command === "npm") {
          fs.writeFileSync(
            path.join(pkgRoot, "package.json"),
            JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }),
          );
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.registryUrl, "http://registry.npm.bilibili.co");
    assert.deepEqual(
      calls.map((c) => [c.command, ...c.args]),
      [
        [
          "npm",
          "install",
          "-g",
          "--prefer-online",
          "@zhouliuya/openbaton@2.8.0",
          "--registry",
          "http://registry.npm.bilibili.co",
          "--@zhouliuya:registry=http://registry.npm.bilibili.co",
        ],
        [newBatonBin, "update", "--sync-only"],
      ],
    );
  });

  it("overrides @zhouliuya:registry in npm/pnpm/bun install subprocesses when scoped .npmrc or env entries are set", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(
      path.join(home, ".npmrc"),
      [
        "//registry.npmjs.org/:_authToken=keep-token",
        "@zhouliuya:registry=http://scoped.mirror.invalid/",
      ].join("\n"),
    );

    // 1. npm-global: passes --@zhouliuya:registry=<url> and npm_config_@zhouliuya:registry=<url>,
    //    clears case-variant env overrides, and does not leak scoped override to post-update sync.
    const npmPrefix = path.join(root, "npm-prefix");
    const npmPkg = path.join(npmPrefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const npmBin = path.join(npmPrefix, "bin", "baton");
    fs.mkdirSync(npmPkg, { recursive: true });
    fs.mkdirSync(path.dirname(npmBin), { recursive: true });
    fs.writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(npmBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(npmBin, 0o755);

    const npmCalls: SubprocessRequest[] = [];
    const npmRes = await applySelfUpdate({
      cwd: root,
      env: makeIsolatedEnv(home, {
        NPM_CONFIG_PREFIX: npmPrefix,
        "NPM_CONFIG_@zhouliuya:registry": "http://env.mirror.invalid",
      }),
      platform: "linux",
      packageRoot: npmPkg,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      spawnImpl: async (req) => {
        npmCalls.push(req);
        if (req.command === "npm") {
          fs.writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(npmRes.ok, true);
    assert.equal(npmRes.registryUrl, "https://registry.npmjs.org");
    assert.deepEqual(npmCalls[0].args, [
      "install",
      "-g",
      "--prefer-online",
      "@zhouliuya/openbaton@2.8.0",
      "--registry",
      "https://registry.npmjs.org",
      "--@zhouliuya:registry=https://registry.npmjs.org",
    ]);
    assert.equal(npmCalls[0].env["npm_config_@zhouliuya:registry"], "https://registry.npmjs.org");
    assert.equal(npmCalls[0].env["NPM_CONFIG_@zhouliuya:registry"], undefined);
    assert.equal(npmCalls[1].env["npm_config_@zhouliuya:registry"], undefined);

    // 2. pnpm-global: passes --@zhouliuya:registry=<url> and npm_config_@zhouliuya:registry=<url>.
    const pnpmHome = path.join(root, "pnpm-home");
    const pnpmPkg = path.join(pnpmHome, "global", "5", "node_modules", "@zhouliuya", "openbaton");
    const pnpmBin = path.join(pnpmHome, "baton");
    fs.mkdirSync(pnpmPkg, { recursive: true });
    fs.writeFileSync(path.join(pnpmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(pnpmBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(pnpmBin, 0o755);

    const pnpmCalls: SubprocessRequest[] = [];
    const pnpmRes = await applySelfUpdate({
      cwd: root,
      env: makeIsolatedEnv(home, { PNPM_HOME: pnpmHome }),
      platform: "linux",
      packageRoot: pnpmPkg,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      spawnImpl: async (req) => {
        pnpmCalls.push(req);
        if (req.command === "pnpm") {
          fs.writeFileSync(path.join(pnpmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(pnpmRes.ok, true);
    assert.deepEqual(pnpmCalls[0].args, [
      "add",
      "-g",
      "@zhouliuya/openbaton@2.8.0",
      "--registry",
      "https://registry.npmjs.org",
      "--@zhouliuya:registry=https://registry.npmjs.org",
    ]);
    assert.equal(pnpmCalls[0].env["npm_config_@zhouliuya:registry"], "https://registry.npmjs.org");

    // 3. bun-global: does NOT pass unknown --@zhouliuya:registry flag, sets npm_config_@zhouliuya:registry,
    //    and provides a sanitized temporary NPM_CONFIG_USERCONFIG overriding @zhouliuya:registry while
    //    preserving existing .npmrc entries, then cleans up the temp file afterward.
    const bunPkg = path.join(home, ".bun", "install", "global", "node_modules", "@zhouliuya", "openbaton");
    const bunBin = path.join(home, ".bun", "bin", "baton");
    fs.mkdirSync(bunPkg, { recursive: true });
    fs.mkdirSync(path.dirname(bunBin), { recursive: true });
    fs.writeFileSync(path.join(bunPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(bunBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(bunBin, 0o755);

    const bunCalls: SubprocessRequest[] = [];
    let observedTempNpmrcContent = "";
    let observedTempNpmrcPath: string | undefined;
    const bunRes = await applySelfUpdate({
      cwd: root,
      env: makeIsolatedEnv(home),
      platform: "linux",
      packageRoot: bunPkg,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.8.0" },
        versions: { "2.7.0": {}, "2.8.0": {} },
      }),
      spawnImpl: async (req) => {
        bunCalls.push(req);
        if (req.command === "bun") {
          observedTempNpmrcPath = req.env.NPM_CONFIG_USERCONFIG;
          if (observedTempNpmrcPath) {
            observedTempNpmrcContent = fs.readFileSync(observedTempNpmrcPath, "utf8");
          }
          fs.writeFileSync(path.join(bunPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.8.0" }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(bunRes.ok, true);
    assert.deepEqual(bunCalls[0].args, [
      "add",
      "-g",
      "@zhouliuya/openbaton@2.8.0",
      "--registry",
      "https://registry.npmjs.org",
    ]);
    assert.equal(bunCalls[0].env["npm_config_@zhouliuya:registry"], "https://registry.npmjs.org");
    assert.ok(observedTempNpmrcPath);
    assert.match(observedTempNpmrcContent, /\/\/registry\.npmjs\.org\/:_authToken=keep-token/);
    assert.match(observedTempNpmrcContent, /@zhouliuya:registry=https:\/\/registry\.npmjs\.org/);
    assert.doesNotMatch(observedTempNpmrcContent, /scoped\.mirror\.invalid/);
    assert.equal(fs.existsSync(observedTempNpmrcPath!), false);
    assert.equal(bunCalls[1].env.NPM_CONFIG_USERCONFIG, undefined);
  });

  it("does not mangle clean registry URLs or scoped packages during credential redaction", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const npmPkg = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(npmPkg, { recursive: true });
    fs.writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.10.0" }));
    const env = makeIsolatedEnv(home);

    const result = await applySelfUpdate({
      cwd: root,
      env,
      packageRoot: npmPkg,
      fetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "2.10.1" },
        versions: { "2.10.0": {}, "2.10.1": {} },
      }),
      spawnImpl: async () => ({
        exitCode: 1,
        stdout: "",
        stderr: "npm error notarget No matching version found for @zhouliuya/openbaton@2.10.1",
      }),
    });

    assert.equal(result.ok, false);
    const expected =
      "Package manager upgrade failed (npm install -g --prefer-online @zhouliuya/openbaton@2.10.1 --registry https://registry.npmjs.org --@zhouliuya:registry=https://registry.npmjs.org): npm error notarget No matching version found for @zhouliuya/openbaton@2.10.1";
    assert.equal(result.message, expected);
    assert.equal(result.logs.at(-1), expected);
    assert.equal(redactProxyCredentials(expected), expected);
    assert.equal(
      redactProxyCredentials("https://registry.npmjs.org --@zhouliuya:registry=https://registry.npmjs.org"),
      "https://registry.npmjs.org --@zhouliuya:registry=https://registry.npmjs.org",
    );
    assert.equal(
      redactProxyCredentials("https://registry.npmjs.org:443 contact support@example.com"),
      "https://registry.npmjs.org:443 contact support@example.com",
    );
    assert.equal(
      redactProxyCredentials("Error: contact support@example.com"),
      "Error: contact support@example.com",
    );
  });
});
