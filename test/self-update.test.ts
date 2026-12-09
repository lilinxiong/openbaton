import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "bun:test";
import { run, VERSION } from "../src/cli.js";
import { initProject } from "../src/commands/init.js";
import { runUpdate } from "../src/commands/update.js";
import {
  applySelfUpdate,
  checkForUpdate,
  compareVersions,
  detectInstallMethod,
  PACKAGE_NAME,
  resolvePackageManagerCommand,
  resolveRegistryUrl,
  resolveUpdateProxyEnv,
  resolveUpdatedBatonBinary,
  updateCheckCachePath,
  type SubprocessRequest,
  type UpdateFetchLike,
  type UpdateProgressEvent,
} from "../src/lib/self-update.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "baton-self-update-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeIsolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: "/usr/bin:/bin",
    ...extra,
  };
  for (const key of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "NPM_CONFIG_REGISTRY",
    "npm_config_registry",
    "BUN_CONFIG_REGISTRY",
    "BATON_UPDATE_REGISTRY",
    "NPM_CONFIG_USERCONFIG",
    "NPM_CONFIG_PREFIX",
    "npm_config_prefix",
    "BUN_INSTALL",
    "PNPM_HOME",
  ]) {
    if (!(key in extra)) {
      delete env[key];
    }
  }
  return env;
}

function makeBufferStream() {
  let content = "";
  return {
    stream: {
      write(chunk: string) {
        content += chunk;
        return true;
      },
    },
    text() {
      return content;
    },
  };
}

function makeFakeRegistryFetch(
  metadata: Record<string, unknown>,
  calls?: string[],
): UpdateFetchLike {
  return async (url) => {
    calls?.push(url);
    return {
      ok: true,
      status: 200,
      statusText: "OK",
      async json() {
        return metadata;
      },
    };
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("compareVersions", () => {
  it("compares core major, minor, patch and leading v", () => {
    assert.equal(compareVersions("2.7.0", "2.7.0"), 0);
    assert.equal(compareVersions("v2.7.0", "2.7.0"), 0);
    assert.equal(compareVersions("2.7.0", "2.8.0"), -1);
    assert.equal(compareVersions("2.10.0", "2.2.0"), 1);
    assert.equal(compareVersions("3.0.0", "2.99.99"), 1);
  });

  it("applies SemVer 2.0.0 prerelease and build-metadata rules", () => {
    assert.equal(compareVersions("2.8.0-alpha.1", "2.8.0"), -1);
    assert.equal(compareVersions("2.8.0", "2.8.0-beta.1"), 1);
    assert.equal(compareVersions("2.8.0-alpha.2", "2.8.0-alpha.10"), -1);
    assert.equal(compareVersions("2.8.0-1", "2.8.0-alpha"), -1);
    assert.equal(compareVersions("2.8.0-alpha", "2.8.0-alpha.1"), -1);
    assert.equal(compareVersions("2.8.0+build.1", "2.8.0+build.99"), 0);
  });

  it("rejects invalid semver strings", () => {
    assert.throws(() => compareVersions("latest", "2.7.0"), /Invalid semver version/);
    assert.throws(() => compareVersions("2.7", "2.7.0"), /Invalid semver version/);
    assert.throws(() => compareVersions("", "2.7.0"), /Invalid semver version/);
  });
});

describe("detectInstallMethod", () => {
  it("detects local git checkouts including worktree .git files and linked symlinks", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const env = makeIsolatedEnv(home);

    const checkout = path.join(root, "repo");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: checkout, env }), "local-checkout");

    const worktree = path.join(root, "worktree");
    fs.mkdirSync(worktree, { recursive: true });
    fs.writeFileSync(path.join(worktree, ".git"), "gitdir: /tmp/somewhere\n");
    assert.equal(detectInstallMethod({ packageRoot: worktree, env }), "local-checkout");

    // Symlink inside bun global pointing back to a local git checkout must still be local-checkout
    const bunPkg = path.join(home, ".bun", "install", "global", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(path.dirname(bunPkg), { recursive: true });
    fs.symlinkSync(checkout, bunPkg);
    assert.equal(detectInstallMethod({ packageRoot: bunPkg, env }), "local-checkout");
  });

  it("detects bun-global, pnpm-global, npm-global, and unknown", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const env = makeIsolatedEnv(home);

    const bunPkg = path.join(home, ".bun", "install", "global", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(bunPkg, { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: bunPkg, env }), "bun-global");

    const customBunEnv = makeIsolatedEnv(home, { BUN_INSTALL: path.join(root, "custom-bun") });
    const customBunPkg = path.join(root, "custom-bun", "install", "global", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(customBunPkg, { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: customBunPkg, env: customBunEnv }), "bun-global");

    const pnpmEnv = makeIsolatedEnv(home, { PNPM_HOME: path.join(root, "pnpm-home") });
    const pnpmPkg = path.join(root, "pnpm-home", "global", "5", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pnpmPkg, { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: pnpmPkg, env: pnpmEnv }), "pnpm-global");

    const pnpmSharePkg = path.join(home, ".local", "share", "pnpm", "global", "5", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pnpmSharePkg, { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: pnpmSharePkg, env }), "pnpm-global");

    const npmPkg = path.join(root, "usr-local", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(npmPkg, { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: npmPkg, env }), "npm-global");

    const winNpmPkg = "C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules\\@zhouliuya\\openbaton";
    assert.equal(
      detectInstallMethod({ packageRoot: winNpmPkg, env, platform: "win32" }),
      "npm-global",
    );

    const unknownPkg = path.join(root, "standalone-unpack");
    fs.mkdirSync(unknownPkg, { recursive: true });
    assert.equal(detectInstallMethod({ packageRoot: unknownPkg, env }), "unknown");
  });
});

