import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import type { CliModelCatalog } from "../src/adapters/contract.js";
import { runConfig } from "../src/commands/config.js";
import { initProject } from "../src/commands/init.js";
import { loadConfig, saveConfig } from "../src/lib/config.js";
import { selectNativeModels } from "../src/lib/native.js";
import { configPath } from "../src/lib/paths.js";
import {
  applyProxyEnv,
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

    const invalidInputs = [
      "ftp://alice:s3cr3t@proxy.local:21",
      "alice:s3cr3t@127.0.0.1:7890",
      "http://alice:s3cr3t@bad host:7890",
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

    assert.equal(
      resolveEffectiveProxy(
        {
          proxy: globalEnabled,
          cli: { alpha: { proxy: { mode: "direct", http_proxy: "http://ignored:1234" } } },
        },
        "alpha",
      ),
      null,
    );
  });

  it("clones env with proxy vars when active and returns baseEnv unchanged when inactive", () => {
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

    // When CLI mode is direct, global proxy is bypassed and env is passed unchanged.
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

    let directDiscoverEnv: NodeJS.ProcessEnv | undefined;
    await selectNativeModels(
      {
        cwd,
        env,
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
    assert.equal(directDiscoverEnv, env);
  });
});
