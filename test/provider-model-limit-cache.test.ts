import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { it } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import { batonHomeDir } from "../src/lib/paths.js";
import { fetchProviderCatalog } from "../src/lib/providers/models-client.js";
import { modelBudget, catalogLimits } from "../src/lib/providers/model-limits.js";
import { parseModelLimits, readModelLimits, saveModelLimits } from "../src/lib/providers/model-limit-cache.js";
import { isolatedEnv, openServers, registerProvidersFunnelTestCleanup } from "./helpers/batch-a-providers-funnel.js";

registerProvidersFunnelTestCleanup();

it("caches only saved refreshes, scoped to the provider, endpoint and exact model", async () => {
  const { cwd, env } = isolatedEnv();
  const base = "https://example.test/private-path/v1";
  let data: unknown[] = ["opaque", { id: "opaque", context_length: 8192,
    top_provider: { max_completion_tokens: 1024 }, extra: "sensitive" }];
  let duringFetch = async () => {};
  const ui = await startUiServer({
    cwd, env, heartbeatIntervalMs: 0, autoShutdown: false,
    providerFetchOverride: async () => {
      await duringFetch();
      return Response.json({ data });
    },
  });
  openServers.push(ui);
  const endpoint = ui.origin + "/api/providers/gateway";
  const headers = { "Content-Type": "application/json", "X-Baton-Token": ui.token };
  const put = async (apiKey: string) => {
    const response = await fetch(endpoint, { method: "PUT", headers,
      body: JSON.stringify({ preset: "custom", protocol: "openai-compatible", base_url: base, apiKey }) });
    assert.equal(response.status, 200);
  };
  const refresh = async (save: boolean, status = 200) => {
    const response = await fetch(endpoint + "/models", {
      method: "POST", headers, body: JSON.stringify({ save }),
    });
    assert.equal(response.status, status);
  };
  const read = () => readModelLimits("gateway", base, "opaque", env);
  await put("test-key");
  await refresh(false);
  assert.equal(read(), undefined);
  duringFetch = () => put("rotated-key");
  await refresh(true, 409);
  assert.equal(read(), undefined);
  duringFetch = async () => {};
  await refresh(true);
  assert.deepEqual(read(), { context: 8192, output: 1024 });
  assert.equal(readModelLimits("other", base, "opaque", env), undefined);
  assert.equal(readModelLimits("gateway", base + "/other", "opaque", env), undefined);
  assert.equal(readModelLimits("gateway", base, "Opaque", env), undefined);
  const dir = path.join(batonHomeDir(env), "cache", "model-limits");
  const file = fs.readdirSync(dir)[0];
  assert.doesNotMatch(file + fs.readFileSync(path.join(dir, file), "utf8"), /rotated-key|sensitive|private-path|opaque/);
  data = ["opaque"];
  await refresh(true);
  assert.equal(read(), undefined);
  fs.writeFileSync(path.join(dir, file), "{");
  assert.equal(read(), undefined);
});

it("preserves Gemini input/output distinctions and discards invalid limits", async () => {
  const { env } = isolatedEnv();
  const result = await fetchProviderCatalog({
    id: "gem", preset: "custom", protocol: "gemini", base_url: "https://example.test",
  }, "test-key", { env, fetchOverride: async () => Response.json({
    models: [{ name: "models/example", inputTokenLimit: 8192, outputTokenLimit: 1024 }],
  }) });
  assert.deepEqual(result.models, ["example"]);
  assert.deepEqual(result.limits.get("example"), { input: 8192, output: 1024 });
  assert.deepEqual(parseModelLimits({ max_input_tokens: 4096, max_output_tokens: 512 }), { input: 4096, output: 512 });
  assert.equal(parseModelLimits({ context_window: -1, max_output_tokens: 0.5, max_input_tokens: "invalid" }), undefined);
});

it("matches the bundled endpoint and exact model, then applies live input and output caps", () => {
  const { env } = isolatedEnv();
  const endpoint = "https://token-plan-cn.xiaomimimo.com/v1";
  const model = "mimo-v2.6-pro-ultraspeed";
  assert.deepEqual(modelBudget("mimo", endpoint + "/", model, env), {
    contextWindowTokens: 1_048_576, maxOutputTokens: 131_072,
  });
  assert.equal(catalogLimits(endpoint, model + "-other"), undefined);
  assert.equal(catalogLimits("https://other.invalid/v1", model), undefined);
  saveModelLimits("mimo", endpoint, new Map([[model, {context: 8192, input: 4096, output: 2048}]]), env);
  assert.deepEqual(modelBudget("mimo", endpoint, model, env), {
    contextWindowTokens: 4096, maxOutputTokens: 2048,
  });
});
