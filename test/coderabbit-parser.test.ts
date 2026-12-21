import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { CONFIG_SCHEMA_VERSION, type Config } from "../src/lib/config.js";
import type { ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff, ReviewHunkItem } from "../src/lib/mr/types.js";
import {
  runCodeRabbitMrReview,
  type CodeRabbitEngineSkippedEvent,
} from "../src/lib/plugins/coderabbit.js";
import {
  backfillCodeRabbitArtifactSeverities,
  loadCodeRabbitReviewArtifactSeverities,
} from "../src/lib/plugins/coderabbit/artifact-severity.js";
import { parseCodeRabbitNdjsonFinding } from "../src/lib/plugins/coderabbit/parser.js";
import {
  makeExecutable,
  registerCodeRabbitCleanup,
  runGit,
} from "./helpers/batch-b-coderabbit.js";

const { tempDirs, isolatedEnv } = registerCodeRabbitCleanup();

function makeDiffFile(filePath: string): MrFileDiff {
  return {
    path: filePath,
    oldPath: filePath,
    status: "M",
    plus: 2,
    minus: 0,
    patch: "@@ -1,2 +1,4 @@\n export function run() {\n+  const x = 1;\n+  return x;\n }",
  };
}

function createBaseConfig(): Config {
  return {
    schema_version: CONFIG_SCHEMA_VERSION,
    cli: {},
    plugins: {
      coderabbit: {
        enabled: true,
        disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
        allowed_hosts: ["github.com"],
      },
    },
  };
}

