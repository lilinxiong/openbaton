import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import type { CliModelCatalog } from "../src/adapters/contract.js";
import { runConfig } from "../src/commands/config.js";
import { initProject } from "../src/commands/init.js";
import { loadConfig, normalizeConfig, saveConfig } from "../src/lib/config.js";
import { selectNativeModels } from "../src/lib/native.js";
import { configPath } from "../src/lib/paths.js";
import {
  applyProxyEnv,
  hasProxyUrlFields,
  redactProxyCredentials,
  resolveEffectiveProxy,
  validateProxyUrl,
} from "../src/lib/proxy.js";
import { parseToml, stringifyToml } from "../src/lib/toml.js";
import { fixtureAdapterEnv } from "./home.js";

function isolated() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-proxy-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-proxy-cwd-"));
  const env = fixtureAdapterEnv({ HOME: home });
  for (const key of [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ]) {
    delete env[key];
  }
  return { cwd, env };
}

const catalog: CliModelCatalog = {
  cli: "alpha",
  adapter_id: "alpha",
  version: "test",
  models: [
    {
      id: "alpha-model",
      model: "alpha-model",
      display_name: "Alpha Model",
      description: "",
      hidden: false,
      reasoning_efforts: [],
      default_reasoning_effort: null,
      input_modalities: [],
      additional_speed_tiers: [],
      service_tiers: [],
      default_service_tier: null,
      is_default: true,
    },
  ],
};

describe("TOML enhancements for layered proxy config", () => {
  it("roundtrips 3-level and deeper nested tables", () => {
    const input = {
      schema_version: 4,
      proxy: {
        enabled: true,
        http_proxy: "http://127.0.0.1:7890",
        no_proxy: "localhost,127.0.0.1",
      },
      cli: {
        alpha: {
          enabled: true,
          execution_models: ["alpha-model"],
          proxy: {
            mode: "custom",
            https_proxy: "https://proxy.example.com:8443",
            all_proxy: "socks5h://127.0.0.1:1080",
          },
          deep: {
            nested: {
              flag: true,
              limit: 42,
            },
          },
        },
      },
    };
    const serialized = stringifyToml(input);
    assert.match(serialized, /\[cli\.alpha\.proxy\]/);
    assert.match(serialized, /\[cli\.alpha\.deep\.nested\]/);
    assert.deepEqual(parseToml(serialized), input);
  });

  it("preserves # inside double and single quoted strings while stripping unquoted comments", () => {
    const raw = [
      "# full-line comment",
      'schema_version = 4 # inline comment',
      "",
      "[proxy] # table comment",
      'enabled = true',
      'http_proxy = "http://user:pa%23ss@127.0.0.1:7890" # trailing # comment',
      "all_proxy = 'socks5://user:lit#pass@127.0.0.1:1080' # literal comment",
      'tags = ["a#1", "b#2"] # list comment',
      'escaped = "quote:\\"inner#hash\\"" # after escaped quote',
    ].join("\n");

    const parsed = parseToml(raw);
    assert.deepEqual(parsed, {
      schema_version: 4,
      proxy: {
        enabled: true,
        http_proxy: "http://user:pa%23ss@127.0.0.1:7890",
        all_proxy: "socks5://user:lit#pass@127.0.0.1:1080",
        tags: ["a#1", "b#2"],
        escaped: 'quote:"inner#hash"',
      },
    });
  });

  it("rejects prototype-polluting keys in parseToml and unsafe table/key names in stringifyToml", () => {
    const pollutedBefore = ({} as Record<string, unknown>).polluted;
    assert.equal(pollutedBefore, undefined);

    for (const badToml of [
      "[__proto__]\npolluted = true\n",
      "[cli.__proto__]\npolluted = true\n",
      "[cli.constructor]\npolluted = true\n",
      "[cli.prototype]\npolluted = true\n",
      "[[__proto__]]\npolluted = true\n",
      "__proto__ = 123\n",
      "[cli.alpha]\nconstructor = 123\n",
      "[cli.alpha]\nprototype = 123\n",
    ]) {
      assert.throws(() => parseToml(badToml), /invalid TOML/);
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
    }

    for (const badObj of [
      { cli: { "bad]name": { enabled: true } } },
      { cli: { "bad\n[evil]": { enabled: true } } },
      { cli: { "bad key": { enabled: true } } },
      { cli: JSON.parse('{"__proto__":{"enabled":true}}') as Record<string, unknown> },
      { cli: { constructor: { enabled: true } } },
      { cli: { prototype: { enabled: true } } },
      { cli: { alpha: { "bad key": 1 } } },
      { cli: { alpha: { "bad.key": 1 } } },
      { cli: { alpha: JSON.parse('{"__proto__":1}') as Record<string, unknown> } },
    ]) {
      assert.throws(() => stringifyToml(badObj), /invalid TOML/);
    }
  });
});

