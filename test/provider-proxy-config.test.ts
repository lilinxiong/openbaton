import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import { loadConfig, normalizeApiProviderConfig, normalizeConfig, saveConfig } from "../src/lib/config.js";
import { summarizeProvider } from "../src/lib/providers/presets.js";
import { fixtureAdapterEnv } from "./home.js";

describe("provider proxy config", () => {
  it("round-trips independent overrides and clears inherit without changing global proxy", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-provider-proxy-"));
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-provider-cwd-"));
    const env = fixtureAdapterEnv({ HOME: home });
    try {
      const config = normalizeConfig({
        proxy: { enabled: true, https_proxy: "http://global.local:8080" },
        providers: {
          custom: { preset: "custom", proxy: { mode: "custom", https_proxy: " http://local:9000 ", no_proxy: "localhost" } },
          direct: { preset: "custom", proxy: { mode: "direct" } },
          inherited: { preset: "custom" },
        },
      });
      saveConfig(cwd, config, { env });
      const loaded = loadConfig(cwd, { env });
      assert.deepEqual(loaded, config);
      assert.deepEqual(loaded.providers?.custom.proxy, {
        mode: "custom", https_proxy: "http://local:9000", no_proxy: "localhost",
      });
      assert.deepEqual(summarizeProvider(loaded.providers!.custom).proxy, loaded.providers?.custom.proxy);
      assert.deepEqual(loaded.providers?.direct.proxy, { mode: "direct" });
      assert.equal(loaded.providers?.inherited.proxy, undefined);
      loaded.providers!.custom = normalizeApiProviderConfig({
        ...loaded.providers!.custom,
        proxy: { mode: "inherit" },
      });
      saveConfig(cwd, loaded, { env });
      const cleared = loadConfig(cwd, { env });
      assert.equal(cleared.providers?.custom.proxy, undefined);
      assert.deepEqual(cleared.proxy, config.proxy);
      assert.deepEqual(cleared.providers?.direct.proxy, { mode: "direct" });
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("validates proxy mode, table and URL without exposing credentials", () => {
    const normalize = (proxy: unknown) => normalizeApiProviderConfig({ id: "example", proxy });
    assert.throws(() => normalize({ mode: "invalid" }), /providers\.example\.proxy\.mode/);
    assert.throws(() => normalize("direct"), /expected table/);
    assert.throws(
      () => normalize({ mode: "custom", http_proxy: "ftp://username:secret@localhost" }),
      (error: unknown) => error instanceof Error && !error.message.includes("secret"),
    );
    assert.throws(() => normalize({ mode: "custom" }), /custom mode requires/);
    assert.throws(() => normalize({ mode: "custom", no_proxy: "localhost" }), /custom mode requires/);
    assert.equal(normalize(null).proxy, undefined);
  });
});