describe("resolveRegistryUrl and resolveUpdateProxyEnv", () => {
  it("resolves registry URL from explicit option, env, .npmrc, and fallback", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const cleanEnv = makeIsolatedEnv(home);

    assert.equal(resolveRegistryUrl({ env: cleanEnv }), "https://registry.npmjs.org");
    assert.equal(
      resolveRegistryUrl({ registryUrl: "https://mirror.example.com/", env: cleanEnv }),
      "https://mirror.example.com",
    );
    assert.equal(
      resolveRegistryUrl({ env: makeIsolatedEnv(home, { npm_config_registry: "https://env.registry.local/" }) }),
      "https://env.registry.local",
    );
    assert.equal(
      resolveRegistryUrl({ env: makeIsolatedEnv(home, { BATON_UPDATE_REGISTRY: "https://override.example.com/" }) }),
      "https://override.example.com",
    );

    fs.writeFileSync(
      path.join(home, ".npmrc"),
      [
        "# comment",
        "registry=https://generic.npmrc.local/",
        "@zhouliuya:registry=https://scoped.npmrc.local/",
      ].join("\n"),
    );
    assert.equal(resolveRegistryUrl({ env: cleanEnv }), "https://scoped.npmrc.local");
  });

  it("applies global [proxy] from config.toml when enabled and leaves env untouched when absent", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const env = makeIsolatedEnv(home);

    const uninit = resolveUpdateProxyEnv(root, env);
    assert.equal(uninit.proxy, null);
    assert.equal(uninit.env.HTTPS_PROXY, undefined);

    fs.mkdirSync(path.join(home, ".baton"), { recursive: true });
    fs.writeFileSync(
      path.join(home, ".baton", "config.toml"),
      [
        "schema_version = 4",
        "",
        "[proxy]",
        "enabled = true",
        'https_proxy = "http://user:secret@127.0.0.1:7890"',
        'no_proxy = "localhost,127.0.0.1"',
        "",
        "[cli]",
        "",
      ].join("\n"),
    );

    const configured = resolveUpdateProxyEnv(root, env);
    assert.equal(configured.proxy?.source, "global");
    assert.equal(configured.env.HTTPS_PROXY, "http://user:secret@127.0.0.1:7890");
    assert.equal(configured.env.https_proxy, "http://user:secret@127.0.0.1:7890");
    assert.equal(configured.env.NO_PROXY, "localhost,127.0.0.1");
  });
});

