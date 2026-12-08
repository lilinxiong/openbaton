import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { run } from "../src/cli.js";
import { resolveDirectoryOpener, resolveTrustedExecutable } from "../src/lib/fs-utils.js";
import { evaluateGuard, matchesScope } from "../src/lib/guard.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function withTempRepo(fn: (repoDir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-guard-test-"));
  try {
    git(dir, "init");
    git(dir, "config", "user.email", "guard-test@example.com");
    git(dir, "config", "user.name", "Guard Test");
    fs.mkdirSync(path.join(dir, "src", "lib"), { recursive: true });
    fs.writeFileSync(path.join(dir, "README.md"), "# Test Repo\n", "utf8");
    fs.writeFileSync(path.join(dir, "src", "lib", "a.ts"), "export const a = 1;\n", "utf8");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "initial commit");
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("matchesScope", () => {
  it("supports normalized POSIX paths, exact file matches, and directory prefixes", () => {
    assert.equal(matchesScope("src/lib/a.ts", ["src/lib/a.ts"]), true);
    assert.equal(matchesScope("./src\\lib\\a.ts", ["src/lib/a.ts"]), true);
    assert.equal(matchesScope("src/lib/a.ts", ["src/lib"]), true);
    assert.equal(matchesScope("src/lib/a.ts", ["src/lib/"]), true);
    assert.equal(matchesScope("src/lib", ["src/lib/"]), false);
    assert.equal(matchesScope("src/library/a.ts", ["src/lib"]), false);
    assert.equal(matchesScope("src/lib/a.ts", ["."]), true);
    assert.equal(matchesScope("", ["."]), false);
  });

  it("supports basic glob patterns '*', '**', and '?'", () => {
    assert.equal(matchesScope("src/lib/a.ts", ["src/lib/*.ts"]), true);
    assert.equal(matchesScope("src/lib/sub/a.ts", ["src/lib/*.ts"]), false);
    assert.equal(matchesScope("src/a.ts", ["src/**/*.ts"]), true);
    assert.equal(matchesScope("src/lib/sub/a.ts", ["src/**/*.ts"]), true);
    assert.equal(matchesScope("test/a.ts", ["src/**/*.ts"]), false);
    assert.equal(matchesScope("a.ts", ["**/*.ts"]), true);
    assert.equal(matchesScope("src/lib/a.ts", ["**/*.ts"]), true);
    assert.equal(matchesScope("src/lib/ab.ts", ["src/lib/a?.ts"]), true);
    assert.equal(matchesScope("src/lib/a.ts", ["src/lib/a?.ts"]), false);
    assert.equal(matchesScope("src/lib/abc.ts", ["src/lib/a?.ts"]), false);
  });
});

