import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import picomatch from "picomatch";
import { parse as parseYaml } from "yaml";
import { startUiServer } from "../src/commands/ui.js";
import {
  CONFIG_SCHEMA_VERSION,
  DEFAULT_CODERABBIT_BATCH_SIZE,
  loadConfig,
  normalizeConfig,
  saveConfig,
  type Config,
} from "../src/lib/config.js";
import { clearMrSnapshotCache } from "../src/lib/mr/export.js";
import { setCachedMrSnapshot } from "../src/lib/mr/export/snapshot-cache.js";
import type { ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { configPath } from "../src/lib/paths.js";
import {
  escapeMinimatchPath,
  getCodeRabbitStatus,
  getCodeRabbitUsage,
  isCodeRabbitQuotaError,
  parseAuthStatusOutput,
  partitionFilesIntoBatches,
  runCodeRabbitMrReview,
  type CodeRabbitEngineSkippedEvent,
  type PluginSubprocessRequest,
} from "../src/lib/plugins/coderabbit.js";
import { parseCodeRabbitNdjsonFinding } from "../src/lib/plugins/coderabbit/parser.js";
import { USAGE_PROBE_TIMEOUT_MS } from "../src/lib/plugins/coderabbit/types.js";
import {
  makeExecutable,
  registerCodeRabbitCleanup,
  runGit,
} from "./helpers/batch-b-coderabbit.js";

const { tempDirs, openServers, isolatedEnv } = registerCodeRabbitCleanup();

function makeDiffFile(filePath: string): MrFileDiff {
  return {
    path: filePath,
    oldPath: filePath,
    status: "M",
    plus: 1,
    minus: 1,
    patch: "@@ -1,1 +1,1 @@\n-export const v = 1;\n+export const v = 2;\n",
  };
}

function createBaseConfig(overrides: Partial<NonNullable<NonNullable<Config["plugins"]>["coderabbit"]>> = {}): Config {
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    cli: {},
    plugins: {
      coderabbit: {
        enabled: true,
        disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
        allowed_hosts: ["github.com"],
        ...overrides,
      },
    },
  };
}