describe("CodeRabbit NDJSON parser (camelCase fileName in multi-file batches)", () => {
  it("parses finding and unverified_finding with camelCase fileName when targetFiles.length > 1", () => {
    const targetFiles = [
      makeDiffFile("src/alpha.ts"),
      makeDiffFile("src/beta.ts"),
      makeDiffFile("src/gamma.ts"),
    ];

    const finding = parseCodeRabbitNdjsonFinding(
      {
        type: "finding",
        fileName: "src/beta.ts",
        comment: "Potential null pointer dereference",
        startLine: 2,
        endLine: 3,
        severity: "major",
      },
      "finding",
      targetFiles,
    );
    assert.ok(finding, "finding with camelCase fileName must not be dropped in multi-file batch");
    assert.equal(finding.file.path, "src/beta.ts");
    assert.equal(finding.item.path, "src/beta.ts");
    assert.equal(finding.item.newLine, 2);
    assert.equal(finding.item.endNewLine, 3);
    assert.equal(finding.item.risk, "high");
    assert.equal(finding.item.reason, "Potential null pointer dereference");

    const unverified = parseCodeRabbitNdjsonFinding(
      {
        type: "unverified_finding",
        fileName: "./src/gamma.ts",
        comment: "Verify error handling path",
        startLine: 3,
        severity: "minor",
      },
      "unverified_finding",
      targetFiles,
    );
    assert.ok(unverified, "unverified_finding with camelCase fileName must not be dropped");
    assert.equal(unverified.file.path, "src/gamma.ts");
    assert.equal(unverified.item.path, "src/gamma.ts");
    assert.equal(unverified.item.newLine, 3);
    assert.equal(unverified.item.risk, "medium");
    assert.equal(unverified.item.reason, "Verify error handling path");

    // unverified_finding without severity still falls back to unknown
    const unverifiedNoSeverity = parseCodeRabbitNdjsonFinding(
      {
        type: "unverified_finding",
        fileName: "src/gamma.ts",
        comment: "Check edge case",
        startLine: 2,
      },
      "unverified_finding",
      targetFiles,
    );
    assert.ok(unverifiedNoSeverity);
    assert.equal(unverifiedNoSeverity.item.risk, "unknown");

    // securityFinding.severity fallback when top-level severity is absent
    const securityFinding = parseCodeRabbitNdjsonFinding(
      {
        type: "unverified_finding",
        fileName: "src/alpha.ts",
        comment: "Command injection risk",
        startLine: 2,
        securityFinding: { severity: "critical" },
      },
      "unverified_finding",
      targetFiles,
    );
    assert.ok(securityFinding);
    assert.equal(securityFinding.item.risk, "high");

    // empty top-level severity falls back to securityFinding.severity
    const emptyTopSeverity = parseCodeRabbitNdjsonFinding(
      {
        type: "finding",
        fileName: "src/alpha.ts",
        comment: "Info leak",
        startLine: 2,
        severity: "",
        securityFinding: { severity: "trivial" },
      },
      "finding",
      targetFiles,
    );
    assert.ok(emptyTopSeverity);
    assert.equal(emptyTopSeverity.item.risk, "low");

    // Non-matching fileName must still return null
    const unmatched = parseCodeRabbitNdjsonFinding(
      {
        type: "finding",
        fileName: "src/not-in-batch.ts",
        comment: "Unrelated",
        startLine: 1,
        severity: "minor",
      },
      "finding",
      targetFiles,
    );
    assert.equal(unmatched, null);
  });

  it("emits and persists findings using camelCase fileName in multi-file runCodeRabbitMrReview", async () => {
    const { home, env } = isolatedEnv();
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const repoDir = path.join(fs.mkdtempSync(path.join(home, "repo-")), "app");
    tempDirs.push(path.dirname(repoDir));
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);

    const filePaths = ["src/one.ts", "src/two.ts", "src/three.ts"];
    for (const rel of filePaths) {
      fs.writeFileSync(path.join(repoDir, rel), "export function run() {\n}\n", "utf8");
    }
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    for (const rel of filePaths) {
      fs.writeFileSync(
        path.join(repoDir, rel),
        "export function run() {\n  const x = 1;\n  return x;\n}\n",
        "utf8",
      );
    }
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "head"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const files = filePaths.map((p) => makeDiffFile(p));
    const fingerprintsByPath = new Map(
      files.map((f, idx) => [f.path, { fingerprint: `fp-${idx}`, isLfs: false }]),
    );
    const store = await openMrStore({ env });
    try {
      const events: Array<ReviewStreamEvent | CodeRabbitEngineSkippedEvent> = [];
      const results = await runCodeRabbitMrReview({
        canonicalUrl: "https://github.com/org/repo/pull/91",
        baseSha,
        headSha,
        files,
        changedPaths: filePaths,
        repoDir,
        config: createBaseConfig(),
        store,
        fingerprintsByPath,
        env,
        onEvent: (ev) => {
          events.push(ev);
        },
        cliRunnerOverride: async (req) => {
          const ndjson = [
            JSON.stringify({
              type: "finding",
              fileName: "src/two.ts",
              comment: "Unused local variable x",
              startLine: 2,
              endLine: 3,
              severity: "major",
            }),
            JSON.stringify({
              type: "unverified_finding",
              fileName: "src/three.ts",
              comment: "Double check return contract",
              startLine: 3,
              severity: "minor",
            }),
            JSON.stringify({ type: "complete" }),
          ].join("\n");
          req.onStdoutChunk?.(ndjson);
          return { exitCode: 0, stdout: ndjson, stderr: "" };
        },
      });

      assert.equal(results.length, 3);
      assert.ok(results.every((r) => r.context?.parserVersion === 2));
      const emittedFindings = events.filter((e) => e.type === "engine_finding");
      assert.equal(emittedFindings.length, 2);
      assert.deepEqual(
        emittedFindings.map((e) => ({ path: e.path, reason: e.finding.reason, risk: e.finding.risk })),
        [
          { path: "src/two.ts", reason: "Unused local variable x", risk: "high" },
          { path: "src/three.ts", reason: "Double check return contract", risk: "medium" },
        ],
      );
    } finally {
      store.close();
    }
  });
});

