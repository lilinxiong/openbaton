import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "bun:test";
import { normalizeConfig, type Config } from "../src/lib/config.js";
import { resolveAvailableEngines } from "../src/lib/mr/engines.js";
import { diffFileFingerprints } from "../src/lib/mr/fingerprint.js";
import { reconcileMrCommentsOnRefresh } from "../src/lib/mr/reconcile.js";
import { reviewMr, streamReviewMr, streamReviewMrFile, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { setHostToken } from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import {
  defaultPluginSubprocessRunner,
  runCodeRabbitMrReview,
} from "../src/lib/plugins/coderabbit.js";
import {
  makeExecutable,
  registerCodeRabbitCleanup,
  runGit,
} from "./helpers/batch-b-coderabbit.js";

const { tempDirs, isolatedEnv, createTempGitRepo } = registerCodeRabbitCleanup();

describe("CodeRabbit Plugin & MR Integration (MR Runner)", () => {
  it("runs CodeRabbit MR review via ephemeral bare repo + detached worktree without mutating repoDir, maps NDJSON findings, and excludes plugin from synthesis & reconcile", async () => {
    const { home, env } = isolatedEnv({
      GITHUB_TOKEN: "ghp_should_be_stripped",
      GITLAB_TOKEN: "glpat_should_be_stripped",
    });
    const { repoDir, baseSha, headSha, fileDiff } = createTempGitRepo(
      "https://github.com/org/repo.git",
    );
    // Check out baseSha so repoDir is NOT aligned at headSha, exercising ephemeral bare repo + sparse worktree
    runGit(repoDir, ["checkout", baseSha]);
    const binPath = makeExecutable(path.join(home, ".local", "bin", "coderabbit"));
    delete env.BATON_CODERABBIT_PATH;

    const config = normalizeConfig({
      cli: {
        codex: { enabled: false },
      },
      mr: {
        enabled: true,
        mode: "cross_review",
        synthesizer_enabled: true,
        synthesizer_engine_id: "coderabbit",
      },
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00Z",
          allowed_hosts: ["github.com"],
        },
      },
    });

    // When plugins.coderabbit is defined, resolveAvailableEngines includes coderabbit with kind='plugin'
    const resolved = resolveAvailableEngines(config);
    const crEngine = resolved.find((e) => e.id === "coderabbit");
    assert.ok(crEngine);
    assert.equal(crEngine.kind, "plugin");
    assert.equal(crEngine.enabled, true);
    assert.equal(crEngine.available, true);

    const store = await openMrStore({ env });
    try {
      let observedCwd = "";
      let observedArgs: string[] = [];
      let observedEnv: NodeJS.ProcessEnv = {};
      let bareConfigDuringRun = "";

      const events: ReviewStreamEvent[] = [];
      const output = await reviewMr({
        canonicalUrl: "https://github.com/org/repo/pull/42",
        baseSha,
        headSha,
        title: "Fix auth check",
        files: [fileDiff],
        config,
        store,
        repoDir,
        engineIds: ["coderabbit"],
        env,
        onEvent: (ev) => {
          events.push(ev);
        },
        cliRunnerOverride: async (req) => {
          observedCwd = req.cwd || "";
          observedArgs = req.args;
          observedEnv = req.env;
          assert.equal(req.command, binPath);
          assert.notEqual(observedCwd, repoDir);
          assert.ok(fs.existsSync(path.join(observedCwd, "src", "auth.ts")));

          // Verify bare repo config had remotes and http.extraheader scrubbed
          const dotGitFile = fs.readFileSync(path.join(observedCwd, ".git"), "utf8");
          const gitdirMatch = /^gitdir:\s*(.+)$/m.exec(dotGitFile);
          assert.ok(gitdirMatch);
          const bareDir = path.resolve(path.dirname(gitdirMatch[1].trim()), "..");
          bareConfigDuringRun = fs.readFileSync(path.join(bareDir, "config"), "utf8");

          const ndjson = [
            JSON.stringify({ type: "review_context", message: "Analyzing diff" }),
            JSON.stringify({
              type: "finding",
              file: "src/auth.ts",
              line: 2,
              severity: "critical",
              title: "Hardcoded admin bypass",
              description: "Allows trivial authentication bypass",
              suggestion: "Remove hardcoded bypass",
              codeSnippet: "if (token === 'admin-bypass') return true;",
            }),
            JSON.stringify({
              type: "unverified_finding",
              file: "src/auth.ts",
              line: 3,
              severity: "minor",
              description: "Empty check only",
            }),
            JSON.stringify({ type: "complete" }),
          ].join("\n");
          req.onStdoutChunk?.(ndjson);
          return { exitCode: 0, stdout: ndjson, stderr: "" };
        },
      });

      // Ephemeral worktree and bare repo cleaned up after run
      assert.ok(observedCwd);
      assert.equal(fs.existsSync(observedCwd), false);
      assert.deepEqual(observedArgs, ["review", "--agent", "--fresh", "--base-commit", baseSha]);
      assert.equal(observedEnv.GITHUB_TOKEN, undefined);
      assert.equal(observedEnv.GITLAB_TOKEN, undefined);
      assert.equal(bareConfigDuringRun.includes("extraheader"), false);
      assert.equal(bareConfigDuringRun.includes("super-secret-token"), false);

      // repoDir remains completely unmutated on baseSha
      assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]), baseSha);
      assert.equal(runGit(repoDir, ["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1);

      // Event stream & finding mapping
      assert.ok(events.some((e) => e.type === "engine_progress"));
      const findingEvents = events.filter((e) => e.type === "engine_finding");
      assert.equal(findingEvents.length, 2);
      assert.equal(findingEvents[0].finding.risk, "high");
      assert.equal(findingEvents[0].finding.newLine, 2);
      assert.equal(findingEvents[0].finding.side, "new");
      assert.equal(findingEvents[1].finding.risk, "medium"); // unverified_finding with severity: "minor" -> medium
      assert.ok(events.some((e) => e.type === "engine_file_done"));
      assert.ok(events.some((e) => e.type === "engine_done"));

      // Excluded from synthesis -> synthesis_error about lacking usable synthesizer or non-plugin check
      const synthErr = events.find((e) => e.type === "synthesis_error");
      assert.ok(synthErr);
      assert.equal(output.syntheses.length, 0);

      // Persisted in SQLite store
      assert.equal(output.engines.coderabbit?.length, 1);
      assert.equal(output.engines.coderabbit?.[0].engineKind, "plugin");
      assert.equal(output.engines.coderabbit?.[0].items.length, 2);

      // Also excluded from reconcile Tier 2 AI verifier
      const prevFiles = [{ ...fileDiff, fingerprint: "fp1" }];
      const nextFiles = [{ ...fileDiff, patch: "@@ -1,3 +1,4 @@\n // changed\n", fingerprint: "fp2" }];
      const fpDiff = diffFileFingerprints(prevFiles, nextFiles, "https://github.com/org/repo/pull/42");
      let reconcilerCalledCli = false;
      const reconcileResult = await reconcileMrCommentsOnRefresh({
        canonicalUrl: "https://github.com/org/repo/pull/42",
        prevHeadSha: baseSha,
        nextHeadSha: headSha,
        prevFiles,
        nextFiles,
        fpDiff,
        comments: [
          {
            id: "c1",
            canonicalUrl: "https://github.com/org/repo/pull/42",
            path: "src/auth.ts",
            hunkIndex: 1,
            side: "new",
            newLine: 2,
            body: "Still open?",
            createdAt: 1,
            updatedAt: 1,
          },
        ],
        config,
        env,
        cliRunnerOverride: async () => {
          reconcilerCalledCli = true;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      });
      assert.equal(reconcilerCalledCli, false);
      assert.equal(reconcileResult.tier2Used, false);

      // Test single-file streamReviewMrFile with plugin engine & error event handling
      const fileErrEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMrFile({
        canonicalUrl: "https://github.com/org/repo/pull/42",
        baseSha,
        headSha,
        file: fileDiff,
        fingerprint: "fp-file-err",
        config,
        store,
        repoDir,
        engineIds: ["coderabbit"],
        forceRefresh: true,
        env,
        cliRunnerOverride: async () => ({
          exitCode: 1,
          stdout: JSON.stringify({ type: "action_required", message: "Please authenticate CodeRabbit" }) + "\n",
          stderr: "",
        }),
      })) {
        fileErrEvents.push(ev);
      }
      const errEvents = fileErrEvents.filter((e) => e.type === "engine_error");
      assert.equal(errEvents.length, 1);
      assert.ok(errEvents[0].error.includes("Please authenticate CodeRabbit"));

      // Ensure streamReviewMr also handles disconnected / shallow history via detached commit-tree synthesis
      const orphanRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-orphan-"));
      tempDirs.push(orphanRepoDir);
      runGit(orphanRepoDir, ["init", "-b", "main"]);
      runGit(orphanRepoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);
      fs.writeFileSync(path.join(orphanRepoDir, "a.ts"), "export const a = 1;\n", "utf8");
      runGit(orphanRepoDir, ["add", "."]);
      runGit(orphanRepoDir, ["commit", "-m", "base"]);
      const orphanBase = runGit(orphanRepoDir, ["rev-parse", "HEAD"]);
      runGit(orphanRepoDir, ["checkout", "--orphan", "other"]);
      fs.writeFileSync(path.join(orphanRepoDir, "a.ts"), "export const a = 2;\n", "utf8");
      runGit(orphanRepoDir, ["add", "."]);
      runGit(orphanRepoDir, ["commit", "-m", "unrelated head"]);
      const orphanHead = runGit(orphanRepoDir, ["rev-parse", "HEAD"]);

      const orphanDiff: MrFileDiff = {
        path: "a.ts",
        oldPath: "a.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;\n",
      };
      const orphanResults = await runCodeRabbitMrReview({
        canonicalUrl: "https://github.com/org/repo/pull/99",
        baseSha: orphanBase,
        headSha: orphanHead,
        files: [orphanDiff],
        repoDir: orphanRepoDir,
        config,
        env,
        cliRunnerOverride: async (req) => {
          // Verify synthesized commit has parent orphanBase and working tree has orphanHead content
          assert.equal(fs.readFileSync(path.join(req.cwd!, "a.ts"), "utf8").trim(), "export const a = 2;");
          assert.equal(runGit(req.cwd!, ["rev-parse", "HEAD^"]), orphanBase);
          return {
            exitCode: 0,
            stdout: JSON.stringify({ type: "complete" }) + "\n",
            stderr: "",
          };
        },
      });
      assert.equal(orphanResults.length, 1);

      // Verify streamReviewMr on empty MR with disallowed host rejects at hard-gate without touching repoDir
      const mrGateEvents: ReviewStreamEvent[] = [];
      for await (const ev of streamReviewMr({
        canonicalUrl: "https://evil.internal.corp/org/repo/pull/1",
        baseSha,
        headSha,
        files: [fileDiff],
        config,
        store,
        repoDir,
        engineIds: ["coderabbit"],
        env,
      })) {
        mrGateEvents.push(ev);
      }
      assert.ok(mrGateEvents.some((e) => e.type === "engine_error" && e.error.includes("not in CodeRabbit allowed_hosts")));
    } finally {
      store.close();
    }
  });

  it("fetches missing MR commit from origin remote into temp bare repo without mutating repoDir and scrubs credentials before worktree", async () => {
    const { env } = isolatedEnv();
    const originBareDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-origin-"));
    const seedCloneDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-seed-"));
    const localRepoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-local-"));
    tempDirs.push(originBareDir, seedCloneDir, localRepoDir);

    runGit(originBareDir, ["init", "--bare", "-b", "main"]);
    runGit(seedCloneDir, ["init", "-b", "main"]);
    runGit(seedCloneDir, ["config", "user.name", "Tester"]);
    runGit(seedCloneDir, ["config", "user.email", "tester@example.com"]);
    runGit(seedCloneDir, ["remote", "add", "origin", originBareDir]);

    const filePath = path.join(seedCloneDir, "src", "feature.ts");
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, "export const v = 1;\n", "utf8");
    runGit(seedCloneDir, ["add", "."]);
    runGit(seedCloneDir, ["commit", "-m", "base"]);
    const baseSha = runGit(seedCloneDir, ["rev-parse", "HEAD"]);
    runGit(seedCloneDir, ["push", "origin", "main"]);

    // Local repo only has baseSha (it does NOT have the MR headSha commit)
    runGit(localRepoDir, ["init", "-b", "temp-init"]);
    runGit(localRepoDir, ["remote", "add", "origin", "https://gitlab.example.com/team/app.git"]);
    runGit(localRepoDir, ["config", "http.extraheader", "PRIVATE-TOKEN: local-config-secret"]);
    runGit(localRepoDir, ["fetch", originBareDir, "main:refs/heads/main"]);
    runGit(localRepoDir, ["checkout", "main"]);

    // Push a new MR commit solely to originBareDir under refs/merge-requests/88/head
    runGit(seedCloneDir, ["checkout", "-b", "feat/remote-only"]);
    fs.writeFileSync(filePath, "export const v = 2;\nexport const remoteOnly = true;\n", "utf8");
    runGit(seedCloneDir, ["add", "."]);
    runGit(seedCloneDir, ["commit", "-m", "mr head commit"]);
    const headSha = runGit(seedCloneDir, ["rev-parse", "HEAD"]);
    runGit(seedCloneDir, ["push", "origin", `${headSha}:refs/merge-requests/88/head`]);

    // Verify localRepoDir does NOT have headSha locally
    const hasHeadLocally = spawnSync("git", ["-C", localRepoDir, "cat-file", "-e", `${headSha}^{commit}`], {
      encoding: "utf8",
    });
    assert.notEqual(hasHeadLocally.status, 0);

    setHostToken("gitlab.example.com", "glpat-mr-fetch-secret", { env });
    const config: Config = {
      schema_version: 4,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["gitlab.example.com"],
        },
      },
    };

    const fetchEnv: NodeJS.ProcessEnv = {
      ...env,
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: `url.file://${originBareDir}.insteadOf`,
      GIT_CONFIG_VALUE_0: "https://gitlab.example.com/team/app.git",
    };

    let bareConfigDuringRun = "";
    let worktreeFileContent = "";
    const results = await runCodeRabbitMrReview({
      canonicalUrl: "https://gitlab.example.com/team/app/-/merge_requests/88",
      baseSha,
      headSha,
      files: [
        {
          path: "src/feature.ts",
          oldPath: "src/feature.ts",
          status: "M",
          plus: 2,
          minus: 1,
          patch: "@@ -1,1 +1,2 @@\n-export const v = 1;\n+export const v = 2;\n+export const remoteOnly = true;",
        },
      ],
      repoDir: localRepoDir,
      config,
      sourceBranch: "feat/remote-only",
      targetBranch: "main",
      env: fetchEnv,
      cliRunnerOverride: async (req) => {
        const bareDir = runGit(req.cwd!, ["rev-parse", "--git-common-dir"]);
        bareConfigDuringRun = fs.readFileSync(path.join(bareDir, "config"), "utf8");
        worktreeFileContent = fs.readFileSync(path.join(req.cwd!, "src", "feature.ts"), "utf8");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "complete" }) + "\n",
          stderr: "",
        };
      },
    });

    assert.equal(results.length, 1);
    assert.ok(worktreeFileContent.includes("remoteOnly = true"));
    assert.equal(bareConfigDuringRun.includes("extraheader"), false);
    assert.equal(bareConfigDuringRun.includes("glpat-mr-fetch-secret"), false);
    assert.equal(bareConfigDuringRun.includes("local-config-secret"), false);
    assert.equal(bareConfigDuringRun.includes("[remote"), false);

    // localRepoDir stays untouched (HEAD is still baseSha, headSha not stored in localRepoDir)
    assert.equal(runGit(localRepoDir, ["rev-parse", "HEAD"]), baseSha);
    const stillMissingLocally = spawnSync("git", ["-C", localRepoDir, "cat-file", "-e", `${headSha}^{commit}`], {
      encoding: "utf8",
    });
    assert.notEqual(stillMissingLocally.status, 0);
  });

  it("uses direct clean-aligned fast path when repoDir is clean at headSha with no excludedPaths", async () => {
    const { home, env } = isolatedEnv();
    const { repoDir, baseSha, headSha, fileDiff } = createTempGitRepo(
      "https://github.com/org/repo.git",
    );
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));

    const config: Config = {
      schema_version: 4,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };

    let observedCwd = "";
    let observedArgs: string[] = [];
    const results = await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/101",
      baseSha,
      headSha,
      files: [fileDiff],
      changedPaths: [fileDiff.path],
      repoDir,
      config,
      env,
      cliRunnerOverride: async (req) => {
        observedCwd = req.cwd || "";
        observedArgs = [...req.args];
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "complete" }) + "\n",
          stderr: "",
        };
      },
    });

    assert.equal(results.length, 1);
    assert.equal(observedCwd, repoDir);
    assert.deepEqual(observedArgs, ["review", "--agent", "--fresh", "--base-commit", baseSha]);
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
    assert.equal(runGit(repoDir, ["worktree", "list", "--porcelain"]).split("worktree ").length - 1, 1);
  });

  it("uses sparse-checkout detached worktree for changedPaths only while preserving .coderabbit.yaml path_filters", async () => {
    const { home, env } = isolatedEnv();
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-cr-sparse-"));
    tempDirs.push(repoDir);
    makeExecutable(path.join(home, ".local", "bin", "coderabbit"));

    runGit(repoDir, ["init", "-b", "main"]);
    runGit(repoDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);

    const originalYaml = "reviews:\n  profile: chill\n";
    fs.writeFileSync(path.join(repoDir, ".coderabbit.yaml"), originalYaml, "utf8");
    fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(repoDir, "untouched/sub"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "src/changed.ts"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "src/untouched.ts"), "export const u = 1;\n", "utf8");
    fs.writeFileSync(path.join(repoDir, "untouched/sub/big.ts"), "export const big = 1;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "base"]);
    const baseSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(repoDir, "src/changed.ts"), "export const a = 2;\n", "utf8");
    runGit(repoDir, ["add", "."]);
    runGit(repoDir, ["commit", "-m", "head"]);
    const headSha = runGit(repoDir, ["rev-parse", "HEAD"]);

    // Checkout baseSha so worktree path is used even without excludedPaths, plus pass excludedPaths
    runGit(repoDir, ["checkout", baseSha]);

    const config: Config = {
      schema_version: 4,
      cli: {},
      plugins: {
        coderabbit: {
          enabled: true,
          disclaimer_accepted_at: "2026-12-18T00:00:00.000Z",
          allowed_hosts: ["github.com"],
        },
      },
    };

    const changedFile: MrFileDiff = {
      path: "src/changed.ts",
      oldPath: "src/changed.ts",
      status: "M",
      plus: 1,
      minus: 1,
      patch: "@@ -1,1 +1,1 @@\n-export const a = 1;\n+export const a = 2;\n",
    };

    let observedCwd = "";
    let hasChanged = false;
    let hasUntouched = true;
    let hasUntouchedNested = true;
    let worktreeYaml = "";
    let worktreeStatus = "dirty";

    const results = await runCodeRabbitMrReview({
      canonicalUrl: "https://github.com/org/repo/pull/102",
      baseSha,
      headSha,
      files: [changedFile],
      changedPaths: ["src/changed.ts"],
      excludedPaths: ["docs/notes.md"],
      repoDir,
      config,
      env,
      cliRunnerOverride: async (req) => {
        observedCwd = req.cwd || "";
        hasChanged = fs.existsSync(path.join(observedCwd, "src/changed.ts"));
        hasUntouched = fs.existsSync(path.join(observedCwd, "src/untouched.ts"));
        hasUntouchedNested = fs.existsSync(path.join(observedCwd, "untouched/sub/big.ts"));
        worktreeYaml = fs.readFileSync(path.join(observedCwd, ".coderabbit.yaml"), "utf8");
        worktreeStatus = runGit(observedCwd, ["status", "--porcelain"]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: "complete" }) + "\n",
          stderr: "",
        };
      },
    });

    assert.equal(results.length, 1);
    assert.notEqual(observedCwd, repoDir);
    assert.equal(hasChanged, true);
    assert.equal(hasUntouched, false);
    assert.equal(hasUntouchedNested, false);
    assert.ok(worktreeYaml.includes("profile: chill"));
    assert.ok(worktreeYaml.includes('"!docs/notes.md"'));
    assert.equal(worktreeStatus, "");
    assert.equal(fs.existsSync(observedCwd), false);
    // repoDir remains untouched
    assert.equal(runGit(repoDir, ["rev-parse", "HEAD"]), baseSha);
    assert.equal(fs.readFileSync(path.join(repoDir, ".coderabbit.yaml"), "utf8"), originalYaml);
    assert.equal(runGit(repoDir, ["status", "--porcelain"]), "");
  });

  it("escalates from SIGTERM to SIGKILL in defaultPluginSubprocessRunner when child traps SIGTERM", async () => {
    const ac = new AbortController();
    let childPid: number | null = null;
    let trappedSigterm = false;
    let stdoutBuf = "";

    const script = [
      "process.on('SIGTERM', () => { process.stdout.write('TRAPPED_SIGTERM\\n'); });",
      "process.stdout.write('READY:' + process.pid + '\\n');",
      "setInterval(() => {}, 1000);",
    ].join(" ");

    const runPromise = defaultPluginSubprocessRunner({
      command: process.execPath,
      args: ["-e", script],
      cwd: os.tmpdir(),
      env: process.env,
      timeoutMs: 15_000,
      signal: ac.signal,
      onStdoutChunk: (chunk) => {
        stdoutBuf += chunk;
        const readyMatch = /READY:(\d+)/.exec(stdoutBuf);
        if (readyMatch && childPid === null) {
          childPid = Number.parseInt(readyMatch[1], 10);
          ac.abort(new Error("plugin test abort"));
        }
        if (stdoutBuf.includes("TRAPPED_SIGTERM")) {
          trappedSigterm = true;
        }
      },
    });

    await assert.rejects(
      () => runPromise,
      (err: unknown) => err instanceof Error && err.name === "AbortError",
    );
    assert.ok(childPid !== null && childPid > 0);
    assert.equal(trappedSigterm, true);
    assert.throws(() => process.kill(childPid!, 0), { code: "ESRCH" });
  });
});
