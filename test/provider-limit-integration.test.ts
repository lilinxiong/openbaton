import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withProviderSlot } from "../src/lib/providers/concurrency.js";
import { fetchProviderModels } from "../src/lib/providers/models-client.js";
import { fetchProviderBalance } from "../src/lib/providers/balance.js";
import { fetchProviderQuota } from "../src/lib/providers/quota.js";
import { invokeReviewEngine, resolveAvailableEngines } from "../src/lib/mr/engines.js";
import { makeTwoEngineConfig, mrIncrementalUrl } from "./helpers/batch-a-mr-reviewer.js";

test("review agent and provider account/model requests share provider slots", async () => {
  const home = await mkdtemp(join(tmpdir(), "baton-provider-integration-"));
  const env = { ...process.env, HOME: home };
  const config = makeTwoEngineConfig({ kimiEnabled: false });
  const provider = config.providers!.ds;
  provider.max_concurrency = 1;
  provider.agent_runtime = "claude";
  const secrets = { engineApiKeys: { "provider:ds": "fake-key" }, hostCookies: {}, hostTokens: {} };
  const engine = resolveAvailableEngines(config, secrets).find(e => e.id === "provider:ds")!;
  let release!: () => void;
  let started!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { started = resolve; });
  const slot = withProviderSlot({ providerId: provider.id, limit: 1, env }, async () => {
    started();
    await held;
  });
  await ready;
  const calls: string[] = [];
  const abort = new AbortController();
  const opts = { env, signal: abort.signal, fetchOverride: async (url: string) => {
    calls.push(url);
    return new Response(JSON.stringify({ data: [{ id: "example" }] }), { status: 200 });
  } };
  const cancelled = new AbortController();
  const abandoned = fetchProviderModels(provider, "fake-key", { ...opts, signal: cancelled.signal });
  cancelled.abort();
  const cancellation = expect(abandoned).rejects.toThrow();
  const catalog = fetchProviderModels(provider, "fake-key", opts);
  const balance = fetchProviderBalance({ provider, apiKey: "fake-key", ...opts });
  const quota = fetchProviderQuota(provider, "fake-key", opts);
  const review = invokeReviewEngine({
    engine, config, secrets, env, canonicalUrl: mrIncrementalUrl, signal: abort.signal,
    systemPrompt: "test", userPrompt: "test", jsonSchema: {},
    agentRunnerOverride: async () => { calls.push("review"); return "{}"; },
  });
  try {
    await Bun.sleep(150);
    await cancellation;
    expect(calls).toEqual([]);
    release();
    await slot;
    await Promise.all([catalog, balance, quota, review]);
    expect(calls).toHaveLength(4);
  } finally {
    abort.abort();
    release();
    await Promise.allSettled([slot, abandoned, catalog, balance, quota, review]);
    await rm(home, { recursive: true, force: true });
  }
});
