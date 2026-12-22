import { afterEach, beforeEach, expect, test } from "bun:test";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { saveConfig } from "../src/lib/config.js";
import { withProviderSlot } from "../src/lib/providers/concurrency.js";

let home: string;
let env: NodeJS.ProcessEnv;
let children: ChildProcess[];

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-provider-concurrency-"));
  env = { ...process.env, HOME: home };
  children = [];
});

afterEach(async () => {
  await Promise.all(children.map(async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }));
  fs.rmSync(home, { recursive: true, force: true });
});

const deferred = () => Promise.withResolvers<void>();

test("limits requests using a shared provider and keeps providers independent", async () => {
  let active = 0;
  let peak = 0;
  const started = deferred();
  const release = deferred();
  const jobs = Array.from({ length: 6 }, () =>
    withProviderSlot({ providerId: "demo", env }, async () => {
      peak = Math.max(peak, ++active);
      if (active === 3) started.resolve();
      await release.promise;
      active--;
    }),
  );
  await started.promise;
  try {
    expect(await withProviderSlot({ providerId: "other", env }, async () => active)).toBe(3);
    expect(peak).toBe(3);
  } finally {
    release.resolve();
    await Promise.all(jobs);
  }
});

test("releases slots after failure and cancels waiters", async () => {
  const started = deferred();
  const release = deferred();
  const options = { providerId: "demo", limit: 1, env };
  const holder = withProviderSlot(options, async () => {
    started.resolve();
    await release.promise;
    throw new Error("call failed");
  });
  await started.promise;
  const controller = new AbortController();
  let entered = false;
  const waiting = withProviderSlot({ ...options, signal: controller.signal }, async () => {
    entered = true;
  });
  await delay(50);
  controller.abort();
  await expect(waiting).rejects.toThrow();
  expect(entered).toBeFalse();
  release.resolve();
  await expect(holder).rejects.toThrow("call failed");
  expect(await withProviderSlot(options, async () => 42)).toBe(42);
});

async function startRemoteHolder(): Promise<ChildProcess> {
  const modulePath = path.resolve(import.meta.dir, "../src/lib/providers/concurrency.ts");
  const child = spawn(process.execPath, ["-e", `
    import { withProviderSlot } from ${JSON.stringify(modulePath)};
    await withProviderSlot({ providerId: "shared", limit: 1 }, async () => {
      process.stdout.write("started\\n");
      await new Promise(resolve => setInterval(resolve, 60000));
    });
  `], { env, stdio: ["ignore", "pipe", "inherit"] });
  children.push(child);
  const [chunk] = await once(child.stdout!, "data");
  expect(String(chunk)).toContain("started");
  return child;
}

test("contends across processes and reclaims slots after sudden process exit", async () => {
  const child = await startRemoteHolder();
  const options = { providerId: "shared", limit: 1, env };
  let entered = false;
  const waiting = withProviderSlot(options, async () => {
    entered = true;
  });
  await delay(250);
  expect(entered).toBeFalse();

  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  await waiting;
  expect(entered).toBeTrue();
});

test("rejects invalid limits without running the provider call", async () => {
  for (const limit of [0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await expect(withProviderSlot({ providerId: "demo", limit, env }, async () => {
      throw new Error("unexpected execution");
    })).rejects.toThrow("positive safe integer");
  }
});

test("applies saved limits to stale callers and refreshes queued requests on increase", async () => {
  const options = { providerId: "demo", limit: 5, env };
  saveConfig("", { providers: { demo: { max_concurrency: 1 } } }, { env });
  const started = deferred();
  const release = deferred();
  const holder = withProviderSlot(options, async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  let entered = false;
  const waiting = withProviderSlot(options, async () => { entered = true; });
  try {
    await delay(220);
    expect(entered).toBeFalse();
    saveConfig("", { providers: { demo: { max_concurrency: 2 } } }, { env });
    await waiting;
    expect(entered).toBeTrue();
  } finally {
    release.resolve();
    await Promise.all([holder, waiting]);
  }
});

test("counts high slots after a decrease even when lower slots drain first", async () => {
  const options = { providerId: "demo", limit: 3, env };
  const releases = [deferred(), deferred(), deferred()];
  const holders: Promise<void>[] = [];
  for (const release of releases) {
    const started = deferred();
    holders.push(withProviderSlot(options, async () => {
      started.resolve();
      await release.promise;
    }));
    await started.promise;
  }
  saveConfig("", { providers: { demo: { max_concurrency: 2 } } }, { env });
  releases[0].resolve();
  await holders[0];
  let entered = false;
  const waiting = withProviderSlot(options, async () => { entered = true; });
  try {
    await delay(220);
    expect(entered).toBeFalse();
    releases[1].resolve();
    await holders[1];
    await waiting;
    expect(entered).toBeTrue();
  } finally {
    for (const release of releases) release.resolve();
    await Promise.all([...holders, waiting]);
  }
});

test("a remote high slot counts after the saved limit drops", async () => {
  const options = { providerId: "shared", limit: 2, env };
  saveConfig("", { providers: { shared: { max_concurrency: 2 } } }, { env });
  const started = deferred();
  const release = deferred();
  const holder = withProviderSlot(options, async () => {
    started.resolve();
    await release.promise;
  });
  await started.promise;
  const child = await startRemoteHolder();
  saveConfig("", { providers: { shared: { max_concurrency: 1 } } }, { env });
  release.resolve();
  await holder;
  let entered = false;
  const waiting = withProviderSlot(options, async () => { entered = true; });
  await delay(220);
  expect(entered).toBeFalse();
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  await waiting;
  expect(entered).toBeTrue();
});
