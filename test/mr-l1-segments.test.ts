import { describe, expect, it } from "bun:test";
import type { ApiProviderConfig, Config } from "../src/lib/config.js";
import { CONFIG_SCHEMA_VERSION } from "../src/lib/config.js";
import { runFunnelL1Triage } from "../src/lib/mr/funnel.js";
import { setProviderApiKey } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { parseSegmentTriage, splitTriagePatch } from "../src/lib/mr/funnel/l1-segments.js";
import { isolatedEnv, registerProvidersFunnelTestCleanup } from "./helpers/batch-a-providers-funnel.js";

registerProvidersFunnelTestCleanup();

describe("planner L1 segment extraction", () => {
  it("covers every diff character including long lines and Unicode", () => {
    const patch = "@@ -1,1 +1,1 @@\n+" + "a".repeat(7980) + "😄".repeat(9000) + "\n+last\n";
    const segments = splitTriagePatch(patch);
    expect(segments.join("")).toBe(patch);
    expect(segments.length).toBeGreaterThan(2);
    for (const segment of segments) {
      expect(segment.length).toBeLessThanOrEqual(8000);
      expect(segment).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  it("requires complete coverage to filter, persists evidence and invalidates the cache on runtime changes", async () => {
    const { env } = isolatedEnv();
    const provider: ApiProviderConfig = {
      id: "mimo", name: "MiMo", preset: "mimo", protocol: "openai-compatible",
      base_url: "https://api.xiaomimimo.com/v1", models: ["mimo-v2-flash"],
      execution_models: [], implementation_models: [], investigation_models: [],
      review_models: [], triage_models: ["mimo-v2-flash"],
      mr_enabled: true, disclaimer_accepted_at: "2026-01-01", allowed_hosts: ["github.com"],
    };
    const config: Config = { schema_version: CONFIG_SCHEMA_VERSION, cli: {}, providers: { mimo: provider } };
    setProviderApiKey("mimo", "sk-test", { env });
    const store = await openMrStore({ env });
    const path = "src/example.ts";
    const patch = "+".repeat(32001) + "tail";
    const base = {
      canonicalUrl: "https://github.com/org/repo/pull/101",
      items: [{ file: { path, oldPath: path, patch, status: "M", plus: 2, minus: 0 }, fingerprint: "fingerprint" }],
      funnelConfig: { l0_enabled: true, l1_enabled: true, l1_provider_id: "mimo", planner_enabled: true,
        filter_categories: ["doc_only" as const] },
      config, secrets: { env }, store,
    };
    let calls = 0;
    let omit = true;
    const seen: string[] = [];
    const fetchOverride = async (_url: string, init?: RequestInit) => {
      const { messages } = JSON.parse(String(init?.body));
      const [segment] = JSON.parse(messages[1].content).files;
      seen.push(segment.diffSnippet);
      calls++;
      const files = omit && segment.segmentIndex === 2 ? [] : [{
        path, category: "doc_only", priority: "skip", reason: "comment only", summary: "summary",
        symbols: ["example"], relations: ["example calls helper"], certain: true,
      }];
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ files }) } }] }), { status: 200 });
    };
    try {
      const incomplete = await runFunnelL1Triage({ ...base, fetchOverride });
      expect(incomplete.triages[0].skipDeepCr).toBe(false);
      expect(incomplete.triages[0].semantic?.complete).toBe(false);
      const firstCalls = calls;
      await expect(runFunnelL1Triage({ ...base, fetchOverride, cacheOnly: true })).rejects.toThrow("cache");
      expect(calls).toBe(firstCalls);
      expect(firstCalls).toBeGreaterThan(2);
      seen.length = 0;
      omit = false;
      const complete = await runFunnelL1Triage({ ...base, fetchOverride });
      expect(complete.triages[0].semantic?.symbols).toEqual(["example"]);
      expect(complete.triages[0].skipDeepCr).toBe(true);
      const completeCalls = calls - firstCalls;
      expect(completeCalls).toBeGreaterThan(1);
      expect(seen.join("")).toBe(patch);
      expect(firstCalls).toBe(completeCalls + 2);
      const cached = await runFunnelL1Triage({ ...base, fetchOverride, cacheOnly: true });
      expect(cached.triages[0].semantic).toEqual(complete.triages[0].semantic);
      expect(calls).toBe(firstCalls + completeCalls);
      provider.agent_runtime = "codex";
      await runFunnelL1Triage({ ...base, fetchOverride });
      expect(calls).toBe(firstCalls + 2 * completeCalls);
    } finally {
      store.close();
    }
  });
});

it("rejects duplicate evidence independently", () => {
  const files = ["b", "b", "a"].map(path => ({ path, category: "real_code", priority: "medium",
    reason: "logic", summary: path, symbols: [], relations: [], certain: true }));
  expect(parseSegmentTriage({ files }, "a", false)?.summary).toBe("a");
  expect(parseSegmentTriage({ files }, "b", false)).toBeUndefined();
});