describe("checkForUpdate", () => {
  it("parses registry dist-tags and explicit semver targets", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const pkgRoot = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    const env = makeIsolatedEnv(home);

    const metadata = {
      "dist-tags": { latest: "2.8.0", next: "2.9.0-rc.1" },
      versions: { "2.6.0": {}, "2.7.0": {}, "2.8.0": {}, "2.9.0-rc.1": {} },
    };

    const latestRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      fetchImpl: makeFakeRegistryFetch(metadata),
    });
    assert.equal(latestRes.currentVersion, "2.7.0");
    assert.equal(latestRes.latestVersion, "2.8.0");
    assert.equal(latestRes.targetVersion, "2.8.0");
    assert.equal(latestRes.updateAvailable, true);
    assert.equal(latestRes.installMethod, "npm-global");
    assert.equal(latestRes.fromCache, false);

    const nextRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      version: "next",
      force: true,
      fetchImpl: makeFakeRegistryFetch(metadata),
    });
    assert.equal(nextRes.targetSpecifier, "next");
    assert.equal(nextRes.targetVersion, "2.9.0-rc.1");
    assert.equal(nextRes.updateAvailable, true);

    const olderRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      version: "v2.6.0",
      force: true,
      fetchImpl: makeFakeRegistryFetch(metadata),
    });
    assert.equal(olderRes.targetVersion, "2.6.0");
    assert.equal(olderRes.updateAvailable, false);

    await assert.rejects(
      () =>
        checkForUpdate({
          cwd: root,
          env,
          packageRoot: pkgRoot,
          version: "9.9.9",
          force: true,
          fetchImpl: makeFakeRegistryFetch(metadata),
        }),
      /not found in registry/,
    );
  });

  it("caches check results in ~/.baton/update-check.json with 1h TTL and force bypass", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const pkgRoot = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    const env = makeIsolatedEnv(home);

    let nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const urls: string[] = [];
    const fetchImpl = makeFakeRegistryFetch(
      { "dist-tags": { latest: "2.8.0" }, versions: { "2.7.0": {}, "2.8.0": {} } },
      urls,
    );

    const first = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      now: () => nowMs,
      fetchImpl,
    });
    assert.equal(first.fromCache, false);
    assert.equal(urls.length, 1);
    assert.equal(fs.existsSync(updateCheckCachePath(env)), true);

    // Within 1h TTL -> served from cache without network call
    nowMs += 30 * 60 * 1000;
    const second = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      now: () => nowMs,
      fetchImpl,
    });
    assert.equal(second.fromCache, true);
    assert.equal(second.targetVersion, "2.8.0");
    assert.equal(urls.length, 1);

    // Force bypasses valid cache
    const forced = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      force: true,
      now: () => nowMs,
      fetchImpl,
    });
    assert.equal(forced.fromCache, false);
    assert.equal(urls.length, 2);

    // Past 1h TTL -> expires and re-fetches
    nowMs += 61 * 60 * 1000;
    const expired = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      now: () => nowMs,
      fetchImpl,
    });
    assert.equal(expired.fromCache, false);
    assert.equal(urls.length, 3);
  });

  it("prefers official npm registry over .npmrc mirror and falls back to configured mirror when official fails", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const pkgRoot = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(path.join(home, ".npmrc"), "registry=http://registry.npm.bilibili.co/\n");
    const env = makeIsolatedEnv(home);

    // 1. Official succeeds -> returns official registry even though .npmrc has mirror
    const officialFirstUrls: string[] = [];
    const officialRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      fetchImpl: makeFakeRegistryFetch(
        { "dist-tags": { latest: "2.8.0" }, versions: { "2.7.0": {}, "2.8.0": {} } },
        officialFirstUrls,
      ),
    });
    assert.equal(officialRes.registryUrl, "https://registry.npmjs.org");
    assert.equal(officialRes.latestVersion, "2.8.0");
    assert.deepEqual(officialFirstUrls, ["https://registry.npmjs.org/@zhouliuya/openbaton"]);

    // 2. Official fails (non-OK / network) -> falls back to configured mirror
    const fallbackUrls: string[] = [];
    const fallbackRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      force: true,
      fetchImpl: async (url) => {
        fallbackUrls.push(url);
        if (url.startsWith("https://registry.npmjs.org/")) {
          return {
            ok: false,
            status: 503,
            statusText: "Service Unavailable",
            async json() {
              return {};
            },
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          async json() {
            return { "dist-tags": { latest: "2.7.5" }, versions: { "2.7.0": {}, "2.7.5": {} } };
          },
        };
      },
    });
    assert.equal(fallbackRes.registryUrl, "http://registry.npm.bilibili.co");
    assert.equal(fallbackRes.latestVersion, "2.7.5");
    assert.deepEqual(fallbackUrls, [
      "https://registry.npmjs.org/@zhouliuya/openbaton",
      "http://registry.npm.bilibili.co/@zhouliuya/openbaton",
    ]);
  });

  it("uses explicit options.registryUrl or BATON_UPDATE_REGISTRY directly without falling back", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const pkgRoot = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(path.join(home, ".npmrc"), "registry=http://registry.npm.bilibili.co/\n");
    const env = makeIsolatedEnv(home);

    const explicitUrls: string[] = [];
    const explicitRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      registryUrl: "https://custom.registry.example/",
      fetchImpl: makeFakeRegistryFetch(
        { "dist-tags": { latest: "2.8.0" }, versions: { "2.7.0": {}, "2.8.0": {} } },
        explicitUrls,
      ),
    });
    assert.equal(explicitRes.registryUrl, "https://custom.registry.example");
    assert.deepEqual(explicitUrls, ["https://custom.registry.example/@zhouliuya/openbaton"]);

    const envUrls: string[] = [];
    const envRes = await checkForUpdate({
      cwd: root,
      env: makeIsolatedEnv(home, { BATON_UPDATE_REGISTRY: "https://baton-env.registry.example/" }),
      packageRoot: pkgRoot,
      force: true,
      fetchImpl: makeFakeRegistryFetch(
        { "dist-tags": { latest: "2.8.0" }, versions: { "2.7.0": {}, "2.8.0": {} } },
        envUrls,
      ),
    });
    assert.equal(envRes.registryUrl, "https://baton-env.registry.example");
    assert.deepEqual(envUrls, ["https://baton-env.registry.example/@zhouliuya/openbaton"]);

    // Explicit override must NOT fall back to official or .npmrc mirror on failure
    const failedUrls: string[] = [];
    await assert.rejects(
      () =>
        checkForUpdate({
          cwd: root,
          env,
          packageRoot: pkgRoot,
          registryUrl: "https://unreachable.example",
          force: true,
          fetchImpl: async (url) => {
            failedUrls.push(url);
            throw new Error("ECONNREFUSED");
          },
        }),
      /ECONNREFUSED/,
    );
    assert.deepEqual(failedUrls, ["https://unreachable.example/@zhouliuya/openbaton"]);
  });

  it("invalidates cached update checks when cached registryUrl mismatches preferred or explicit registry", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    fs.mkdirSync(home, { recursive: true });
    const pkgRoot = path.join(root, "npm", "lib", "node_modules", "@zhouliuya", "openbaton");
    fs.mkdirSync(pkgRoot, { recursive: true });
    fs.writeFileSync(path.join(pkgRoot, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "2.7.0" }));
    fs.writeFileSync(path.join(home, ".npmrc"), "registry=http://registry.npm.bilibili.co/\n");
    const env = makeIsolatedEnv(home);

    const nowMs = Date.UTC(2026, 5, 1, 12, 0, 0);
    const cacheFile = updateCheckCachePath(env);
    fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
    fs.writeFileSync(
      cacheFile,
      JSON.stringify({
        packageName: PACKAGE_NAME,
        currentVersion: "2.7.0",
        latestVersion: "2.7.0",
        targetVersion: "2.7.0",
        targetSpecifier: "latest",
        registryUrl: "http://registry.npm.bilibili.co",
        checkedAt: new Date(nowMs - 5 * 60 * 1000).toISOString(),
      }),
    );

    const urls: string[] = [];
    const refreshed = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      now: () => nowMs,
      fetchImpl: makeFakeRegistryFetch(
        { "dist-tags": { latest: "2.8.0" }, versions: { "2.7.0": {}, "2.8.0": {} } },
        urls,
      ),
    });
    assert.equal(refreshed.fromCache, false);
    assert.equal(refreshed.registryUrl, "https://registry.npmjs.org");
    assert.equal(refreshed.latestVersion, "2.8.0");
    assert.deepEqual(urls, ["https://registry.npmjs.org/@zhouliuya/openbaton"]);

    // Now cache holds official registry; explicit options.registryUrl with another URL must bypass cache too
    const overrideUrls: string[] = [];
    const overrideRes = await checkForUpdate({
      cwd: root,
      env,
      packageRoot: pkgRoot,
      registryUrl: "https://mirror.example.com",
      now: () => nowMs + 60_000,
      fetchImpl: makeFakeRegistryFetch(
        { "dist-tags": { latest: "2.8.1" }, versions: { "2.7.0": {}, "2.8.1": {} } },
        overrideUrls,
      ),
    });
    assert.equal(overrideRes.fromCache, false);
    assert.equal(overrideRes.registryUrl, "https://mirror.example.com");
    assert.equal(overrideRes.latestVersion, "2.8.1");
    assert.deepEqual(overrideUrls, ["https://mirror.example.com/@zhouliuya/openbaton"]);
  });
});

