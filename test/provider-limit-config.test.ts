import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { it } from "bun:test";
import { loadConfig, normalizeApiProviderConfig, normalizeConfig, saveConfig } from "../src/lib/config.js";
import { summarizeProvider } from "../src/lib/providers/registry.js";
import { startUiServer } from "../src/commands/ui.js";
import { fixtureAdapterEnv } from "./home.js";

it("accepts only positive safe integer provider concurrency limits", () => {
  const normalize = (max_concurrency?: unknown) => normalizeApiProviderConfig({ id: "example", max_concurrency });
  for (const limit of [0, -1, 1.5, "3", null, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => normalize(limit), /providers\.example\.max_concurrency must be a positive safe integer/);
  }
  for (const limit of [1, 3, 5, Number.MAX_SAFE_INTEGER]) {
    assert.equal(normalize(limit).max_concurrency, limit);
  }
  assert.equal(normalize().max_concurrency, undefined);
});

it("round-trips provider concurrency limits in TOML and summaries", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-provider-limit-"));
  const env = fixtureAdapterEnv({ HOME: home });
  try {
    const config = normalizeConfig({
      providers: { kimi: { max_concurrency: 5 }, mimo: { max_concurrency: 3 }, legacy: {} },
    });
    saveConfig(home, config, { env });
    const loaded = loadConfig(home, { env });
    assert.deepEqual(loaded, config);
    assert.equal(summarizeProvider(loaded.providers!.kimi).max_concurrency, 5);
    assert.equal(summarizeProvider(loaded.providers!.legacy).max_concurrency, undefined);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it("creates and updates provider concurrency limits through the API", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-provider-limit-"));
  const env = fixtureAdapterEnv({ HOME: home });
  const server = await startUiServer({ cwd: home, env, heartbeatIntervalMs: 0, autoShutdown: false });
  try {
    const request = (suffix: string, method: string, body?: unknown) => fetch(
      server.origin + "/api/providers" + suffix, {
        method,
        headers: { "Content-Type": "application/json", "X-Baton-Token": server.token },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
    );
    const created = await request("/example", "PUT", { max_concurrency: 5 });
    assert.equal(created.status, 200);
    assert.equal((await request("/example", "PUT", { name: "Updated" })).status, 200);
    assert.equal((await request("/example", "PUT", { max_concurrency: 0 })).status, 400);
    assert.equal(loadConfig(home, { env }).providers!.example.max_concurrency, 5);
    assert.equal((await request("/example", "PUT", { max_concurrency: 3 })).status, 200);
    const listed = await request("", "GET");
    assert.equal(listed.status, 200);
    assert.equal((await listed.json()).providers[0].max_concurrency, 3);
    assert.equal(loadConfig(home, { env }).providers!.example.max_concurrency, 3);
  } finally {
    await server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});
