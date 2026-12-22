import { expect, it } from "bun:test";
import { CONFIG_SCHEMA_VERSION, type Config } from "../src/lib/config.js";
import { runFunnelL1Triage } from "../src/lib/mr/funnel.js";
import { setProviderApiKey } from "../src/lib/mr/secrets.js";
import type { TokenSpeedSample } from "../src/lib/mr/token-speed.js";
import { isolatedEnv, registerProvidersFunnelTestCleanup } from "./helpers/batch-a-providers-funnel.js";

registerProvidersFunnelTestCleanup();

it("reports distinct L1-A invocation lifecycles across concurrent batches and retries", async () => {
  const { env } = isolatedEnv();
  const config: Config = {
    schema_version: CONFIG_SCHEMA_VERSION,
    cli: {},
    providers: {
      mimo: {
        id: "mimo", name: "MiMo", preset: "mimo", protocol: "openai-compatible",
        base_url: "https://api.xiaomimimo.com/v1", models: ["mimo-v2-flash"],
        execution_models: [], implementation_models: [], investigation_models: [],
        review_models: [], triage_models: ["mimo-v2-flash"],
        mr_enabled: true, disclaimer_accepted_at: "2026-01-01", allowed_hosts: ["github.com"],
      },
    },
  };
  setProviderApiKey("mimo", "sk-test", { env });
  const items = Array.from({ length: 4 }, (_, i) => ({
    file: {
      path: `src/file-${i}.ts`, oldPath: `src/file-${i}.ts`, status: "M" as const,
      patch: "+" + "x".repeat(16000), plus: 1, minus: 0,
    },
    fingerprint: `fp-${i}`,
  }));
  let calls = 0;
  let retried = false;
  const samples = new Map<string, TokenSpeedSample[]>();
  await runFunnelL1Triage({
    canonicalUrl: "https://github.com/org/repo/pull/101",
    config, secrets: { env }, env, items,
    funnelConfig: {
      l0_enabled: true, l1_enabled: true, l1_provider_id: "mimo",
      planner_enabled: true, filter_categories: ["doc_only"],
    },
    onTokenSpeed(engineId, sample) {
      expect(engineId).toBe("provider:mimo");
      const list = samples.get(sample.callId) ?? [];
      list.push(sample);
      samples.set(sample.callId, list);
    },
    fetchOverride: async (_url, init) => {
      calls++;
      const { messages } = JSON.parse(String(init?.body));
      const input = JSON.parse(messages[1].content);
      if (!retried) {
        retried = true;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ files: [] }) } }] }), { status: 200 });
      }
      const files = input.files.map(({ path }) => ({
        path, category: "real_code", priority: "medium", reason: "code",
        summary: "changes", symbols: ["example"], relations: [], certain: true,
      }));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ files }) } }] }), { status: 200 });
    },
  });
  expect(calls).toBeGreaterThan(1);
  expect(samples.size).toBe(calls);
  for (const lifecycle of samples.values()) {
    expect(lifecycle[0].done).toBe(false);
    expect(lifecycle.filter(s => s.done)).toHaveLength(1);
    expect(lifecycle.at(-1)?.done).toBe(true);
  }
});