describe("CodeRabbit batch review, quota usage, auth parsing & auto-skip", () => {
  it("round-trips batch_review/batch_size config, omits defaults byte-identically, and validates PUT /api/plugins/coderabbit/config", async () => {
    const { home, cwd, env } = isolatedEnv();
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    // Byte-identical omission when unset or set to default (false / 120)
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: { codex: { enabled: true } },
        plugins: {
          coderabbit: {
            enabled: true,
            disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
            allowed_hosts: ["github.com"],
          },
        },
      },
      { env },
    );
    const baselineToml = fs.readFileSync(configPath(cwd, { env }), "utf8");

    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: { codex: { enabled: true } },
        plugins: {
          coderabbit: {
            enabled: true,
            disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
            allowed_hosts: ["github.com"],
            batch_review: false,
            batch_size: DEFAULT_CODERABBIT_BATCH_SIZE,
          },
        },
      },
      { env },
    );
    assert.equal(fs.readFileSync(configPath(cwd, { env }), "utf8"), baselineToml);

    // Non-default batch_review & batch_size round-trip cleanly
    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: { codex: { enabled: true } },
        plugins: {
          coderabbit: {
            enabled: true,
            disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
            allowed_hosts: ["github.com"],
            batch_review: true,
            batch_size: 80,
          },
        },
      },
      { env },
    );
    const loaded = loadConfig(cwd, { env });
    assert.equal(loaded.plugins?.coderabbit?.batch_review, true);
    assert.equal(loaded.plugins?.coderabbit?.batch_size, 80);

    // Bounds validation
    assert.throws(
      () =>
        normalizeConfig({
          cli: {},
          plugins: { coderabbit: { enabled: false, allowed_hosts: [], batch_size: 19 } },
        }),
      /20 to 140/,
    );
    assert.throws(
      () =>
        normalizeConfig({
          cli: {},
          plugins: { coderabbit: { enabled: false, allowed_hosts: [], batch_size: 141 } },
        }),
      /20 to 140/,
    );
    assert.throws(
      () =>
        normalizeConfig({
          cli: {},
          plugins: { coderabbit: { enabled: false, allowed_hosts: [], batch_review: "yes" } },
        }),
      /boolean/,
    );

    // HTTP PUT /api/plugins/coderabbit/config validation & persistence
    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      pluginSubprocessRunner: async (req) => {
        if (req.args[0] === "--version") return { exitCode: 0, stdout: "1.0.0\n", stderr: "" };
        return { exitCode: 0, stdout: JSON.stringify({ authenticated: true }), stderr: "" };
      },
    });
    openServers.push(ui);

    const badBatchSize = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ batchSize: 15 }),
    });
    assert.equal(badBatchSize.status, 400);

    const badBatchReview = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ batchReview: "true" }),
    });
    assert.equal(badBatchReview.status, 400);

    const putOk = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ batchReview: true, batchSize: 96 }),
    });
    assert.equal(putOk.status, 200);
    const putJson = (await putOk.json()) as {
      ok: boolean;
      plugin: { config: { batch_review?: boolean; batch_size?: number } };
    };
    assert.equal(putJson.plugin.config.batch_review, true);
    assert.equal(putJson.plugin.config.batch_size, 96);

    // Updating another field preserves batch_review & batch_size
    const putDisable = await fetch(`${ui.origin}/api/plugins/coderabbit/config`, {
      method: "PUT",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(putDisable.status, 200);
    const afterConfig = loadConfig(cwd, { env });
    assert.equal(afterConfig.plugins?.coderabbit?.enabled, false);
    assert.equal(afterConfig.plugins?.coderabbit?.batch_review, true);
    assert.equal(afterConfig.plugins?.coderabbit?.batch_size, 96);
  });

  it("parses CodeRabbit v1.0.0 object-shaped user and currentOrg in parseAuthStatusOutput and getCodeRabbitStatus", async () => {
    const v1Stdout = JSON.stringify({
      type: "status",
      phase: "auth",
      status: "authenticated",
      authenticated: true,
      user: {
        name: "zhouliuya",
        email: "lilinxiong1997@gmail.com",
        username: "lilinxiong",
      },
      region: "us",
      provider: "github",
      currentOrg: { name: "lilinxiong" },
      organizations: [{ name: "lilinxiong" }],
    });
    const parsedV1 = parseAuthStatusOutput(v1Stdout, "", 0);
    assert.deepEqual(parsedV1, {
      authenticated: true,
      user: "lilinxiong",
      currentOrg: "lilinxiong",
      region: "us",
      provider: "github",
    });

    // Legacy string fields still work
    const parsedLegacy = parseAuthStatusOutput(
      JSON.stringify({ authenticated: true, user: "dev@example.com", currentOrg: "acme" }),
      "",
      0,
    );
    assert.equal(parsedLegacy.user, "dev@example.com");
    assert.equal(parsedLegacy.currentOrg, "acme");

    const { home, env } = isolatedEnv();
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;
    const status = await getCodeRabbitStatus({
      config: createBaseConfig(),
      env,
      subprocessRunner: async (req) => {
        if (req.args[0] === "--version") return { exitCode: 0, stdout: "coderabbit 1.0.0\n", stderr: "" };
        return { exitCode: 0, stdout: v1Stdout, stderr: "" };
      },
    });
    assert.equal(status.auth.authenticated, true);
    assert.equal(status.auth.user, "lilinxiong");
    assert.equal(status.auth.currentOrg, "lilinxiong");
    assert.equal(status.readyForReview, true);
  });

  it("queries getCodeRabbitUsage with 8s timeout, graceful fallback, and GET /api/plugins/coderabbit/usage repo resolution", async () => {
    const { home, cwd, env } = isolatedEnv();
    const seenRequests: PluginSubprocessRequest[] = [];

    // Missing binary -> graceful fallback
    const missingRes = await getCodeRabbitUsage({ env });
    assert.equal(missingRes.available, false);
    assert.ok(missingRes.error);

    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    // Timeout / thrown error -> graceful fallback without throwing
    const errRes = await getCodeRabbitUsage({
      env,
      cwd,
      subprocessRunner: async (req) => {
        seenRequests.push(req);
        assert.equal(req.timeoutMs, USAGE_PROBE_TIMEOUT_MS);
        throw new Error("coderabbit timed out after 8000ms");
      },
    });
    assert.equal(errRes.available, false);
    assert.ok(errRes.error?.includes("timed out"));

    // Create two local repos: one discovered via workspace_dirs, one via cached snapshot
    const workspaceRoot = path.join(cwd, "ws");
    const repoDiscovered = path.join(workspaceRoot, "app-repo");
    fs.mkdirSync(repoDiscovered, { recursive: true });
    runGit(repoDiscovered, ["init", "-b", "main"]);
    runGit(repoDiscovered, ["remote", "add", "origin", "https://github.com/org/discovered.git"]);

    const repoCached = path.join(cwd, "cached-repo");
    fs.mkdirSync(repoCached, { recursive: true });
    runGit(repoCached, ["init", "-b", "main"]);
    runGit(repoCached, ["remote", "add", "origin", "https://github.com/org/cached.git"]);

    saveConfig(
      cwd,
      {
        schema_version: CONFIG_SCHEMA_VERSION,
        cli: {},
        mr: { workspace_dirs: [workspaceRoot] },
        plugins: {
          coderabbit: {
            enabled: true,
            disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
            allowed_hosts: ["github.com"],
          },
        },
      },
      { env },
    );

    clearMrSnapshotCache();
    setCachedMrSnapshot("https://github.com/org/cached/pull/7", {
      snapshot: {
        canonicalUrl: "https://github.com/org/cached/pull/7",
        platform: "github",
        host: "github.com",
        projectPath: "org/cached",
        iid: 7,
        title: "Cached PR",
        webUrl: "https://github.com/org/cached/pull/7",
        base: { sha: "1111111", ref: "main" },
        head: { sha: "2222222", ref: "feat" },
        files: [],
      },
      repoDir: repoCached,
      auth: { token: "", host: "github.com", platform: "github", source: "none" },
      origin: "https://github.com/org/cached.git",
      loginUrl: "https://github.com/login",
      cachedAt: Date.now(),
    });

    const ui = await startUiServer({
      cwd,
      env,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      pluginSubprocessRunner: async (req) => {
        seenRequests.push(req);
        if (req.args[0] === "usage") {
          const isRepo = req.cwd === repoCached || req.cwd === repoDiscovered;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              type: "status",
              phase: "usage",
              status: "partial",
              organization: "lilinxiong",
              includedReviews: isRepo
                ? {
                    state: "available",
                    repository: req.cwd === repoCached ? "org/cached" : "org/discovered",
                    fullCapacityInMs: 600_000,
                    limit: 3,
                    remaining: 2,
                    rollingWindowMs: 3_600_000,
                  }
                : { state: "unavailable", reason: "not_git_repository" },
              billingPeriod: {
                state: "available",
                scope: "user",
                usageBillingStatus: "inactive",
                reviewsCount: 4,
                reviewSpendingCap: null,
                resetsAt: "2026-12-28T00:00:00.000Z",
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    openServers.push(ui);

    // 1. Cached snapshot canonicalUrl resolves repoCached
    const authHeaders = { "X-Baton-Token": ui.token };
    const resCached = await fetch(
      `${ui.origin}/api/plugins/coderabbit/usage?canonicalUrl=${encodeURIComponent("https://github.com/org/cached/pull/7")}`,
      { headers: authHeaders },
    );
    assert.equal(resCached.status, 200);
    const jsonCached = (await resCached.json()) as {
      ok: boolean;
      available: boolean;
      includedReviews?: { state: string; repository?: string; remaining?: number; limit?: number };
      billingPeriod?: { reviewsCount?: number };
    };
    assert.equal(jsonCached.ok, true);
    assert.equal(jsonCached.available, true);
    assert.equal(jsonCached.includedReviews?.state, "available");
    assert.equal(jsonCached.includedReviews?.repository, "org/cached");
    assert.equal(jsonCached.includedReviews?.remaining, 2);
    assert.equal(jsonCached.billingPeriod?.reviewsCount, 4);

    // 2. Uncached canonicalUrl resolves repoDiscovered via workspace_dirs
    const resDiscovered = await fetch(
      `${ui.origin}/api/plugins/coderabbit/usage?canonicalUrl=${encodeURIComponent("https://github.com/org/discovered/pull/9")}`,
      { headers: authHeaders },
    );
    assert.equal(resDiscovered.status, 200);
    const jsonDiscovered = (await resDiscovered.json()) as {
      includedReviews?: { state: string; repository?: string };
    };
    assert.equal(jsonDiscovered.includedReviews?.state, "available");
    assert.equal(jsonDiscovered.includedReviews?.repository, "org/discovered");

    // 3. No canonicalUrl still succeeds cleanly
    const resPlain = await fetch(`${ui.origin}/api/plugins/coderabbit/usage`, {
      headers: authHeaders,
    });
    assert.equal(resPlain.status, 200);
    const jsonPlain = (await resPlain.json()) as { ok: boolean; available: boolean };
    assert.equal(jsonPlain.ok, true);
    assert.equal(jsonPlain.available, true);

    // 4. Invalid canonicalUrl returns 400
    const resBad = await fetch(`${ui.origin}/api/plugins/coderabbit/usage?canonicalUrl=not-a-url`, {
      headers: authHeaders,
    });
    assert.equal(resBad.status, 400);
    clearMrSnapshotCache();
  });

  it("escapes Minimatch metacharacters in !exclude patterns and avoids false single-file finding fallback", () => {
    const specialPaths = [
      "src/[id]/page.tsx",
      "src/[[...slug]].tsx",
      "src/(auth)/login.tsx",
      "src/@types/index.ts",
      "src/+page.svelte",
      "src/{a,b}.ts",
      "src/a*b.ts",
      "src/a?b.ts",
    ];
    for (const p of specialPaths) {
      const escaped = escapeMinimatchPath(p);
      assert.ok(picomatch(escaped)(p), `Escaped pattern "${escaped}" should match "${p}"`);
    }
    assert.equal(escapeMinimatchPath("docs/notes.md"), "docs/notes.md");

    // Mismatched finding path must not attach onto an unrelated single-file batch
    const mismatched = parseCodeRabbitNdjsonFinding(
      { type: "finding", file: "src/other.ts", line: 1, severity: "major", description: "Bug" },
      "finding",
      [makeDiffFile("src/batch-only.ts")],
    );
    assert.equal(mismatched, null);
  });

  it("runs batched review on ONE prepared worktree, groups by directory, rewrites .coderabbit.yaml per batch without accumulation, and persists engine_file_done per batch", async () => {
    const { home, env } = isolatedEnv();
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const repoDir = path.join(fs.mkdtempSync(path.join(home, "repo-")), "app");
    tempDirs.push(path.dirname(repoDir));
    fs.mkdirSync(repoDir, { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);

    const originalYaml = "reviews:\n  profile: assertive\n";
    fs.writeFileSync(path.join(repoDir, ".coderabbit.yaml"), originalYaml, "utf8");

    // Create 45 reviewable files across 3 directories + 1 excluded file + special-char file
    const filePaths: string[] = [
      "src/alpha/[id].tsx",
      ...Array.from({ length: 17 }, (_, i) => `src/alpha/a${i}.ts`),
      ...Array.from({ length: 15 }, (_, i) => `src/beta/b${i}.ts`),
      ...Array.from({ length: 12 }, (_, i) => `src/gamma/g${i}.ts`),
    ];
    const excludedFile = "docs/README.md";
    for (const rel of [...filePaths, excludedFile]) {
      const abs = path.join(repoDir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, "export const v = 1;\n", "utf8");
    }
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    for (const rel of [...filePaths, excludedFile]) {
      fs.writeFileSync(path.join(repoDir, rel), "export const v = 2;\n", "utf8");
    }
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "head"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    // Keep repoDir clean-aligned at headSha to prove batching avoids direct clean fast path!

    const files = filePaths.map((p) => makeDiffFile(p));
    const expectedBatches = partitionFilesIntoBatches(files, 20);
    assert.equal(expectedBatches.length, 3);
    assert.ok(expectedBatches.every((b) => b.length >= 1 && b.length <= 20));

    const fingerprintsByPath = new Map(
      files.map((f, idx) => [f.path, { fingerprint: `fp-${idx}`, isLfs: false }]),
    );
    const store = await openMrStore({ env });
    try {
      const observedCwds: string[] = [];
      const batchYamls: string[] = [];
      const batchStatuses: string[] = [];
      const persistedCountsBeforeNextBatch: number[] = [];
      const events: Array<ReviewStreamEvent | CodeRabbitEngineSkippedEvent> = [];

      const results = await runCodeRabbitMrReview({
        canonicalUrl: "https://github.com/org/repo/pull/55",
        baseSha,
        headSha,
        files,
        changedPaths: [...filePaths, excludedFile],
        excludedPaths: [excludedFile],
        repoDir,
        config: createBaseConfig({ batch_review: true, batch_size: 20 }),
        store,
        fingerprintsByPath,
        env,
        onEvent: (ev) => {
          events.push(ev);
        },
        cliRunnerOverride: async (req) => {
          const callIdx = observedCwds.length;
          observedCwds.push(req.cwd || "");
          batchYamls.push(fs.readFileSync(path.join(req.cwd!, ".coderabbit.yaml"), "utf8"));
          batchStatuses.push(runGit(req.cwd!, ["status", "--porcelain"]));

          // Check how many files are already persisted in SQLite before this batch finishes
          const doneSoFar = files.filter((f) =>
            Boolean(
              store.getEngineReview({
                canonicalUrl: "https://github.com/org/repo/pull/55",
                path: f.path,
                fingerprint: fingerprintsByPath.get(f.path)!.fingerprint,
                isLfs: false,
                engineId: "coderabbit",
              }),
            ),
          ).length;
          persistedCountsBeforeNextBatch.push(doneSoFar);

          const currentBatch = expectedBatches[callIdx];
          const firstPath = currentBatch[0].path;
          const ndjson = [
            JSON.stringify({
              type: "finding",
              file: firstPath,
              line: 1,
              severity: "minor",
              description: `Finding in batch ${callIdx + 1}`,
            }),
            JSON.stringify({ type: "complete" }),
          ].join("\n");
          req.onStdoutChunk?.(ndjson);
          return { exitCode: 0, stdout: ndjson, stderr: "" };
        },
      });

      assert.equal(results.length, files.length);
      assert.equal(observedCwds.length, 3);
      // Single prepared worktree reused across all batches, never repoDir
      assert.equal(new Set(observedCwds).size, 1);
      assert.notEqual(observedCwds[0], repoDir);
      assert.equal(fs.existsSync(observedCwds[0]), false);
      assert.deepEqual(batchStatuses, ["", "", ""]);

      // Persisted immediately after each batch (batch 1: 0 before; batch 2: batch1.len; batch 3: batch1+batch2)
      assert.deepEqual(persistedCountsBeforeNextBatch, [
        0,
        expectedBatches[0].length,
        expectedBatches[0].length + expectedBatches[1].length,
      ]);

      // Verify .coderabbit.yaml per batch excludes other batches + excludedFile, escapes [id], and doesn't accumulate
      for (let b = 0; b < expectedBatches.length; b++) {
        const yamlText = batchYamls[b];
        assert.ok(yamlText.includes("profile: assertive"));
        const parsedYaml = parseYaml(yamlText) as { reviews?: { path_filters?: string[] } };
        const filters = new Set(parsedYaml.reviews?.path_filters ?? []);
        assert.ok(filters.has("!docs/README.md"));
        for (const kept of expectedBatches[b]) {
          const escaped = escapeMinimatchPath(kept.path);
          assert.equal(filters.has(`!${escaped}`), false, `Batch ${b + 1} must not exclude ${kept.path}`);
        }
        const otherFile = expectedBatches[(b + 1) % expectedBatches.length][0];
        const escapedOther = escapeMinimatchPath(otherFile.path);
        assert.ok(filters.has(`!${escapedOther}`), `Batch ${b + 1} must exclude ${otherFile.path}`);
      }
      const batch2Parsed = parseYaml(batchYamls[1]) as { reviews?: { path_filters?: string[] } };
      assert.ok(batch2Parsed.reviews?.path_filters?.includes("!src/alpha/\\[id\\].tsx"));

      const progressEvents = events.filter((e) => e.type === "engine_progress");
      assert.equal(progressEvents.length, 3);
      assert.deepEqual(
        progressEvents.map((e) => ({ idx: e.clusterIndex, total: e.totalClusters })),
        [
          { idx: 1, total: 3 },
          { idx: 2, total: 3 },
          { idx: 3, total: 3 },
        ],
      );
      const fileDoneEvents = events.filter((e) => e.type === "engine_file_done");
      assert.equal(fileDoneEvents.length, files.length);

      // Original repoDir untouched
      assert.equal(fs.readFileSync(path.join(repoDir, ".coderabbit.yaml"), "utf8"), originalYaml);
    } finally {
      store.close();
    }
  });

  it("emits engine_skipped without throwing when quota is exhausted upfront or mid-batch", async () => {
    const { home, env } = isolatedEnv();
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const repoDir = path.join(fs.mkdtempSync(path.join(home, "repo-")), "app");
    tempDirs.push(path.dirname(repoDir));
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);

    const filePaths = Array.from({ length: 25 }, (_, i) => `src/f${i}.ts`);
    for (const rel of filePaths) {
      fs.writeFileSync(path.join(repoDir, rel), "export const x = 1;\n", "utf8");
    }
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    for (const rel of filePaths) {
      fs.writeFileSync(path.join(repoDir, rel), "export const x = 2;\n", "utf8");
    }
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "head"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const files = filePaths.map((p) => makeDiffFile(p));
    const config = createBaseConfig({ batch_review: true, batch_size: 20 });

    // Case 1: Upfront quota exhausted (remaining = 0, no paid credits)
    let cliCalled = false;
    const upfrontEvents: Array<ReviewStreamEvent | CodeRabbitEngineSkippedEvent> = [];
    const upfrontResults = await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/80",
      baseSha,
      headSha,
      files,
      repoDir,
      config,
      env,
      onEvent: (ev) => {
        upfrontEvents.push(ev);
      },
      usageRunnerOverride: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          includedReviews: {
            state: "available",
            remaining: 0,
            limit: 3,
            fullCapacityInMs: 900_000,
          },
          billingPeriod: { state: "available", usageBillingStatus: "inactive" },
          reviewCredits: { legacyCli: { state: "available", balanceCents: 0 } },
        }),
        stderr: "",
      }),
      cliRunnerOverride: async () => {
        cliCalled = true;
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    assert.equal(cliCalled, false);
    assert.deepEqual(upfrontResults, []);
    assert.equal(upfrontEvents.some((e) => e.type === "engine_error"), false);
    const upfrontSkipped = upfrontEvents.find((e) => e.type === "engine_skipped");
    assert.ok(upfrontSkipped);
    assert.equal(upfrontSkipped.engineId, "coderabbit");
    assert.match(upfrontSkipped.reason, /0\/3 remaining/);

    // Case 2: Mid-batch quota error after batch 1 succeeded
    assert.equal(isCodeRabbitQuotaError("Too many files!"), false);
    assert.equal(isCodeRabbitQuotaError("Rate limit exceeded (429)"), true);

    const store = await openMrStore({ env });
    try {
      const fingerprintsByPath = new Map(
        files.map((f, idx) => [f.path, { fingerprint: `fp-mid-${idx}`, isLfs: false }]),
      );
      const midEvents: Array<ReviewStreamEvent | CodeRabbitEngineSkippedEvent> = [];
      let callNum = 0;

      const midResults = await runCodeRabbitMrReview({
        canonicalUrl: "https://github.com/org/repo/pull/81",
        baseSha,
        headSha,
        files,
        changedPaths: filePaths,
        repoDir,
        config,
        store,
        fingerprintsByPath,
        env,
        onEvent: (ev) => {
          midEvents.push(ev);
        },
        usageRunnerOverride: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({
            includedReviews: { state: "available", remaining: 1, limit: 3 },
            billingPeriod: { state: "available", usageBillingStatus: "inactive" },
          }),
          stderr: "",
        }),
        cliRunnerOverride: async () => {
          callNum += 1;
          if (callNum === 1) {
            return { exitCode: 0, stdout: JSON.stringify({ type: "complete" }) + "\n", stderr: "" };
          }
          return {
            exitCode: 1,
            stdout: JSON.stringify({ type: "error", message: "Rate limit exceeded: rolling window quota reached" }) + "\n",
            stderr: "",
          };
        },
      });

      assert.equal(callNum, 2);
      assert.equal(midResults.length, 20);
      assert.ok(midResults.every((r) => r.context?.parserVersion === 2));
      assert.equal(midEvents.some((e) => e.type === "engine_error"), false);
      const midSkipped = midEvents.find((e) => e.type === "engine_skipped");
      assert.ok(midSkipped);
      assert.equal(midSkipped.doneFiles, 20);
      assert.equal(midSkipped.totalFiles, 25);
      assert.match(midSkipped.reason, /quota|rate limit/i);
    } finally {
      store.close();
    }
  });
});
