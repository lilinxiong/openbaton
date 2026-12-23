import { spawnSync } from "node:child_process";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureAdapterEnv } from "./home.js";
import { loadCases, runCase, smokeSetup } from "../scripts/review-benchmark.js";
import { quick20Ids } from "../scripts/review-quick20.js";

test("only immutable bundled cases receive the benchmark host, without mutating provider settings", async () => {
  const { config, secrets, engineId } = smokeSetup();
  const provider = config.providers!.benchmark;
  provider.allowed_hosts = ["example.org"];
  const item = (await loadCases()).find(c => c.id === quick20Ids[0])!;
  expect(Object.isFrozen(item.diff) && Object.isFrozen(item.context) && Object.isFrozen(item)).toBe(true);
  expect((await runCase(item, config, secrets, engineId, true)).status).toBe("completed");
  expect(provider.allowed_hosts).toEqual(["example.org"]);
  const copy = await runCase({ ...item }, config, secrets, engineId, true);
  expect(copy.status).toBe("error");
  expect(copy.error).toContain("allowed_hosts");
  provider.mr_enabled = false;
  expect((await runCase(item, config, secrets, engineId, true)).status).toBe("error");
});

test("quick20 offline CLI saves 20 results, compares reports without inference and protects raw files", async () => {
  const home = await mkdtemp(join(tmpdir(), "baton-quick20-"));
  const out = join(home, "results");
  const execute = (...args: string[]) => spawnSync(process.execPath, [
    "scripts/review-benchmark.ts", "--suite", "quick20", "--out", out, ...args,
  ], { env: fixtureAdapterEnv({ HOME: home, USERPROFILE: home }) });
  try {
    const first = execute("--smoke", "--strategy", "risk");
    expect(first.stderr.toString() + first.stdout.toString()).toContain("Report");
    expect(first.status).toBe(0);
    const report = join(out, "report.json");
    const data = JSON.parse(await readFile(report, "utf8"));
    expect(data.statusCounts).toEqual({ completed: 20 });
    expect(data.quality.statusCounts.smoke).toBe(20);
    expect(data.quality.metrics.precision).toBeNull();
    expect(data.performance.requests.total).toBeGreaterThan(0);
    const raw = join(out, quick20Ids[0] + ".json");
    const original = await readFile(raw, "utf8");
    expect(execute("--report-only", "--baseline", report).status).toBe(0);
    expect(JSON.parse(await readFile(report, "utf8")).comparison.comparable).toBe(true);
    expect(execute("--smoke").status).not.toBe(0);
    expect(execute("--smoke", "--case", quick20Ids[0]).status).not.toBe(0);
    expect(await readFile(raw, "utf8")).toBe(original);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 30000);