describe("resolvePackageManagerCommand", () => {
  it("constructs global install commands for npm, bun, and pnpm", () => {
    assert.deepEqual(resolvePackageManagerCommand("npm-global", "2.8.0"), {
      manager: "npm",
      command: "npm",
      args: ["install", "-g", "@zhouliuya/openbaton@2.8.0"],
      specifier: "@zhouliuya/openbaton@2.8.0",
    });
    assert.deepEqual(
      resolvePackageManagerCommand("npm-global", "2.8.0", {
        registryUrl: "https://registry.npmjs.org",
      }),
      {
        manager: "npm",
        command: "npm",
        args: [
          "install",
          "-g",
          "@zhouliuya/openbaton@2.8.0",
          "--registry",
          "https://registry.npmjs.org",
          "--@zhouliuya:registry=https://registry.npmjs.org",
        ],
        specifier: "@zhouliuya/openbaton@2.8.0",
      },
    );
    assert.deepEqual(resolvePackageManagerCommand("bun-global", "v2.8.0"), {
      manager: "bun",
      command: "bun",
      args: ["add", "-g", "@zhouliuya/openbaton@2.8.0"],
      specifier: "@zhouliuya/openbaton@2.8.0",
    });
    assert.deepEqual(
      resolvePackageManagerCommand("bun-global", "v2.8.0", {
        registryUrl: "https://registry.npmjs.org",
      }),
      {
        manager: "bun",
        command: "bun",
        args: ["add", "-g", "@zhouliuya/openbaton@2.8.0", "--registry", "https://registry.npmjs.org"],
        specifier: "@zhouliuya/openbaton@2.8.0",
      },
    );
    assert.deepEqual(
      resolvePackageManagerCommand("pnpm-global", "next", {
        registryUrl: "https://registry.example.com",
      }),
      {
        manager: "pnpm",
        command: "pnpm",
        args: [
          "add",
          "-g",
          "@zhouliuya/openbaton@next",
          "--registry",
          "https://registry.example.com",
          "--@zhouliuya:registry=https://registry.example.com",
        ],
        specifier: "@zhouliuya/openbaton@next",
      },
    );
    assert.equal(resolvePackageManagerCommand("local-checkout", "2.8.0"), null);
    assert.equal(resolvePackageManagerCommand("unknown", "2.8.0"), null);
  });

  it("derives global baton binary path for scoped npm-global installs even without NPM_CONFIG_PREFIX", () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const npmPrefix = path.join(root, "custom-npm");
    const npmPkg = path.join(npmPrefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const npmBin = path.join(npmPrefix, "bin", "baton");
    fs.mkdirSync(npmPkg, { recursive: true });
    fs.mkdirSync(path.dirname(npmBin), { recursive: true });
    fs.writeFileSync(npmBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(npmBin, 0o755);

    const env = makeIsolatedEnv(home);
    assert.equal(
      resolveUpdatedBatonBinary({ installMethod: "npm-global", packageRoot: npmPkg, env }),
      npmBin,
    );
  });
});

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
        stderr: "ERR! proxy http://alice:supersecret@127.0.0.1:7890 failed",
      }),
    });

    assert.equal(result.ok, false);
    assert.equal(result.status, "failed");
    assert.equal(events.at(-1)?.stage, "failed");
    assert.doesNotMatch(result.message, /supersecret/);
    assert.match(result.message, /\*\*\*:\*\*\*@127\.0\.0\.1:7890/);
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
});

