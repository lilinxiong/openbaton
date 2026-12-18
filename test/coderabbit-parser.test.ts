import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { CONFIG_SCHEMA_VERSION, type Config } from "../src/lib/config.js";
import type { ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import {
  runCodeRabbitMrReview,
  type CodeRabbitEngineSkippedEvent,
} from "../src/lib/plugins/coderabbit.js";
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
    assert.equal(unverified.item.risk, "unknown");
    assert.equal(unverified.item.reason, "Verify error handling path");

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
      const emittedFindings = events.filter((e) => e.type === "engine_finding");
      assert.equal(emittedFindings.length, 2);
      assert.deepEqual(
        emittedFindings.map((e) => ({ path: e.path, reason: e.finding.reason })),
        [
          { path: "src/two.ts", reason: "Unused local variable x" },
          { path: "src/three.ts", reason: "Double check return contract" },
        ],
      );
    } finally {
      store.close();
    }
  });
});