describe("evaluateGuard", () => {
  it("passes on a clean repository in both read-only and write modes", () => {
    withTempRepo((repo) => {
      const readOnlyResult = evaluateGuard({
        cwd: repo,
        brief: { mode: "read-only", scope: [] },
      });
      assert.deepEqual(readOnlyResult, {
        ok: true,
        changed_files: [],
        added_lines: 0,
        deleted_lines: 0,
        total_diff_lines: 0,
        violations: [],
      });

      const writeResult = evaluateGuard({
        cwd: repo,
        brief: { mode: "write", scope: ["src/lib"] },
      });
      assert.equal(writeResult.ok, true);
      assert.deepEqual(writeResult.violations, []);
    });
  });

  it("detects read-only violations for tracked and untracked changes", () => {
    withTempRepo((repo) => {
      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 2;\n", "utf8");
      fs.writeFileSync(path.join(repo, "notes.txt"), "line1\nline2\n", "utf8");

      const result = evaluateGuard({
        cwd: repo,
        brief: { mode: "read-only", scope: [] },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(result.changed_files, ["notes.txt", "src/lib/a.ts"]);
      assert.equal(result.added_lines, 3);
      assert.equal(result.deleted_lines, 1);
      assert.equal(result.total_diff_lines, 4);
      assert.equal(result.violations.length, 1);
      assert.equal(result.violations[0].type, "read_only_violation");
    });
  });

  it("allows in-scope file, directory, and glob edits and rejects out-of-scope files", () => {
    withTempRepo((repo) => {
      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 2;\n", "utf8");
      fs.writeFileSync(path.join(repo, "src", "lib", "b.ts"), "export const b = 1;\n", "utf8");
      fs.mkdirSync(path.join(repo, "test"), { recursive: true });
      fs.writeFileSync(path.join(repo, "test", "guard.test.ts"), "// test\n", "utf8");

      const passResult = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib/a.ts", "src/lib/", "test/*.test.ts"],
        },
      });
      assert.equal(passResult.ok, true);
      assert.deepEqual(passResult.changed_files, ["src/lib/a.ts", "src/lib/b.ts", "test/guard.test.ts"]);
      assert.deepEqual(passResult.violations, []);

      fs.writeFileSync(path.join(repo, "README.md"), "# Modified\n", "utf8");
      const failResult = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib", "test/**/*.ts"],
        },
      });
      assert.equal(failResult.ok, false);
      assert.equal(failResult.violations.length, 1);
      assert.equal(failResult.violations[0].type, "out_of_scope");
      assert.equal(failResult.violations[0].file, "README.md");
    });
  });

  it("disables scope drift violations when stopOnScopeDrift is false", () => {
    withTempRepo((repo) => {
      fs.writeFileSync(path.join(repo, "README.md"), "# Drift allowed\n", "utf8");

      const result = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib"],
          guardrails: { stopOnScopeDrift: false },
        },
      });

      assert.equal(result.ok, true);
      assert.deepEqual(result.changed_files, ["README.md"]);
      assert.deepEqual(result.violations, []);
    });
  });

  it("enforces maxFiles and maxDiffLines guardrails", () => {
    withTempRepo((repo) => {
      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 10;\nexport const x = 20;\n", "utf8");
      fs.writeFileSync(path.join(repo, "src", "lib", "b.ts"), "1\n2\n3\n", "utf8");

      const exactResult = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib"],
          guardrails: { maxFiles: 2, maxDiffLines: 6 },
        },
      });
      assert.equal(exactResult.added_lines, 5);
      assert.equal(exactResult.deleted_lines, 1);
      assert.equal(exactResult.total_diff_lines, 6);
      assert.equal(exactResult.ok, true);

      const exceededResult = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib"],
          guardrails: { maxFiles: 1, maxDiffLines: 5 },
        },
      });
      assert.equal(exceededResult.ok, false);
      assert.deepEqual(
        exceededResult.violations.map((v) => v.type),
        ["max_files_exceeded", "max_diff_lines_exceeded"],
      );
    });
  });

  it("detects nested untracked text files and ignores binary NUL-byte untracked files in line counts", () => {
    withTempRepo((repo) => {
      fs.mkdirSync(path.join(repo, "src", "lib", "nested"), { recursive: true });
      fs.writeFileSync(path.join(repo, "src", "lib", "nested", "no-trailing.txt"), "one\ntwo", "utf8");
      fs.writeFileSync(path.join(repo, "src", "lib", "nested", "empty.txt"), "", "utf8");
      fs.writeFileSync(path.join(repo, "src", "lib", "nested", "bin.dat"), Buffer.from([0x00, 0x01, 0x0a, 0x02]));

      const result = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib/**"],
        },
      });

      assert.equal(result.ok, true);
      assert.deepEqual(result.changed_files, [
        "src/lib/nested/bin.dat",
        "src/lib/nested/empty.txt",
        "src/lib/nested/no-trailing.txt",
      ]);
      assert.equal(result.added_lines, 2);
      assert.equal(result.deleted_lines, 0);
      assert.equal(result.total_diff_lines, 2);
    });
  });

  it("combines staged and unstaged diffs and checks both paths on rename", () => {
    withTempRepo((repo) => {
      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 2;\n", "utf8");
      git(repo, "add", "src/lib/a.ts");
      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 2;\nexport const b = 3;\n", "utf8");
      git(repo, "mv", "README.md", "src/lib/README.md");

      const result = evaluateGuard({
        cwd: repo,
        brief: {
          mode: "write",
          scope: ["src/lib"],
        },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(result.changed_files, ["README.md", "src/lib/README.md", "src/lib/a.ts"]);
      assert.equal(result.added_lines, 2);
      assert.equal(result.deleted_lines, 1);
      assert.equal(result.total_diff_lines, 3);
      assert.deepEqual(result.violations.map((v) => v.file), ["README.md"]);
    });
  });

  it("compares committed, working-tree, and untracked changes against baseRef", () => {
    withTempRepo((repo) => {
      const baseRef = git(repo, "rev-parse", "HEAD").trim();

      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 1;\nexport const b = 2;\n", "utf8");
      git(repo, "add", "src/lib/a.ts");
      git(repo, "commit", "-m", "in-scope commit");

      fs.writeFileSync(path.join(repo, "README.md"), "# Committed drift\nline 2\n", "utf8");
      git(repo, "add", "README.md");
      git(repo, "commit", "-m", "out-of-scope commit");

      fs.writeFileSync(path.join(repo, "src", "lib", "untracked.ts"), "export const u = 1;\n", "utf8");

      const result = evaluateGuard({
        cwd: repo,
        baseRef,
        brief: {
          mode: "write",
          scope: ["src/lib"],
        },
      });

      assert.equal(result.ok, false);
      assert.deepEqual(result.changed_files, ["README.md", "src/lib/a.ts", "src/lib/untracked.ts"]);
      assert.equal(result.added_lines, 4);
      assert.equal(result.deleted_lines, 1);
      assert.equal(result.total_diff_lines, 5);
      assert.equal(result.violations.length, 1);
      assert.equal(result.violations[0].type, "out_of_scope");
      assert.equal(result.violations[0].file, "README.md");
    });
  });

  it("throws GUARD_NOT_GIT_REPO for non-git or missing directories", () => {
    const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-nongit-test-"));
    try {
      assert.throws(
        () =>
          evaluateGuard({
            cwd: nonGitDir,
            brief: { mode: "read-only", scope: [] },
          }),
        /^Error: GUARD_NOT_GIT_REPO:/,
      );

      assert.throws(
        () =>
          evaluateGuard({
            cwd: path.join(nonGitDir, "missing-subdir"),
            brief: { mode: "read-only", scope: [] },
          }),
        /^Error: GUARD_NOT_GIT_REPO:/,
      );
    } finally {
      fs.rmSync(nonGitDir, { recursive: true, force: true });
    }
  });

  it("baton guard CLI returns 0 on clean/in-scope repo and 2 with JSON payload on drift", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "baton-guard-cli-repo-"));
    const outerDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-brief-"));
    try {
      git(repo, "init");
      git(repo, "config", "user.email", "guard-test@example.com");
      git(repo, "config", "user.name", "Guard Test");
      fs.mkdirSync(path.join(repo, "src", "lib"), { recursive: true });
      fs.writeFileSync(path.join(repo, "README.md"), "# Test Repo\n", "utf8");
      fs.writeFileSync(path.join(repo, "src", "lib", "a.ts"), "export const a = 1;\n", "utf8");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "initial commit");

      const brief = {
        goal: "Edit only src/lib/a.ts",
        decisions: [],
        scope: ["src/lib/a.ts"],
        acceptance: ["tests pass"],
        context: [],
        constraints: [],
        mode: "write",
        guardrails: { maxFiles: 1, maxDiffLines: 10 },
      };
      const outerBrief = path.join(outerDir, "brief.json");
      fs.writeFileSync(outerBrief, JSON.stringify(brief), "utf8");

      let out = "";
      let err = "";
      const passCode = await run(["guard", "--brief", outerBrief, "--cwd", repo, "--json"], {
        cwd: outerDir,
        stdout: { write: (s: string) => { out += s; return true; } },
        stderr: { write: (s: string) => { err += s; return true; } },
      });
      assert.equal(passCode, 0);
      assert.equal(err, "");
      assert.equal(JSON.parse(out).ok, true);

      fs.writeFileSync(path.join(repo, "README.md"), "# Drift\n", "utf8");
      let driftOut = "";
      const failCode = await run(["guard", "--brief", outerBrief, "--cwd", repo, "--json"], {
        cwd: outerDir,
        stdout: { write: (s: string) => { driftOut += s; return true; } },
        stderr: { write: (s: string) => { err += s; return true; } },
      });
      assert.equal(failCode, 2);
      const parsed = JSON.parse(driftOut);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.violations[0].type, "out_of_scope");
      assert.equal(parsed.violations[0].file, "README.md");
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
      fs.rmSync(outerDir, { recursive: true, force: true });
    }
  });
});

describe("resolveTrustedExecutable and resolveDirectoryOpener", () => {
  function writeExecutable(filePath: string, content = "#!/bin/sh\nexit 0\n"): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, content, { encoding: "utf8", mode: 0o755 });
    fs.chmodSync(filePath, 0o755);
  }

  it("ignores fake git in excluded cwd even when '.' or cwd is first in PATH, and resolves trusted POSIX binary", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-exec-posix-"));
    try {
      const repoDir = path.join(root, "repo");
      const repoSubDir = path.join(repoDir, "scripts");
      const trustedBinDir = path.join(root, "trusted-bin");
      const fakeRepoGit = path.join(repoDir, "git");
      const fakeSubGit = path.join(repoSubDir, "git");
      const trustedGit = path.join(trustedBinDir, "git");

      writeExecutable(fakeRepoGit);
      writeExecutable(fakeSubGit);
      writeExecutable(trustedGit);

      const resolved = resolveTrustedExecutable("git", {
        platform: "linux",
        excludeDirs: [repoDir],
        env: {
          PATH: [
            ".",
            "..",
            "./scripts",
            repoDir,
            repoSubDir,
            trustedBinDir,
          ].join(":"),
        },
      });

      assert.equal(resolved, trustedGit);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores fake git.exe in excluded cwd on win32, reads Path case-insensitively, and respects PATHEXT", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-exec-win32-"));
    try {
      const repoDir = path.join(root, "untrusted-checkout");
      const trustedBinDir = path.join(root, "ProgramFilesGit", "cmd");
      const fakeExe = path.join(repoDir, "git.exe");
      const fakeCmd = path.join(repoDir, "git.cmd");
      const trustedExe = path.join(trustedBinDir, "git.exe");

      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(fakeExe, "fake", "utf8");
      fs.writeFileSync(fakeCmd, "fake", "utf8");
      fs.mkdirSync(trustedBinDir, { recursive: true });
      fs.writeFileSync(trustedExe, "trusted", "utf8");

      const resolved = resolveTrustedExecutable("git", {
        platform: "win32",
        excludeDirs: [repoDir],
        env: {
          Path: [".", "..", "relative\\bin", repoDir, trustedBinDir].join(";"),
          PATHEXT: ".EXE;.CMD;.BAT;.COM",
        },
      });

      assert.equal(resolved, trustedExe);

      const customExtDir = path.join(root, "custom-ext-bin");
      const trustedCmd = path.join(customExtDir, "git.cmd");
      fs.mkdirSync(customExtDir, { recursive: true });
      fs.writeFileSync(trustedCmd, "cmd", "utf8");

      const resolvedCmd = resolveTrustedExecutable("git", {
        platform: "win32",
        excludeDirs: [repoDir],
        env: {
          Path: `${repoDir};${customExtDir}`,
          PATHEXT: ".CMD;.EXE",
        },
      });

      assert.equal(resolvedCmd, trustedCmd);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns null when only excluded, relative, non-executable, or bare-name targets exist", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-exec-null-"));
    try {
      const repoDir = path.join(root, "repo");
      const nonExecDir = path.join(root, "non-exec");
      const dirCollision = path.join(root, "dir-collision");
      writeExecutable(path.join(repoDir, "git"));
      fs.writeFileSync(path.join(repoDir, "git.exe"), "fake", "utf8");

      fs.mkdirSync(nonExecDir, { recursive: true });
      fs.writeFileSync(path.join(nonExecDir, "git"), "not executable", { mode: 0o644 });
      fs.chmodSync(path.join(nonExecDir, "git"), 0o644);

      fs.mkdirSync(path.join(dirCollision, "git"), { recursive: true });

      assert.equal(
        resolveTrustedExecutable("git", {
          platform: "linux",
          excludeDirs: [repoDir],
          env: { PATH: `.:..:rel/bin:${repoDir}:${nonExecDir}:${dirCollision}` },
        }),
        null,
      );

      assert.equal(
        resolveTrustedExecutable("git", {
          platform: "win32",
          excludeDirs: [repoDir],
          env: { PATH: `.;..;rel\\bin;${repoDir}` },
        }),
        null,
      );

      assert.equal(
        resolveTrustedExecutable("./git", {
          platform: "linux",
          env: { PATH: root },
        }),
        null,
      );
      assert.equal(
        resolveTrustedExecutable("../git", {
          platform: "win32",
          env: { PATH: root },
        }),
        null,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("supports fallbackPaths only when absolute and outside excludeDirs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-exec-fallback-"));
    try {
      const repoDir = path.join(root, "repo");
      const fallbackDir = path.join(root, "fallback-bin");
      const excludedGit = path.join(repoDir, "git");
      const trustedGit = path.join(fallbackDir, "git");

      writeExecutable(excludedGit);
      writeExecutable(trustedGit);

      assert.equal(
        resolveTrustedExecutable("git", {
          platform: "linux",
          excludeDirs: [repoDir],
          env: { PATH: "" },
          fallbackPaths: ["./git", excludedGit, trustedGit],
        }),
        trustedGit,
      );

      assert.equal(
        resolveTrustedExecutable("git", {
          platform: "linux",
          excludeDirs: [repoDir],
          env: { PATH: "" },
          fallbackPaths: ["relative/git", excludedGit],
        }),
        null,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveDirectoryOpener on win32 resolves %SystemRoot%\\explorer.exe and ignores fake explorer.exe in cwd", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-opener-win32-"));
    try {
      const repoDir = path.join(root, "repo");
      fs.mkdirSync(repoDir, { recursive: true });
      fs.writeFileSync(path.join(repoDir, "explorer.exe"), "hijack", "utf8");

      assert.equal(
        resolveDirectoryOpener({
          platform: "win32",
          excludeDirs: [repoDir],
          env: {
            PATH: `.;${repoDir}`,
            SystemRoot: "D:\\WinOS",
          },
        }),
        "D:\\WinOS\\explorer.exe",
      );

      assert.equal(
        resolveDirectoryOpener({
          platform: "win32",
          excludeDirs: [repoDir],
          env: {
            PATH: `.;${repoDir}`,
          },
        }),
        "C:\\Windows\\explorer.exe",
      );

      assert.equal(
        resolveDirectoryOpener({
          platform: "win32",
          excludeDirs: [repoDir],
          env: {
            SystemRoot: repoDir,
          },
        }),
        null,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolveDirectoryOpener on POSIX excludes cwd and caller excludeDirs", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-opener-posix-"));
    try {
      const repoDir = path.join(root, "repo");
      const trustedBinDir = path.join(root, "bin");
      writeExecutable(path.join(repoDir, "xdg-open"));
      const trustedXdgOpen = path.join(trustedBinDir, "xdg-open");
      writeExecutable(trustedXdgOpen);

      assert.equal(
        resolveDirectoryOpener({
          platform: "linux",
          excludeDirs: [repoDir],
          env: { PATH: `.:${repoDir}:${trustedBinDir}` },
        }),
        trustedXdgOpen,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("evaluateGuard ignores fake git in repo cwd and throws GUARD_GIT_NOT_FOUND when no trusted git exists", () => {
    withTempRepo((repo) => {
      const realGit = resolveTrustedExecutable("git", { excludeDirs: [repo] });
      assert.ok(realGit, "expected system git executable to exist");
      const fakeGit = path.join(repo, "git");
      writeExecutable(fakeGit, "#!/bin/sh\necho HIJACKED >&2\nexit 99\n");

      const originalPath = process.env.PATH;
      try {
        process.env.PATH = `${repo}${path.delimiter}${path.dirname(realGit)}`;
        const result = evaluateGuard({
          cwd: repo,
          brief: { mode: "write", scope: ["git"] },
        });
        assert.equal(result.ok, true);

        process.env.PATH = repo;
        assert.throws(
          () =>
            evaluateGuard({
              cwd: repo,
              brief: { mode: "read-only", scope: [] },
            }),
          /^Error: GUARD_GIT_NOT_FOUND:/,
        );
      } finally {
        if (originalPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = originalPath;
        }
      }
    });
  });

  it("directExecutableOnly skips .cmd/.bat shims on win32 and resolves later .exe", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "baton-win-direct-"));
    try {
      const shimDir = path.join(root, "shim");
      const binDir = path.join(root, "bin");
      fs.mkdirSync(shimDir, { recursive: true });
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(path.join(shimDir, "git.cmd"), "@echo off\n", "utf8");
      fs.writeFileSync(path.join(shimDir, "git.bat"), "@echo off\n", "utf8");
      const realGitExe = path.join(binDir, "git.exe");
      fs.writeFileSync(realGitExe, "MZ", "utf8");

      const resolved = resolveTrustedExecutable("git", {
        platform: "win32",
        directExecutableOnly: true,
        env: {
          Path: `${shimDir};${binDir}`,
          PATHEXT: ".CMD;.BAT;.EXE;.COM",
        },
      });
      assert.equal(resolved, realGitExe);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to trusted POSIX default system dirs when PATH is unset, but returns null for empty PATH", () => {
    if (process.platform === "win32") return;
    const unsetResolved = resolveTrustedExecutable("sh", { env: {} });
    assert.ok(unsetResolved && path.isAbsolute(unsetResolved), "expected /bin/sh or /usr/bin/sh when PATH is unset");
    assert.equal(resolveTrustedExecutable("sh", { env: { PATH: "" } }), null);
  });
});