describe("proxy validation, redaction, resolution, and env injection", () => {
  it("accepts http, https, socks4, socks5, and socks5h proxy schemes", () => {
    const valid = [
      "http://127.0.0.1:7890",
      "https://proxy.example.com:8443",
      "socks4://127.0.0.1:1080",
      "socks5://user:secret@127.0.0.1:1080",
      "socks5h://[::1]:1080",
    ];
    for (const url of valid) {
      assert.equal(validateProxyUrl(url), url);
    }
  });

  it("rejects invalid proxy URLs and redacts credentials from errors", () => {
    assert.equal(
      redactProxyCredentials("failed via http://alice:s3cr3t@127.0.0.1:7890"),
      "failed via http://***:***@127.0.0.1:7890",
    );
    assert.equal(
      redactProxyCredentials("socks5://onlyuser@127.0.0.1:1080"),
      "socks5://***@127.0.0.1:1080",
    );
    assert.equal(
      redactProxyCredentials("alice:s3cr3t@127.0.0.1:7890"),
      "***:***@127.0.0.1:7890",
    );
    assert.equal(
      redactProxyCredentials("http://alice:my secret@127.0.0.1:7890"),
      "http://***:***@127.0.0.1:7890",
    );
    assert.equal(
      redactProxyCredentials("alice:my secret@127.0.0.1:7890"),
      "***:***@127.0.0.1:7890",
    );

    const invalidInputs = [
      "ftp://alice:s3cr3t@proxy.local:21",
      "alice:s3cr3t@127.0.0.1:7890",
      "http://alice:s3cr3t@bad host:7890",
      "http://alice:my secret@127.0.0.1:7890",
      "http://alice:my\tsecret@127.0.0.1:7890",
      "alice:my secret@127.0.0.1:7890",
      "http://alice:s3cr3t@:7890",
      "http://alice:s3cr3t@127.0.0.1:99999",
      "http://alice:s3cr3t@127.0.0.1:7890#frag",
    ];
    for (const bad of invalidInputs) {
      assert.throws(
        () => validateProxyUrl(bad, "proxy.http_proxy"),
        (error: Error) => {
          assert.doesNotMatch(error.message, /alice/);
          assert.doesNotMatch(error.message, /s3cr3t/);
          assert.doesNotMatch(error.message, /secret/);
          assert.match(error.message, /\*\*\*/);
          return true;
        },
      );
    }
  });

  it("resolves global vs CLI custom vs CLI direct vs inherit precedence", () => {
    const globalEnabled = {
      enabled: true,
      http_proxy: "http://global:7890",
      https_proxy: "https://global:7891",
      no_proxy: "localhost,127.0.0.1",
    };

    assert.deepEqual(
      resolveEffectiveProxy(
        {
          proxy: globalEnabled,
          cli: { alpha: {} },
        },
        "alpha",
      ),
      {
        source: "global",
        http_proxy: "http://global:7890",
        https_proxy: "https://global:7891",
        no_proxy: "localhost,127.0.0.1",
      },
    );

    assert.equal(
      resolveEffectiveProxy(
        {
          proxy: { ...globalEnabled, enabled: false },
          cli: { alpha: { proxy: { mode: "inherit", http_proxy: "http://ignored:1234" } } },
        },
        "alpha",
      ),
      null,
    );

    assert.deepEqual(
      resolveEffectiveProxy(
        {
          proxy: globalEnabled,
          cli: { alpha: { proxy: { mode: "inherit", http_proxy: "http://ignored:1234" } } },
        },
        "alpha",
      ),
      {
        source: "global",
        http_proxy: "http://global:7890",
        https_proxy: "https://global:7891",
        no_proxy: "localhost,127.0.0.1",
      },
    );

    assert.deepEqual(
      resolveEffectiveProxy(
        {
          proxy: { ...globalEnabled, enabled: false },
          cli: {
            alpha: {
              proxy: {
                mode: "custom",
                all_proxy: "socks5h://127.0.0.1:1080",
                no_proxy: "internal.local",
              },
            },
          },
        },
        "alpha",
      ),
      {
        source: "custom",
        all_proxy: "socks5h://127.0.0.1:1080",
        no_proxy: "internal.local",
      },
    );

    assert.deepEqual(
      resolveEffectiveProxy(
        {
          proxy: globalEnabled,
          cli: { alpha: { proxy: { mode: "direct", http_proxy: "http://ignored:1234" } } },
        },
        "alpha",
      ),
      { source: "direct" },
    );
  });

  it("clones env with proxy vars when active, clears all 8 proxy vars for direct/partial overrides, and leaves baseEnv unchanged when inactive inherit", () => {
    const baseEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin", EXISTING: "1" };

    assert.equal(applyProxyEnv(baseEnv, null), baseEnv);
    assert.equal(applyProxyEnv(baseEnv, undefined), baseEnv);

    const injected = applyProxyEnv(baseEnv, {
      source: "custom",
      http_proxy: "http://127.0.0.1:7890",
      https_proxy: "https://127.0.0.1:7891",
      all_proxy: "socks5h://127.0.0.1:1080",
      no_proxy: "localhost,127.0.0.1",
    });

    assert.notEqual(injected, baseEnv);
    assert.equal(baseEnv.HTTP_PROXY, undefined);
    assert.equal(baseEnv.http_proxy, undefined);
    assert.equal(injected.PATH, "/usr/bin");
    assert.equal(injected.EXISTING, "1");
    assert.equal(injected.HTTP_PROXY, "http://127.0.0.1:7890");
    assert.equal(injected.http_proxy, "http://127.0.0.1:7890");
    assert.equal(injected.HTTPS_PROXY, "https://127.0.0.1:7891");
    assert.equal(injected.https_proxy, "https://127.0.0.1:7891");
    assert.equal(injected.ALL_PROXY, "socks5h://127.0.0.1:1080");
    assert.equal(injected.all_proxy, "socks5h://127.0.0.1:1080");
    assert.equal(injected.NO_PROXY, "localhost,127.0.0.1");
    assert.equal(injected.no_proxy, "localhost,127.0.0.1");

    const shellProxyEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin",
      EXISTING: "1",
      HTTP_PROXY: "http://stale-shell:3128",
      http_proxy: "http://stale-shell:3128",
      HTTPS_PROXY: "https://stale-shell:3129",
      https_proxy: "https://stale-shell:3129",
      ALL_PROXY: "socks5://stale-shell:1080",
      all_proxy: "socks5://stale-shell:1080",
      NO_PROXY: "stale.local",
      no_proxy: "stale.local",
    };

    // Inactive inherit (null) leaves pre-populated shell proxy vars intact
    assert.equal(applyProxyEnv(shellProxyEnv, null), shellProxyEnv);

    // mode='direct' clones baseEnv and deletes all 8 proxy env vars
    const directCleared = applyProxyEnv(shellProxyEnv, { source: "direct" });
    assert.notEqual(directCleared, shellProxyEnv);
    assert.equal(directCleared.PATH, "/usr/bin");
    assert.equal(directCleared.EXISTING, "1");
    for (const key of [
      "HTTP_PROXY",
      "http_proxy",
      "HTTPS_PROXY",
      "https_proxy",
      "ALL_PROXY",
      "all_proxy",
      "NO_PROXY",
      "no_proxy",
    ]) {
      assert.equal(directCleared[key], undefined);
      assert.ok(shellProxyEnv[key]);
    }

    // Partial custom/global proxy deletes stale shell proxy vars before setting configured ones
    const customPartial = applyProxyEnv(shellProxyEnv, {
      source: "custom",
      all_proxy: "socks5h://127.0.0.1:1080",
    });
    assert.equal(customPartial.ALL_PROXY, "socks5h://127.0.0.1:1080");
    assert.equal(customPartial.all_proxy, "socks5h://127.0.0.1:1080");
    assert.equal(customPartial.HTTP_PROXY, undefined);
    assert.equal(customPartial.http_proxy, undefined);
    assert.equal(customPartial.HTTPS_PROXY, undefined);
    assert.equal(customPartial.https_proxy, undefined);
    assert.equal(customPartial.NO_PROXY, undefined);
    assert.equal(customPartial.no_proxy, undefined);

    const globalPartial = applyProxyEnv(shellProxyEnv, {
      source: "global",
      http_proxy: "http://global:7890",
    });
    assert.equal(globalPartial.HTTP_PROXY, "http://global:7890");
    assert.equal(globalPartial.http_proxy, "http://global:7890");
    assert.equal(globalPartial.HTTPS_PROXY, undefined);
    assert.equal(globalPartial.ALL_PROXY, undefined);
    assert.equal(globalPartial.NO_PROXY, undefined);
  });

  it("validates CLI keys in normalizeConfig to prevent TOML injection and prototype pollution", () => {
    const valid = normalizeConfig({
      schema_version: 4,
      cli: {
        "alpha-1_2": { enabled: true },
        "custom.host": { enabled: false },
      },
    });
    assert.equal(valid.cli["alpha-1_2"]?.enabled, true);
    assert.equal(valid.cli["custom.host"]?.enabled, false);

    for (const badKey of [
      "bad]key",
      "bad\n[injected]",
      "bad key",
      "-leading-dash",
      ".leading-dot",
      "trailing.",
      "a..b",
      "__proto__",
      "constructor",
      "prototype",
    ]) {
      const cli = Object.defineProperty({}, badKey, {
        value: { enabled: true },
        enumerable: true,
        configurable: true,
      });
      assert.throws(
        () => normalizeConfig({ schema_version: 4, cli }),
        /Invalid CLI key/,
      );
    }
  });

  it("persists layered proxy config at schema_version 4 and omits empty inherit overrides", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env, cli: "alpha" });

    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: {
          enabled: true,
          http_proxy: "http://user:p%23ss@127.0.0.1:7890",
          no_proxy: "localhost,127.0.0.1",
        },
        cli: {
          alpha: {
            enabled: true,
            execution_models: ["alpha-model"],
            proxy: { mode: "inherit" },
          },
          beta: {
            enabled: true,
            execution_models: ["beta-model"],
            proxy: {
              mode: "custom",
              all_proxy: "socks5h://127.0.0.1:1080",
            },
          },
          gamma: {
            enabled: true,
            proxy: { mode: "direct" },
          },
        },
      },
      { env },
    );

    const rawToml = fs.readFileSync(configPath(cwd, { env }), "utf8");
    assert.doesNotMatch(rawToml, /\[cli\.alpha\.proxy\]/);
    assert.match(rawToml, /\[proxy\]/);
    assert.match(rawToml, /\[cli\.beta\.proxy\]/);
    assert.match(rawToml, /\[cli\.gamma\.proxy\]/);

    const loaded = loadConfig(cwd, { env });
    assert.equal(loaded.schema_version, 4);
    assert.deepEqual(loaded.proxy, {
      enabled: true,
      http_proxy: "http://user:p%23ss@127.0.0.1:7890",
      no_proxy: "localhost,127.0.0.1",
    });
    assert.equal(loaded.cli.alpha?.proxy, undefined);
    assert.deepEqual(loaded.cli.beta?.proxy, {
      mode: "custom",
      all_proxy: "socks5h://127.0.0.1:1080",
    });
    assert.deepEqual(loaded.cli.gamma?.proxy, { mode: "direct" });
  });

  it("injects effective proxy env into selectNativeModels and runConfig adapter calls", async () => {
    const { cwd, env } = isolated();
    await initProject(cwd, { env, cli: "alpha" });
    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: {
          enabled: true,
          http_proxy: "http://127.0.0.1:7890",
        },
        cli: {
          alpha: {
            enabled: true,
            execution_models: ["alpha-model"],
            proxy: {
              mode: "custom",
              https_proxy: "https://127.0.0.1:8443",
              no_proxy: "localhost",
            },
          },
        },
      },
      { env },
    );

    const seenNativeEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    await selectNativeModels(
      {
        cwd,
        env,
        host: "alpha",
        liveCatalog: true,
        adapterProvider: () => ({
          discoverModels: async (opts) => {
            seenNativeEnvs.push(opts?.env);
            return catalog;
          },
        }),
      },
      [{ workMode: "execution" }],
    );

    assert.equal(seenNativeEnvs.length, 1);
    assert.equal(seenNativeEnvs[0]?.HTTPS_PROXY, "https://127.0.0.1:8443");
    assert.equal(seenNativeEnvs[0]?.https_proxy, "https://127.0.0.1:8443");
    assert.equal(seenNativeEnvs[0]?.NO_PROXY, "localhost");
    assert.equal(seenNativeEnvs[0]?.HTTP_PROXY, undefined);

    const seenConfigDiscoverEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    const seenConfigProbeEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
    await runConfig(
      ["--cli", "alpha", "--execution-model", "alpha-model", "--test-subagents", "--enable"],
      {
        cwd,
        env,
        stdout: { write: () => undefined },
        stderr: { write: () => undefined },
        adapterProvider: () => ({
          discoverModels: async (opts) => {
            seenConfigDiscoverEnvs.push(opts?.env);
            return catalog;
          },
          testSubagents: async (opts) => {
            seenConfigProbeEnvs.push(opts?.env);
            return { capacity: 5, ceiling_reached: false };
          },
        }),
      },
    );

    assert.equal(seenConfigDiscoverEnvs[0]?.HTTPS_PROXY, "https://127.0.0.1:8443");
    assert.equal(seenConfigProbeEnvs[0]?.HTTPS_PROXY, "https://127.0.0.1:8443");
    assert.equal(seenConfigProbeEnvs[0]?.https_proxy, "https://127.0.0.1:8443");
    assert.deepEqual(loadConfig(cwd, { env }).cli.alpha?.proxy, {
      mode: "custom",
      https_proxy: "https://127.0.0.1:8443",
      no_proxy: "localhost",
    });

    // When CLI mode is direct, global proxy and inherited shell proxy vars are cleared.
    saveConfig(
      cwd,
      {
        schema_version: 4,
        proxy: {
          enabled: true,
          http_proxy: "http://127.0.0.1:7890",
        },
        cli: {
          alpha: {
            enabled: true,
            execution_models: ["alpha-model"],
            proxy: { mode: "direct" },
          },
        },
      },
      { env },
    );

    const envWithShellProxy: NodeJS.ProcessEnv = {
      ...env,
      HTTP_PROXY: "http://shell:3128",
      http_proxy: "http://shell:3128",
      HTTPS_PROXY: "https://shell:3129",
      ALL_PROXY: "socks5://shell:1080",
      NO_PROXY: "shell.local",
    };
    let directDiscoverEnv: NodeJS.ProcessEnv | undefined;
    await selectNativeModels(
      {
        cwd,
        env: envWithShellProxy,
        host: "alpha",
        adapterProvider: () => ({
          discoverModels: async (opts) => {
            directDiscoverEnv = opts?.env;
            return catalog;
          },
        }),
      },
      [{ workMode: "execution" }],
    );
    assert.notEqual(directDiscoverEnv, envWithShellProxy);
    assert.equal(directDiscoverEnv?.HTTP_PROXY, undefined);
    assert.equal(directDiscoverEnv?.http_proxy, undefined);
    assert.equal(directDiscoverEnv?.HTTPS_PROXY, undefined);
    assert.equal(directDiscoverEnv?.ALL_PROXY, undefined);
    assert.equal(directDiscoverEnv?.NO_PROXY, undefined);
    assert.equal(envWithShellProxy.HTTP_PROXY, "http://shell:3128");
  });

  it("distinguishes proxy URL fields from no_proxy while still loading legacy enabled-empty configs", () => {
    assert.equal(hasProxyUrlFields(undefined), false);
    assert.equal(hasProxyUrlFields(null), false);
    assert.equal(hasProxyUrlFields({}), false);
    assert.equal(hasProxyUrlFields({ no_proxy: "localhost,127.0.0.1" }), false);
    assert.equal(
      hasProxyUrlFields({ http_proxy: "   ", https_proxy: "", all_proxy: "  ", no_proxy: "localhost" }),
      false,
    );
    assert.equal(hasProxyUrlFields({ http_proxy: " http://127.0.0.1:7890 " }), true);
    assert.equal(hasProxyUrlFields({ https_proxy: "https://127.0.0.1:7890" }), true);
    assert.equal(hasProxyUrlFields({ all_proxy: "socks5h://127.0.0.1:1080" }), true);

    const { cwd, env } = isolated();
    const cfgFile = configPath(cwd, { env });
    fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
    fs.writeFileSync(
      cfgFile,
      [
        "schema_version = 4",
        "",
        "[proxy]",
        "enabled = true",
        'no_proxy = "localhost,127.0.0.1"',
        "",
        "[cli.alpha]",
        "enabled = false",
        "",
      ].join("\n"),
      "utf8",
    );
    const loaded = loadConfig(cwd, { env });
    assert.equal(loaded.proxy?.enabled, true);
    assert.equal(loaded.proxy?.no_proxy, "localhost,127.0.0.1");
    assert.equal(hasProxyUrlFields(loaded.proxy), false);
  });
});