describe("CodeRabbit local artifact severity backfill", () => {
  it("loads latest review artifact severities and backfills unknown findings safely", () => {
    const { home } = isolatedEnv();
    const reviewCwd = path.join(home, "worktree");
    fs.mkdirSync(reviewCwd, { recursive: true });
    const hash = crypto
      .createHash("md5")
      .update(fs.realpathSync(reviewCwd))
      .digest("hex")
      .slice(0, 8);
    const reviewsRoot = path.join(home, ".coderabbit", "reviews");
    const olderDir = path.join(reviewsRoot, hash, "session-a", "reviews", "2026-12-20T10-00-00Z");
    const latestDir = path.join(reviewsRoot, hash, "session-b", "reviews", "2026-12-21T02-00-00Z");
    fs.mkdirSync(olderDir, { recursive: true });
    fs.mkdirSync(latestDir, { recursive: true });

    fs.writeFileSync(
      path.join(olderDir, "c1.json"),
      JSON.stringify({ fileName: "src/a.ts", startLine: 10, endLine: 12, severity: "trivial" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(latestDir, "c1.json"),
      JSON.stringify({ fileName: "src/a.ts", startLine: 10, endLine: 12, severity: "major" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(latestDir, "c2.json"),
      JSON.stringify({
        fileName: "src/a.ts",
        startLine: 10,
        endLine: 15,
        severity: "minor",
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(latestDir, "c3.json"),
      JSON.stringify({
        fileName: "./src/b.ts",
        startLine: 5,
        securityFinding: { severity: "critical" },
      }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(latestDir, "c4.json"),
      JSON.stringify({ fileName: "src/c.ts", startLine: 1, severity: "info" }),
      "utf8",
    );
    fs.writeFileSync(path.join(latestDir, "broken.json"), "{not-json", "utf8");
    // Ambiguous basename across two dirs must not cross-match
    fs.writeFileSync(
      path.join(latestDir, "d1.json"),
      JSON.stringify({ fileName: "pkg1/index.ts", startLine: 2, severity: "major" }),
      "utf8",
    );
    fs.writeFileSync(
      path.join(latestDir, "d2.json"),
      JSON.stringify({ fileName: "pkg2/index.ts", startLine: 2, severity: "minor" }),
      "utf8",
    );

    const loaded = loadCodeRabbitReviewArtifactSeverities(latestDir);
    assert.equal(loaded.length, 6);

    const itemsByFile = new Map<string, ReviewHunkItem[]>([
      [
        "src/a.ts",
        [
          { hunk: 0, newLine: 10, endNewLine: 12, risk: "unknown", reason: "exact", suggestion: "" },
          { hunk: 0, newLine: 10, endNewLine: 15, risk: "unknown", reason: "range2", suggestion: "" },
          { hunk: 0, newLine: 10, endNewLine: 12, risk: "low", reason: "keep known", suggestion: "" },
        ],
      ],
      [
        "src/b.ts",
        [{ hunk: 0, newLine: 5, risk: "unknown", reason: "startLine fallback", suggestion: "" }],
      ],
      [
        "src/c.ts",
        [{ hunk: 0, side: "file", risk: "unknown", reason: "unique fileName", suggestion: "" }],
      ],
      [
        "index.ts",
        [{ hunk: 0, newLine: 2, risk: "unknown", reason: "ambiguous basename", suggestion: "" }],
      ],
    ]);

    const updated = backfillCodeRabbitArtifactSeverities(reviewCwd, itemsByFile, { reviewsRoot });
    assert.equal(updated, 4);
    assert.deepEqual(
      itemsByFile.get("src/a.ts")!.map((i) => i.risk),
      ["high", "medium", "low"],
    );
    assert.equal(itemsByFile.get("src/b.ts")![0].risk, "high");
    assert.equal(itemsByFile.get("src/c.ts")![0].risk, "low");
    assert.equal(itemsByFile.get("index.ts")![0].risk, "unknown");

    // Missing directory degrades silently
    const missingMap = new Map<string, ReviewHunkItem[]>([
      ["src/x.ts", [{ hunk: 0, newLine: 1, risk: "unknown", reason: "x", suggestion: "" }]],
    ]);
    assert.equal(
      backfillCodeRabbitArtifactSeverities(reviewCwd, missingMap, {
        reviewsRoot: path.join(home, "does-not-exist"),
      }),
      0,
    );
    assert.equal(missingMap.get("src/x.ts")![0].risk, "unknown");
  });

  it("backfills unknown unverified_finding severities end-to-end and fails on complete count mismatch", async () => {
    const { home, env } = isolatedEnv();
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const repoDir = path.join(fs.mkdtempSync(path.join(home, "repo-")), "app");
    tempDirs.push(path.dirname(repoDir));
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);
    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "export const a = 1;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repoDir, "src/a.ts"), "export const a = 2;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "head"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    const files = [makeDiffFile("src/a.ts")];
    const fingerprintsByPath = new Map([["src/a.ts", { fingerprint: "fp-a", isLfs: false }]]);
    const store = await openMrStore({ env });
    try {
      // 1) complete reports findings > 0 but 0 matched -> must throw and persist nothing
      const mismatchEvents: Array<ReviewStreamEvent | CodeRabbitEngineSkippedEvent> = [];
      await assert.rejects(
        () =>
          runCodeRabbitMrReview({
            canonicalUrl: "https://github.com/org/repo/pull/92",
            baseSha,
            headSha,
            files,
            changedPaths: ["src/a.ts"],
            repoDir,
            config: createBaseConfig(),
            store,
            fingerprintsByPath,
            env,
            onEvent: (ev) => {
              mismatchEvents.push(ev);
            },
            cliRunnerOverride: async (req) => {
              const ndjson = JSON.stringify({
                type: "complete",
                findings: 1,
                unverifiedFindings: 2,
              });
              req.onStdoutChunk?.(ndjson);
              return { exitCode: 0, stdout: ndjson, stderr: "" };
            },
          }),
        /reported 3 finding\(s\).*0 matched/i,
      );
      assert.ok(mismatchEvents.some((e) => e.type === "engine_error"));
      assert.equal(
        store.listEngineReviews({ canonicalUrl: "https://github.com/org/repo/pull/92" }).length,
        0,
      );

      // 2) unverified_finding with no severity is backfilled from ~/.coderabbit/reviews
      const results = await runCodeRabbitMrReview({
        canonicalUrl: "https://github.com/org/repo/pull/93",
        baseSha,
        headSha,
        files,
        changedPaths: ["src/a.ts"],
        repoDir,
        config: createBaseConfig(),
        store,
        fingerprintsByPath,
        env,
        cliRunnerOverride: async (req) => {
          const hash = crypto
            .createHash("md5")
            .update(fs.realpathSync(req.cwd!))
            .digest("hex")
            .slice(0, 8);
          const artDir = path.join(
            home,
            ".coderabbit",
            "reviews",
            hash,
            "s1",
            "reviews",
            "2026-12-21T03-00-00Z",
          );
          fs.mkdirSync(artDir, { recursive: true });
          fs.writeFileSync(
            path.join(artDir, "finding.json"),
            JSON.stringify({
              fileName: "src/a.ts",
              startLine: 2,
              endLine: 2,
              severity: "major",
            }),
            "utf8",
          );
          const ndjson = [
            JSON.stringify({
              type: "unverified_finding",
              fileName: "src/a.ts",
              comment: "Needs guard",
              startLine: 2,
              endLine: 2,
            }),
            JSON.stringify({ type: "complete", findings: 0, unverifiedFindings: 1 }),
          ].join("\n");
          req.onStdoutChunk?.(ndjson);
          return { exitCode: 0, stdout: ndjson, stderr: "" };
        },
      });
      assert.equal(results.length, 1);
      assert.equal(results[0].context?.parserVersion, 2);
      assert.equal(results[0].items[0].risk, "high");
      const cached = store.getEngineReview({
        canonicalUrl: "https://github.com/org/repo/pull/93",
        path: "src/a.ts",
        fingerprint: "fp-a",
        engineId: "coderabbit",
      });
      assert.equal(cached?.items[0].risk, "high");
      assert.equal(cached?.context?.parserVersion, 2);
    } finally {
      store.close();
    }
  });
});