describe("baton update CLI", () => {
  it("documents new update flags in CLI help text", async () => {
    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await run(["help"], { stdout: out.stream, stderr: err.stream });
    assert.equal(code, 0);
    assert.match(out.text(), /baton update \[--check\] \[--sync-only\] \[--version TAG\|SEMVER\] \[--force\] \[--json\]/);
  });

  it("supports --sync-only for local file/config sync and --json", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const env = makeIsolatedEnv(home);
    await initProject(root, { env });

    const out = makeBufferStream();
    const err = makeBufferStream();
    const code = await run(["update", "--sync-only", "--json"], {
      cwd: root,
      env,
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.equal(code, 0, err.text());
    const parsed = JSON.parse(out.text());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, "sync-only");
    assert.ok(Array.isArray(parsed.actions));
    assert.ok(parsed.actions.some((a: string) => a.includes("SKILL.md")));
  });

  it("handles --check, --version, --json, local-checkout refusal, and full update via CLI", async () => {
    const root = makeTempDir();
    const home = path.join(root, "home");
    const env = makeIsolatedEnv(home);

    const npmPrefix = path.join(root, "npm-global");
    const npmPkg = path.join(npmPrefix, "lib", "node_modules", "@zhouliuya", "openbaton");
    const npmBin = path.join(npmPrefix, "bin", "baton");
    fs.mkdirSync(npmPkg, { recursive: true });
    fs.mkdirSync(path.dirname(npmBin), { recursive: true });
    fs.writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: VERSION }));
    fs.writeFileSync(npmBin, "#!/usr/bin/env node\n", { mode: 0o755 });
    fs.chmodSync(npmBin, 0o755);

    const checkOut = makeBufferStream();
    const checkErr = makeBufferStream();
    const checkCode = await run(["update", "--check", "--version", "99.0.0", "--json"], {
      cwd: root,
      env,
      stdout: checkOut.stream,
      stderr: checkErr.stream,
      updatePackageRoot: npmPkg,
      updateFetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "99.0.0" },
        versions: { [VERSION]: {}, "99.0.0": {} },
      }),
    });
    assert.equal(checkCode, 0, checkErr.text());
    const checkPayload = JSON.parse(checkOut.text());
    assert.equal(checkPayload.updateAvailable, true);
    assert.equal(checkPayload.targetVersion, "99.0.0");
    assert.equal(checkPayload.installMethod, "npm-global");

    // Local checkout refusal exits non-zero and prints hint
    const checkout = path.join(root, "checkout");
    fs.mkdirSync(path.join(checkout, ".git"), { recursive: true });
    const localOut = makeBufferStream();
    const localErr = makeBufferStream();
    const localCode = await run(["update"], {
      cwd: checkout,
      env,
      stdout: localOut.stream,
      stderr: localErr.stream,
      updatePackageRoot: checkout,
    });
    assert.equal(localCode, 1);
    assert.match(localErr.text(), /local source checkout/i);
    assert.match(localErr.text(), /python3 scripts\/update_local_baton\.py/);

    // Full CLI self-update with --json
    const updateOut = makeBufferStream();
    const updateErr = makeBufferStream();
    const updateCode = await run(["update", "--force", "--json"], {
      cwd: root,
      env,
      platform: "linux",
      stdout: updateOut.stream,
      stderr: updateErr.stream,
      updatePackageRoot: npmPkg,
      updateFetchImpl: makeFakeRegistryFetch({
        "dist-tags": { latest: "99.0.0" },
        versions: { [VERSION]: {}, "99.0.0": {} },
      }),
      updateSpawnImpl: async (req) => {
        if (req.command === "npm") {
          fs.writeFileSync(path.join(npmPkg, "package.json"), JSON.stringify({ name: PACKAGE_NAME, version: "99.0.0" }));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(updateCode, 0, updateErr.text());
    const updatePayload = JSON.parse(updateOut.text());
    assert.equal(updatePayload.ok, true);
    assert.equal(updatePayload.status, "updated");
    assert.equal(updatePayload.installedVersion, "99.0.0");
    assert.equal(updatePayload.synced, true);
  });

  it("rejects conflicting or invalid CLI update flags", async () => {
    const out = makeBufferStream();
    const err = makeBufferStream();
    assert.equal(
      await run(["update", "--check", "--sync-only"], { stdout: out.stream, stderr: err.stream }),
      1,
    );
    assert.match(err.text(), /mutually exclusive/);

    const out2 = makeBufferStream();
    const err2 = makeBufferStream();
    await assert.rejects(
      () => runUpdate(["--sync-only", "--version", "2.8.0"], { stdout: out2.stream, stderr: err2.stream }),
      /cannot be combined with --sync-only/,
    );

    const out3 = makeBufferStream();
    const err3 = makeBufferStream();
    await assert.rejects(
      () => runUpdate(["--version", "   "], { stdout: out3.stream, stderr: err3.stream }),
      /--version must not be empty/,
    );
  });
});
