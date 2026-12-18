import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import {
  getMrReviewMarkdownPath,
  renderMrReviewMarkdown,
  syncMrReviewMarkdown,
} from "../src/lib/mr/markdown.js";
import {
  clearHostAuth,
  deleteEngineApiKey,
  getEngineApiKey,
  getHostCookies,
  getHostToken,
  listHostAuthSummaries,
  loadMrSecrets,
  maskSecret,
  setEngineApiKey,
  setHostCookies,
  setHostToken,
} from "../src/lib/mr/secrets.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { mrReviewsDir, mrSecretsPath } from "../src/lib/paths.js";
import {
  classifyMoveFile,
  isTrivialMoveFile,
} from "../ui/src/components/mr/diffUtils.js";
import { registerMrFoundationCleanup } from "./helpers/batch-b-mr-foundation.js";

const { isolated } = registerMrFoundationCleanup();

describe("MR comments CRUD and Markdown export", () => {
  it("sanitizes markdown review filenames against path traversal and bounds length", () => {
    const { home } = isolated();
    const reviewsDir = mrReviewsDir(home);

    const normal = getMrReviewMarkdownPath(
      {
        host: "gitlab.example.com:8443",
        projectPath: "team/sub/app",
        iid: 42,
        platform: "gitlab",
      },
      home,
    );
    assert.equal(
      normal,
      path.join(reviewsDir, "gitlab.example.com-8443-team-sub-app-mr-42.md"),
    );

    const traversal = getMrReviewMarkdownPath(
      {
        host: "../../evil.com\\..",
        projectPath: "../../../etc/passwd/" + "a".repeat(200),
        iid: "../99",
        platform: "github",
      },
      home,
    );
    assert.equal(path.dirname(traversal), path.resolve(reviewsDir));
    const base = path.basename(traversal);
    assert.ok(!base.includes(".."));
    assert.ok(!base.includes("/"));
    assert.ok(!base.includes("\\"));
    assert.match(base, /^[a-zA-Z0-9._-]+-pr-[a-zA-Z0-9._-]+\.md$/);
    assert.ok(base.length <= 180);
  });

  it("persists mr_comments CRUD in SQLite and syncs agent-ready Markdown document", async () => {
    const { home } = isolated();
    const store = await openMrStore(home);
    const url = "https://gitlab.example.com/team/app/-/merge_requests/77";

    try {
      const c1 = store.upsertMrComment({
        canonicalUrl: url,
        path: "src/b.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 25,
        codeSnippet: "const x = foo();",
        body: "Handle null return from foo()",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "high",
        createdAt: 1000,
        updatedAt: 1000,
      });

      const c2 = store.upsertMrComment({
        canonicalUrl: url,
        path: "src/a.ts",
        side: "file",
        codeSnippet: "```ts\nconsole.log('nested fence');\n```",
        body: "Add unit test coverage for this file.",
        createdAt: 2000,
        updatedAt: 2000,
      });

      const updatedC1 = store.upsertMrComment({
        id: c1.id,
        canonicalUrl: url,
        path: "src/b.ts",
        hunkIndex: 1,
        side: "new",
        newLine: 25,
        codeSnippet: "const x = foo();",
        body: "Handle null return from foo() and throw typed error",
        sourceEngine: "Codex (Synthesis)",
        sourceModel: "gpt-5.3-codex",
        risk: "high",
        updatedAt: 3000,
      });
      assert.equal(updatedC1.createdAt, 1000);
      assert.equal(updatedC1.updatedAt, 3000);

      assert.throws(() =>
        store.upsertMrComment({
          id: c1.id,
          canonicalUrl: "https://gitlab.example.com/other/repo/-/merge_requests/1",
          path: "src/b.ts",
          body: "hijack",
        }),
      );

      const list = store.listMrComments(url);
      assert.equal(list.length, 2);
      assert.equal(list[0]?.id, c2.id); // src/a.ts sorts before src/b.ts
      assert.equal(list[1]?.id, c1.id);

      const snapshot = store.getMrStateSnapshot(url);
      assert.equal(snapshot.comments.length, 2);

      const mdPath = syncMrReviewMarkdown(
        {
          canonicalUrl: url,
          platform: "gitlab",
          host: "gitlab.example.com",
          projectPath: "team/app",
          iid: 77,
          title: "Fix null handling",
          baseSha: "111aaa",
          headSha: "222bbb",
          generatedAt: 4000,
        },
        list,
        home,
      );
      assert.equal(fs.existsSync(mdPath), true);
      const md = fs.readFileSync(mdPath, "utf8");
      assert.match(md, /# Code Review Comments — Fix null handling/);
      assert.match(md, /\*\*Total Comments\*\*: 2/);
      assert.match(md, /## `src\/a\.ts`/);
      assert.match(md, /## `src\/b\.ts`/);
      assert.match(md, /New line 25/);
      assert.match(md, /Codex \(Synthesis\) \(gpt-5\.3-codex\)/);
      assert.match(md, /````ts/); // longer fence for snippet containing ```
      assert.match(md, /Handle null return from foo\(\) and throw typed error/);

      assert.equal(store.deleteMrComment(c2.id, url), true);
      assert.equal(store.deleteMrComment("missing-id", url), false);
      assert.equal(store.listMrComments(url).length, 1);

      const emptyMd = renderMrReviewMarkdown(
        {
          canonicalUrl: url,
          platform: "gitlab",
          host: "gitlab.example.com",
          projectPath: "team/app",
          iid: 77,
        },
        [],
      );
      assert.match(emptyMd, /No review comments recorded yet/);

      store.deleteMrData(url);
      assert.equal(store.getMrStateSnapshot(url).comments.length, 0);
    } finally {
      store.close();
    }
  });
});

describe("MR 0o600 secrets and cookies storage", () => {
  it("stores engine keys, cookies, and tokens with 0o600 permissions", () => {
    const { home } = isolated();
    const empty = loadMrSecrets(home);
    assert.deepEqual(empty, {
      engineApiKeys: {},
      hostCookies: {},
      hostTokens: {},
    });

    setEngineApiKey("deepseek-1", "  sk-secret-1234567890abcd  ", home);
    assert.equal(getEngineApiKey("deepseek-1", home), "sk-secret-1234567890abcd");

    if (process.platform !== "win32") {
      const mode = fs.statSync(mrSecretsPath(home)).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    assert.equal(maskSecret("sk-1234567890abcd"), "sk-1...abcd");
    assert.equal(maskSecret("short"), "****");
    assert.equal(maskSecret(""), "");

    setHostCookies(
      "GitLab.Example.com",
      [
        {
          name: "_gitlab_session",
          value: "sess-xyz",
          domain: "gitlab.example.com",
          path: "/",
          httpOnly: true,
          secure: true,
        },
      ],
      { platform: "gitlab", updatedAt: 1000, homeDir: home },
    );
    setHostToken("github.example.com", "ghp_token_value", home, 2000);

    const cookieRec = getHostCookies("gitlab.example.com", home);
    assert.equal(cookieRec?.platform, "gitlab");
    assert.equal(cookieRec?.cookies.length, 1);
    assert.equal(getHostToken("GITHUB.example.com", home), "ghp_token_value");

    const summaries = listHostAuthSummaries(home);
    assert.deepEqual(summaries, [
      {
        host: "github.example.com",
        hasCookies: false,
        cookieCount: 0,
        hasToken: true,
        updatedAt: 2000,
        source: "token",
      },
      {
        host: "gitlab.example.com",
        platform: "gitlab",
        hasCookies: true,
        cookieCount: 1,
        hasToken: false,
        updatedAt: 1000,
        source: "browser",
      },
    ]);

    assert.equal(deleteEngineApiKey("deepseek-1", home), true);
    assert.equal(getEngineApiKey("deepseek-1", home), undefined);
    assert.equal(clearHostAuth("gitlab.example.com", home), true);
    assert.equal(getHostCookies("gitlab.example.com", home), undefined);
  });
});

describe("MR SQLite store", () => {
  it("supports history, fingerprint read retention, file index, reviews, synthesis, and snapshot", async () => {
    const { home } = isolated();
    const store = await openMrStore(home);
    const url = "https://gitlab.example.com/org/repo/-/merge_requests/99";

    try {
      store.upsertHistory({
        canonicalUrl: url,
        platform: "gitlab",
        host: "gitlab.example.com",
        projectPath: "org/repo",
        iid: 99,
        title: "First title",
        baseSha: "base1",
        headSha: "head1",
        lastOpenedAt: 100,
      });
      store.upsertHistory({
        canonicalUrl: "https://github.com/org/other/pull/7",
        platform: "github",
        host: "github.com",
        projectPath: "org/other",
        iid: 7,
        title: "Newer MR",
        baseSha: "base2",
        headSha: "head2",
        lastOpenedAt: 200,
      });

      const historyList = store.listHistory();
      assert.equal(historyList.length, 2);
      assert.equal(historyList[0].iid, "7");
      assert.equal(store.getHistory(url)?.title, "First title");

      store.markFileRead(url, "src/a.ts", "fp-a-1", 10);
      store.markFileRead(url, "src/b.ts", "fp-b-1", 20);
      store.markFileRead(url, "src/removed.ts", "fp-r-1", 30);
      assert.equal(store.isFileRead(url, "src/a.ts", "fp-a-1"), true);
      assert.equal(store.isFileRead(url, "src/a.ts", "fp-a-2"), false);

      const retained = store.retainReadFilesByFingerprint(url, [
        { path: "src/a.ts", fingerprint: "fp-a-1" },
        { path: "src/b.ts", fingerprint: "fp-b-2" },
      ]);
      assert.deepEqual(retained.map((r) => r.path), ["src/a.ts"]);
      assert.equal(store.isFileRead(url, "src/a.ts", "fp-a-1"), true);
      assert.equal(store.isFileRead(url, "src/b.ts"), false);
      assert.equal(store.isFileRead(url, "src/removed.ts"), false);

      store.saveFileIndex({
        canonicalUrl: url,
        baseSha: "base1",
        headSha: "head1",
        files: [
          {
            path: "src/a.ts",
            oldPath: "src/a.ts",
            status: "M",
            plus: 5,
            minus: 2,
            patch: "@@ -1,2 +1,5 @@",
            fingerprint: "fp-a-1",
          },
        ],
        updatedAt: 50,
      });
      assert.equal(store.getFileIndex(url)?.files.length, 1);

      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/a.ts",
        fingerprint: "fp-a-1",
        isLfs: false,
        result: {
          engineId: "codex",
          engineName: "Codex",
          engineKind: "builtin-cli",
          model: "gpt-5.4",
          items: [
            {
              hunk: 0,
              risk: "low",
              reason: "Minor nit",
              suggestion: "Rename var",
            },
          ],
          durationMs: 1200,
          updatedAt: 60,
        },
      });
      store.saveEngineReview({
        canonicalUrl: url,
        path: "src/a.ts",
        fingerprint: "fp-a-1",
        isLfs: true,
        result: {
          engineId: "deepseek-1",
          engineName: "DeepSeek",
          engineKind: "api-key",
          model: "deepseek-reasoner",
          items: [],
          updatedAt: 65,
        },
      });

      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: false,
          engineId: "codex",
        })?.items[0].risk,
        "low",
      );
      assert.equal(
        store.getEngineReview({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: true,
          engineId: "codex",
        }),
        null,
      );

      store.saveSynthesis({
        canonicalUrl: url,
        path: "src/a.ts",
        fingerprint: "fp-a-1",
        isLfs: false,
        result: {
          synthesizerEngineId: "codex",
          synthesizerName: "Codex",
          model: "gpt-5.4",
          items: [
            {
              hunk: 0,
              risk: "low",
              reason: "Consensus nit",
              suggestion: "Rename var",
            },
          ],
          inputsHash: "hash-v1",
          updatedAt: 70,
        },
      });

      assert.equal(
        store.getSynthesis({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: false,
          inputsHash: "hash-v1",
        })?.items.length,
        1,
      );
      assert.equal(
        store.getSynthesis({
          canonicalUrl: url,
          path: "src/a.ts",
          fingerprint: "fp-a-1",
          isLfs: false,
          inputsHash: "hash-v2",
        }),
        null,
      );

      const snapshot = store.getMrStateSnapshot(url);
      assert.equal(snapshot.history?.iid, "99");
      assert.equal(snapshot.fileIndex?.files.length, 1);
      assert.equal(snapshot.readFiles.length, 1);
      assert.equal(snapshot.engineReviews.length, 2);
      assert.equal(snapshot.syntheses.length, 1);

      store.deleteMrData(url);
      const afterDelete = store.getMrStateSnapshot(url);
      assert.equal(afterDelete.history, null);
      assert.equal(afterDelete.fileIndex, null);
      assert.equal(afterDelete.readFiles.length, 0);
      assert.equal(afterDelete.engineReviews.length, 0);
      assert.equal(afterDelete.syntheses.length, 0);
    } finally {
      store.close();
    }
  });

  it("works under Node.js node:sqlite runtime when compiled", () => {
    const { home } = isolated();
    const repoRoot = path.resolve(import.meta.dir, "..");
    const compiledStore = path.join(repoRoot, "dist", "src", "lib", "mr", "store.js");
    if (!fs.existsSync(compiledStore)) {
      return;
    }
    const storeUrl = new URL("../dist/src/lib/mr/store.js", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { openMrStore } from ${JSON.stringify(storeUrl)};
      const store = await openMrStore(${JSON.stringify(home)});
      store.upsertHistory({
        canonicalUrl: "https://github.com/a/b/pull/1",
        platform: "github",
        host: "github.com",
        projectPath: "a/b",
        iid: 1,
        title: "Node sqlite test",
        baseSha: "111",
        headSha: "222",
      });
      assert.equal(store.getHistory("https://github.com/a/b/pull/1")?.title, "Node sqlite test");
      store.close();
    `;
    const res = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: repoRoot,
      encoding: "utf8",
    });
    if (res.error && (res.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    assert.equal(res.status, 0, res.stderr || res.stdout);
  });
});

describe("MR move file classification", () => {
  it("distinguishes pure_move, mechanical_move (package/import/path-only), and edited_move", () => {
    assert.equal(
      classifyMoveFile({
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 1,
        patch: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;",
      }),
      null,
    );

    const pureMove = {
      path: "new/dir/File.kt",
      oldPath: "old/dir/File.kt",
      status: "R",
      plus: 0,
      minus: 0,
      patch: "diff --git a/old/dir/File.kt b/new/dir/File.kt\nrename from old/dir/File.kt\nrename to new/dir/File.kt",
    };
    assert.equal(classifyMoveFile(pureMove), "pure_move");
    assert.equal(isTrivialMoveFile(pureMove), true);

    const importOnlyMove = {
      path: "feature/auth/src/main/java/com/example/newpkg/Helper.kt",
      oldPath: "app/src/main/java/com/example/oldpkg/Helper.kt",
      status: "R",
      plus: 3,
      minus: 2,
      patch: [
        "diff --git a/app/src/main/java/com/example/oldpkg/Helper.kt b/feature/auth/src/main/java/com/example/newpkg/Helper.kt",
        "@@ -1,5 +1,6 @@",
        "-package com.example.oldpkg",
        "+package com.example.newpkg",
        " ",
        "-import com.example.oldpkg.OldDep",
        "+import com.example.newpkg.NewDep",
        "+import com.example.common.Logger",
        " // keep existing comment",
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(importOnlyMove), "mechanical_move");
    assert.equal(isTrivialMoveFile(importOnlyMove), true);

    const manifestPathMove = {
      path: "feature/auth/src/main/AndroidManifest.xml",
      oldPath: "app/src/main/AndroidManifest.xml",
      status: "R",
      plus: 1,
      minus: 1,
      patch: [
        "@@ -1,3 +1,3 @@",
        ' <manifest xmlns:android="http://schemas.android.com/apk/res/android"',
        '-    package="com.example.app">',
        '+    package="com.example.feature.auth">',
      ].join("\n"),
    };
    // Wait: app -> feature.auth isn't exact segment match unless old_module -> new_module matches!
    // Check explicit old/new directory segment replacement:
    const bazelPathMove = {
      path: "modules/core/sub/BUILD.bazel",
      oldPath: "modules/legacy/sub/BUILD.bazel",
      status: "R",
      plus: 2,
      minus: 2,
      patch: [
        "@@ -1,4 +1,4 @@",
        " kt_library(",
        '-    name = "legacy_lib",',
        '-    srcs = ["//modules/legacy/sub:srcs"],',
        '+    name = "core_lib",',
        '+    srcs = ["//modules/core/sub:srcs"],',
        " )",
      ].join("\n"),
    };
    // Note: `"legacy_lib"` -> `"core_lib"` isn't a standalone `legacy` segment boundary because of `_lib`;
    // test standard BUILD.bazel path & AndroidManifest package segment rewrite:
    const bazelOnlyPathMove = {
      path: "modules/core/sub/BUILD.bazel",
      oldPath: "modules/legacy/sub/BUILD.bazel",
      status: "R",
      plus: 1,
      minus: 1,
      patch: [
        "@@ -1,3 +1,3 @@",
        " kt_library(",
        '-    srcs = ["//modules/legacy/sub:srcs"],',
        '+    srcs = ["//modules/core/sub:srcs"],',
        " )",
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(bazelOnlyPathMove), "mechanical_move");
    assert.equal(isTrivialMoveFile(bazelOnlyPathMove), true);
    void manifestPathMove;

    const manifestSegmentMove = {
      path: "modules/new_auth/src/main/AndroidManifest.xml",
      oldPath: "modules/old_auth/src/main/AndroidManifest.xml",
      status: "R",
      plus: 1,
      minus: 1,
      patch: [
        "@@ -1,3 +1,3 @@",
        ' <manifest xmlns:android="http://schemas.android.com/apk/res/android"',
        '-    package="com.example.old_auth">',
        '+    package="com.example.new_auth">',
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(manifestSegmentMove), "mechanical_move");
    assert.equal(isTrivialMoveFile(manifestSegmentMove), true);

    const editedMove = {
      path: "modules/core/Logic.kt",
      oldPath: "modules/legacy/Logic.kt",
      status: "R",
      plus: 2,
      minus: 2,
      patch: [
        "@@ -1,5 +1,5 @@",
        "-package com.example.legacy",
        "+package com.example.core",
        " fun compute(x: Int): Int {",
        "-    return x + 1",
        "+    return x * 2",
        " }",
      ].join("\n"),
    };
    assert.equal(classifyMoveFile(editedMove), "edited_move");
    assert.equal(isTrivialMoveFile(editedMove), false);
    assert.equal(classifyMoveFile(bazelPathMove), "edited_move");
  });
});
