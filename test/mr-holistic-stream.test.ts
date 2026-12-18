import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "bun:test";
import { startUiServer } from "../src/commands/ui.js";
import { normalizeConfig, saveConfig } from "../src/lib/config.js";
import { invokeReviewEngine, type CliRunRequest } from "../src/lib/mr/engines.js";
import { computeFileFingerprint } from "../src/lib/mr/fingerprint.js";
import { reviewMr } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import type { MrFileDiff } from "../src/lib/mr/types.js";
import { parseNdjson, registerMrUpgradesCleanup } from "./helpers/batch-b-mr-upgrades.js";

const { isolatedEnv, openServers } = registerMrUpgradesCleanup();

describe("MR Upgrades (e): Holistic Whole-MR Streaming CR (streamReviewMr & POST /api/mr/review)", () => {
  it("streams engine_start, engine_finding (anchored), engine_file_done, synthesis_file_done, done; skips trivial moves; caches per-file; and streams codex/agy/gemini-api/SSE", async () => {
    const { cwd, env } = isolatedEnv();
    const baseSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const mrUrl = "https://github.com/octocat/hello/pull/77";

    const fakeGitHubFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/repos/octocat/hello/pulls/77")) {
        return new Response(
          JSON.stringify({
            number: 77,
            title: "feat: holistic review",
            html_url: mrUrl,
            base: { sha: baseSha, ref: "main" },
            head: { sha: headSha, ref: "feat/holistic" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/repos/octocat/hello/pulls/77/files")) {
        return new Response(
          JSON.stringify([
            {
              filename: "src/moved/Pure.ts",
              previous_filename: "src/old/Pure.ts",
              status: "renamed",
              additions: 0,
              deletions: 0,
              patch: "",
            },
            {
              filename: "src/core/service.ts",
              status: "modified",
              additions: 2,
              deletions: 0,
              patch: "@@ -1,2 +1,4 @@\n export function serve(input?: string) {\n+  const val = input!.trim();\n+  return val;\n }",
            },
            {
              filename: "src/priority/entry.ts",
              status: "modified",
              additions: 1,
              deletions: 0,
              patch: "@@ -1,2 +1,3 @@\n export function main() {\n+  return serve(undefined);\n }",
            },
          ]),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const fakeBinDir = path.join(cwd, "bin");
    fs.mkdirSync(fakeBinDir, { recursive: true });
    const fakeCodex = path.join(fakeBinDir, "codex");
    const fakeAgy = path.join(fakeBinDir, "agy");
    const fakeGemini = path.join(fakeBinDir, "gemini-api");
    fs.writeFileSync(fakeCodex, "#!/bin/sh\necho codex 1.0\n", { mode: 0o755 });
    fs.writeFileSync(fakeAgy, "#!/bin/sh\necho agy 1.0\n", { mode: 0o755 });
    fs.writeFileSync(fakeGemini, "#!/bin/sh\necho gemini-api 1.0\n", { mode: 0o755 });

    const testEnv = {
      ...env,
      BATON_CODEX_PATH: fakeCodex,
      BATON_AGY_PATH: fakeAgy,
      BATON_GEMINI_API_PATH: fakeGemini,
    };

    const seenCodexArgs: string[][] = [];
    const seenAgyArgs: string[][] = [];
    const seenGeminiArgs: string[][] = [];
    let stagedManifestSeen = false;

    const cliRunnerOverride = async (req: CliRunRequest) => {
      if (req.cwd && fs.existsSync(path.join(req.cwd, "mr-manifest.json"))) {
        const manifest = JSON.parse(fs.readFileSync(path.join(req.cwd, "mr-manifest.json"), "utf8")) as {
          files: Array<{ path: string; trivialMove: boolean }>;
        };
        if (manifest.files.length === 3 && manifest.files.some((f) => f.trivialMove)) {
          stagedManifestSeen = true;
        }
      }

      if (req.cli === "codex") {
        seenCodexArgs.push(req.args);
        const isSynth = req.stdin.includes("Holistic Final Review Synthesizer");
        const lines = isSynth
          ? [
              JSON.stringify({
                type: "finding",
                path: "src/priority/entry.ts",
                hunk: 1,
                side: "new",
                newLine: 2,
                codeSnippet: "return serve(undefined);",
                title: "Unsafe undefined arg",
                risk: "high",
                reason: "serve() dereferences input!",
                suggestion: "Pass valid string or guard in serve",
              }),
              JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "high", summary: "Calls unsafe serve" }),
              JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "high", summary: "Non-null assertion" }),
            ]
          : [
              JSON.stringify({
                type: "finding",
                path: "src/priority/entry.ts",
                hunk: 1,
                side: "new",
                newLine: 2,
                codeSnippet: "return serve(undefined);",
                risk: "high",
                reason: "Passes undefined to non-null input!",
                suggestion: "Handle undefined",
              }),
              JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "high", summary: "Unsafe call" }),
              JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "medium", summary: "Uses !" }),
            ];
        const jsonl = lines
          .map((l) => JSON.stringify({ type: "item.agent_message.delta", delta: `${l}\n` }))
          .join("\n");
        req.onStdoutChunk?.(jsonl);
        return { exitCode: 0, stdout: jsonl, stderr: "" };
      }

      if (req.cli === "agy") {
        seenAgyArgs.push(req.args);
        const lines = [
          JSON.stringify({
            type: "finding",
            path: "src/core/service.ts",
            hunk: 1,
            side: "new",
            newLine: 2,
            codeSnippet: "const val = input!.trim();",
            risk: "high",
            reason: "Non-null assertion crashes on undefined",
            suggestion: "Check if (!input) return ''",
          }),
          JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "high", summary: "Crash risk" }),
          JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "none", summary: "Caller" }),
        ];
        const streamJson = lines
          .map((l) => JSON.stringify({ type: "content_block_delta", delta: { text: `${l}\n` } }))
          .join("\n");
        req.onStdoutChunk?.(streamJson);
        return { exitCode: 0, stdout: streamJson, stderr: "" };
      }

      // gemini-api
      seenGeminiArgs.push(req.args);
      const gemOut = JSON.stringify({
        type: "delta",
        text: `${JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "low", summary: "ok" })}\n${JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "low", summary: "ok" })}\n`,
      });
      req.onStdoutChunk?.(gemOut);
      return { exitCode: 0, stdout: gemOut, stderr: "" };
    };

    // Mock SSE streaming response for api-key engine
    const fakeSseReviewFetch = async () => {
      const ssePayload = [
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "finding", path: "src/core/service.ts", hunk: 1, side: "new", newLine: 2, codeSnippet: "const val = input!.trim();", risk: "medium", reason: "SSE finding", suggestion: "Guard input" })}\n` } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "file_reviewed", path: "src/core/service.ts", risk: "medium", summary: "checked" })}\n` } }] })}`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "file_reviewed", path: "src/priority/entry.ts", risk: "none", summary: "ok" })}\n` } }] })}`,
        "data: [DONE]\n",
      ].join("\n\n");
      return new Response(ssePayload, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" },
      });
    };

    const ui = await startUiServer({
      cwd,
      env: testEnv,
      heartbeatIntervalMs: 0,
      autoShutdown: false,
      mrFetchImpl: fakeGitHubFetch,
      mrCliRunnerOverride: cliRunnerOverride,
      mrReviewFetchOverride: fakeSseReviewFetch,
    });
    openServers.push(ui);

    // Configure codex, agy, gemini-api, and deepseek SSE engine
    saveConfig(
      cwd,
      {
        schema_version: 4,
        cli: {
          codex: { enabled: true, review_models: ["gpt-5.3-codex"] },
          agy: { enabled: true, review_models: ["gemini-4-hydrogen"] },
        },
        mr: {
          enabled: true,
          mode: "cross_review",
          synthesizer_enabled: true,
          synthesizer_engine_id: "codex",
          max_concurrency: 2,
          engines: [
            { id: "codex", name: "Codex", kind: "builtin-cli", cli: "codex", enabled: true },
            { id: "agy", name: "Agy", kind: "builtin-cli", cli: "agy", enabled: true },
            { id: "gem-cli", name: "Gemini CLI", kind: "local-cli", cliPreset: "gemini-api", enabled: true },
            { id: "ds-sse", name: "DeepSeek SSE", kind: "api-key", preset: "deepseek", enabled: true },
          ],
        },
      },
      { env: testEnv },
    );
    const { setEngineApiKey } = await import("../src/lib/mr/secrets.js");
    setEngineApiKey("ds-sse", "sk-sse-test", { env: testEnv });

    // Load MR
    const loadRes = await fetch(`${ui.origin}/api/mr/load`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl }),
    });
    assert.equal(loadRes.status, 200);

    // Run whole-MR review (scope omitted -> defaults to 'mr' when path is omitted)
    const reviewRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({
        url: mrUrl,
        priorityPath: "src/priority/entry.ts",
      }),
    });
    assert.equal(reviewRes.status, 200);
    const events = parseNdjson(await reviewRes.text());
    const types = events.map((e) => e.type);

    assert.equal(stagedManifestSeen, true);
    assert.ok(types.includes("engine_start"));
    assert.ok(types.includes("engine_progress"));
    assert.ok(types.includes("engine_finding"));
    assert.ok(types.includes("engine_file_done"));
    assert.ok(types.includes("engine_done"));
    assert.ok(types.includes("synthesis_start"));
    assert.ok(types.includes("synthesis_file_done"));
    assert.ok(types.includes("synthesis_done"));
    assert.ok(types.includes("done"));

    // Verify priorityPath was clustered first
    const progressEv = events.find((e) => e.type === "engine_progress") as { paths: string[] };
    assert.equal(progressEv.paths[0], "src/priority/entry.ts");

    // Verify exact line/side/hunk on streamed finding
    const findingEv = events.find((e) => e.type === "engine_finding") as {
      path: string;
      finding: { hunk: number; side: string; newLine?: number };
    };
    assert.equal(findingEv.finding.hunk, 1);
    assert.equal(findingEv.finding.side, "new");
    assert.equal(findingEv.finding.newLine, 2);

    // Verify skippedFiles includes Pure.ts
    const doneEv = events.find((e) => e.type === "done") as { skippedFiles: string[] };
    assert.deepEqual(doneEv.skippedFiles, ["src/moved/Pure.ts"]);

    // Verify CLI streaming flags
    assert.ok(seenCodexArgs[0].includes("-C"));
    assert.equal(seenCodexArgs[0].includes("--output-schema"), false);
    assert.equal(seenAgyArgs[0][seenAgyArgs[0].indexOf("--output-format") + 1], "stream-json");
    assert.equal(seenAgyArgs[0].includes("--json-schema"), false);
    assert.ok(seenGeminiArgs[0].includes("--stream"));

    // Re-running without force must emit engine_cached & synthesis_cached
    const cachedRes = await fetch(`${ui.origin}/api/mr/review`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Baton-Token": ui.token },
      body: JSON.stringify({ url: mrUrl, scope: "mr" }),
    });
    assert.equal(cachedRes.status, 200);
    const cachedEvents = parseNdjson(await cachedRes.text());
    assert.ok(cachedEvents.some((e) => e.type === "engine_cached"));
    assert.ok(cachedEvents.some((e) => e.type === "synthesis_cached"));
    assert.equal(cachedEvents.some((e) => e.type === "engine_start"), false);
  });

  it("persists completed files on engine_file_done immediately even if aborted mid-run", async () => {
    const { home, env } = isolatedEnv();
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/78";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n a\n+b",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n c\n+d",
      },
    ];
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        engines: [
          { id: "ds", name: "DS", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true },
        ],
      },
    });

    const ac = new AbortController();
    const seenTypes: string[] = [];

    try {
      await assert.rejects(
        () =>
          reviewMr({
            canonicalUrl: mrUrl,
            baseSha: "base",
            headSha: "head",
            files,
            config,
            secrets: { engineApiKeys: { ds: "sk-1" }, hostCookies: {}, hostTokens: {} },
            store,
            signal: ac.signal,
            env,
            fetchOverride: async () => {
              // Emit file_reviewed for src/a.ts, then hang until aborted
              const stream = new ReadableStream<Uint8Array>({
                start(controller) {
                  const enc = new TextEncoder();
                  controller.enqueue(
                    enc.encode(
                      `data: ${JSON.stringify({ choices: [{ delta: { content: `${JSON.stringify({ type: "file_reviewed", path: "src/a.ts", risk: "low", summary: "partial ok" })}\n` } }] })}\n\n`,
                    ),
                  );
                },
              });
              return new Response(stream, {
                status: 200,
                headers: { "Content-Type": "text/event-stream" },
              });
            },
            onEvent: (ev) => {
              seenTypes.push(ev.type);
              if (ev.type === "engine_file_done") {
                ac.abort();
              }
            },
          }),
        (err: Error) => err.name === "AbortError",
      );

      assert.ok(seenTypes.includes("engine_file_done"));
      const fpA = computeFileFingerprint(mrUrl, files[0]);
      const persistedA = store.getEngineReview({
        canonicalUrl: mrUrl,
        path: "src/a.ts",
        fingerprint: fpA,
        engineId: "ds",
      });
      assert.ok(persistedA, "src/a.ts must be persisted immediately on engine_file_done");
    } finally {
      store.close();
    }
  });

  it("produces line-anchored findings in single-file scope='file' mode and keeps legacy items compat", async () => {
    const { reviewMrFile } = await import("../src/lib/mr/reviewer.js");
    const file: MrFileDiff = {
      path: "src/single.ts",
      oldPath: "src/single.ts",
      status: "M",
      plus: 1,
      minus: 0,
      patch: "@@ -1,2 +1,3 @@\n export function check(x?: string) {\n+  return x!.length;\n }",
    };
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        engines: [
          { id: "ds", name: "DS", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true },
        ],
      },
    });
    let sawAnnotatedDiff = false;
    const out = await reviewMrFile({
      canonicalUrl: "https://github.com/org/repo/pull/55",
      baseSha: "aaa",
      headSha: "bbb",
      file,
      fingerprint: "fp-single",
      config,
      secrets: { engineApiKeys: { ds: "sk-1" }, hostCookies: {}, hostTokens: {} },
      fetchOverride: async (_url, init) => {
        const bodyStr = String(init?.body ?? "");
        if (bodyStr.includes("[H1] +2 |   return x!.length;")) {
          sawAnnotatedDiff = true;
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: [
                      {
                        hunk: 1,
                        side: "new",
                        newLine: 4, // slightly off -> snaps within ±5 to line 2
                        codeSnippet: "return x!.length;",
                        title: "Unsafe non-null assertion",
                        risk: "high",
                        reason: "Throws when x is undefined",
                        suggestion: "Use x?.length ?? 0",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    });

    assert.equal(sawAnnotatedDiff, true);
    assert.equal(out.engines[0].items[0].hunk, 1);
    assert.equal(out.engines[0].items[0].side, "new");
    assert.equal(out.engines[0].items[0].newLine, 2);
    assert.equal(out.engines[0].items[0].title, "Unsafe non-null assertion");
  });

  it("resets defaultCliRunner idleTimeoutMs on stdout activity and times out when silent", async () => {
    const activeCode = [
      "const emit = (s) => process.stdout.write(s + '\\n');",
      "emit(JSON.stringify({ type: 'finding', path: 'a.ts', risk: 'low', reason: 'r', suggestion: 's' }));",
      "setTimeout(() => emit(JSON.stringify({ type: 'file_reviewed', path: 'a.ts', risk: 'low', summary: 'ok' })), 180);",
      "setTimeout(() => emit(JSON.stringify({ type: 'summary', summary: 'done' })), 360);",
      "setTimeout(() => process.exit(0), 540);",
    ].join(" ");

    const silentCode = "setTimeout(() => {}, 5000);";
    const cfg = normalizeConfig({});

    const res = await invokeReviewEngine({
      engine: {
        id: "active-custom",
        name: "Active Custom",
        kind: "local-cli",
        enabled: true,
        command: process.execPath,
        args: ["-e", activeCode],
      },
      config: cfg,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      outputMode: "ndjson",
      idleTimeoutMs: 400,
      totalTimeoutMs: 5000,
    });
    assert.ok(res.rawText.includes('"file_reviewed"'));

    await assert.rejects(
      () =>
        invokeReviewEngine({
          engine: {
            id: "silent-custom",
            name: "Silent Custom",
            kind: "local-cli",
            enabled: true,
            command: process.execPath,
            args: ["-e", silentCode],
          },
          config: cfg,
          systemPrompt: "sys",
          userPrompt: "usr",
          jsonSchema: { type: "object" },
          outputMode: "ndjson",
          idleTimeoutMs: 180,
          totalTimeoutMs: 3000,
        }),
      /timed out after/,
    );
  });

  it("migrates pre-existing mr_comments SQLite table lacking head_sha and file_fingerprint", async () => {
    const { home, env } = isolatedEnv();
    const { mrDbPath } = await import("../src/lib/paths.js");
    const dbFile = mrDbPath(home);
    fs.mkdirSync(path.dirname(dbFile), { recursive: true });
    const { Database } = await import("bun:sqlite");
    const rawDb = new Database(dbFile, { create: true });
    rawDb.exec(`
      CREATE TABLE mr_comments (
        id TEXT PRIMARY KEY,
        canonical_url TEXT NOT NULL,
        path TEXT NOT NULL,
        hunk_index INTEGER,
        side TEXT,
        old_line INTEGER,
        new_line INTEGER,
        code_snippet TEXT,
        body TEXT NOT NULL,
        source_engine TEXT,
        source_model TEXT,
        risk TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO mr_comments (id, canonical_url, path, body, created_at, updated_at)
      VALUES ('legacy-1', 'https://github.com/org/repo/pull/1', 'src/old.ts', 'legacy note', 100, 100);
    `);
    rawDb.close();

    const store = await openMrStore({ env });
    try {
      const list = store.listMrComments("https://github.com/org/repo/pull/1");
      assert.equal(list.length, 1);
      assert.equal(list[0].id, "legacy-1");
      const upserted = store.upsertMrComment({
        id: "legacy-1",
        canonicalUrl: "https://github.com/org/repo/pull/1",
        path: "src/old.ts",
        body: "updated note",
        headSha: "sha-new",
        fileFingerprint: "fp-new",
      });
      assert.equal(upserted.headSha, "sha-new");
      assert.equal(upserted.fileFingerprint, "fp-new");
    } finally {
      store.close();
    }
  });

  it("extracts real agy stream-json step_update.text_delta and result.response without duplicating output", async () => {
    const cfg = normalizeConfig({
      cli: {
        agy: { enabled: true, review_models: ["gemini-4-carbon-high"] },
      },
    });
    const chunks: string[] = [];
    const findingJson = JSON.stringify({
      type: "finding",
      path: "src/app.ts",
      side: "new",
      line: 12,
      hunk: 1,
      risk: "medium",
      title: "Null deref",
      reason: "Value may be null",
      suggestion: "Guard before access",
    });
    const fileDoneJson = JSON.stringify({
      type: "file_reviewed",
      path: "src/app.ts",
      risk: "medium",
    });
    const fullText = `${findingJson}\n${fileDoneJson}\n`;
    const res = await invokeReviewEngine({
      engine: { id: "agy", name: "Antigravity", kind: "builtin-cli", cli: "agy", enabled: true },
      config: cfg,
      systemPrompt: "sys",
      userPrompt: "usr",
      jsonSchema: { type: "object" },
      outputMode: "ndjson",
      onTextChunk: (c) => chunks.push(c),
      cliRunnerOverride: async (req) => {
        const lines = [
          JSON.stringify({ event: "init", init: { model: "gemini-4-carbon-high" } }),
          JSON.stringify({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: findingJson.slice(0, 30) },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: `${findingJson.slice(30)}\n` },
          }),
          JSON.stringify({
            event: "step_update",
            step_update: { step_type: "agent_response", text_delta: `${fileDoneJson}\n` },
          }),
          JSON.stringify({
            event: "result",
            result: { status: "SUCCESS", response: fullText },
          }),
        ];
        for (const l of lines) {
          req.onStdoutChunk?.(`${l}\n`);
        }
        return { exitCode: 0, stdout: `${lines.join("\n")}\n`, stderr: "" };
      },
    });
    assert.equal(chunks.join(""), fullText);
    assert.equal(res.rawText, fullText);
  });

  it("streams gemini-api --stream -o json wrapped {data: {type: step.delta, ...}} NDJSON envelopes in holistic review", async () => {
    const { home, env } = isolatedEnv();
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/79";
    const files: MrFileDiff[] = [
      {
        path: "src/a.ts",
        oldPath: "src/a.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const a = 1;\n+export const b = a!.toString();",
      },
      {
        path: "src/b.ts",
        oldPath: "src/b.ts",
        status: "M",
        plus: 1,
        minus: 0,
        patch: "@@ -1,1 +1,2 @@\n export const c = 1;\n+export const d = 2;",
      },
    ];
    const config = normalizeConfig({
      cli: {},
      mr: {
        enabled: true,
        synthesizer_enabled: false,
        engines: [
          { id: "gem-cli", name: "Gemini CLI", kind: "local-cli", cliPreset: "gemini-api", enabled: true },
        ],
      },
    });

    const emittedEvents: Array<{ type: string; path?: string; engineId?: string; finding?: { reason: string; newLine?: number } }> = [];
    const findingLine = JSON.stringify({
      type: "finding",
      path: "src/a.ts",
      hunk: 1,
      side: "new",
      newLine: 2,
      codeSnippet: "export const b = a!.toString();",
      risk: "high",
      reason: "Unsafe non-null assertion on a",
      suggestion: "Guard before calling toString",
    });
    const fileADone = JSON.stringify({ type: "file_reviewed", path: "src/a.ts", risk: "high", summary: "1 issue" });
    const fileBDone = JSON.stringify({ type: "file_reviewed", path: "src/b.ts", risk: "none", summary: "clean" });
    const fullModelText = `${findingLine}\n${fileADone}\n${fileBDone}\n`;

    try {
      const result = await reviewMr({
        canonicalUrl: mrUrl,
        baseSha: "base",
        headSha: "head",
        files,
        config,
        secrets: { engineApiKeys: {}, hostCookies: {}, hostTokens: {} },
        store,
        env,
        cliRunnerOverride: async (req) => {
          assert.ok(req.args.includes("--stream"));
          assert.equal(req.args[req.args.indexOf("-o") + 1], "json");
          const lines = [
            JSON.stringify({ data: { type: "interaction.start", interaction: { id: "v1_gem", status: "in_progress" } } }),
            JSON.stringify({ data: { type: "step.delta", delta: { type: "thought", thought: "ignore me" } } }),
            JSON.stringify({ data: { type: "step.delta", delta: { type: "text", text: `${findingLine.slice(0, 40)}` } } }),
            JSON.stringify({ data: { type: "step.delta", delta: { type: "text", text: `${findingLine.slice(40)}\n` } } }),
            JSON.stringify({ data: { type: "content.delta", delta: { type: "text", text: `${fileADone}\n${fileBDone}\n` } } }),
            JSON.stringify({
              data: {
                type: "interaction.complete",
                interaction: {
                  id: "v1_gem",
                  status: "completed",
                  steps: [{ type: "model_output", content: [{ type: "text", text: fullModelText }] }],
                },
              },
            }),
          ];
          const ndjson = `${lines.join("\n")}\n`;
          req.onStdoutChunk?.(ndjson);
          return { exitCode: 0, stdout: ndjson, stderr: "" };
        },
        onEvent: (ev) => {
          emittedEvents.push(ev as { type: string; path?: string; engineId?: string; finding?: { reason: string; newLine?: number } });
        },
      });

      const findings = emittedEvents.filter((e) => e.type === "engine_finding");
      assert.equal(findings.length, 1);
      assert.equal(findings[0].engineId, "gem-cli");
      assert.equal(findings[0].path, "src/a.ts");
      assert.equal(findings[0].finding?.newLine, 2);
      assert.equal(findings[0].finding?.reason, "Unsafe non-null assertion on a");

      const fileDones = emittedEvents.filter((e) => e.type === "engine_file_done") as Array<{
        type: string;
        path: string;
        result: { items: Array<{ risk: string; reason: string }> };
      }>;
      assert.equal(fileDones.length, 2);
      const fileADoneResult = fileDones.find((f) => f.path === "src/a.ts")?.result;
      const fileBDoneResult = fileDones.find((f) => f.path === "src/b.ts")?.result;
      assert.equal(fileADoneResult?.items.length, 1);
      assert.equal(fileADoneResult?.items[0].risk, "high");
      assert.equal(fileADoneResult?.items[0].reason, "Unsafe non-null assertion on a");
      assert.equal(fileBDoneResult?.items.length, 1);
      assert.equal(fileBDoneResult?.items[0].risk, "none");
      assert.equal(fileBDoneResult?.items[0].reason, "clean");
      assert.equal(result.engines["gem-cli"]?.length, 2);
    } finally {
      store.close();
    }
  });

  it("holistic synthesis tags F1..Fn, merges sourceFindingIds, normalizes rejected risk, and rescues uncovered findings", async () => {
    const { home, env } = isolatedEnv();
    const store = await openMrStore(home);
    const mrUrl = "https://github.com/octocat/hello/pull/80";
    const files: MrFileDiff[] = [{ path: "src/a.ts", oldPath: "src/a.ts", status: "M", plus: 3, minus: 0, patch: "@@ -1,1 +1,4 @@\n export const x = 1;\n+const a = 1;\n+const b = 2;\n+const c = 3;" }];
    const config = normalizeConfig({
      cli: {},
      mr: { enabled: true, synthesizer_enabled: true, synthesizer_engine_id: "ds", engines: [
        { id: "ds", name: "DeepSeek", kind: "api-key", preset: "deepseek", model: "deepseek-chat", enabled: true },
        { id: "kimi", name: "Kimi", kind: "api-key", preset: "kimi", model: "moonshot-v1-auto", enabled: true },
      ] },
    });
    let sawAllIds = false;
    const sse = (lines: Record<string, unknown>[]) => new Response(
      `data: ${JSON.stringify({ choices: [{ delta: { content: lines.map((l) => JSON.stringify(l)).join("\n") + "\n" } }] })}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { "Content-Type": "text/event-stream" } },
    );
    try {
      const out = await reviewMr({
        canonicalUrl: mrUrl, baseSha: "b1", headSha: "h1", files, config,
        secrets: { engineApiKeys: { ds: "sk-1", kimi: "sk-2" }, hostCookies: {}, hostTokens: {} }, store, env,
        fetchOverride: async (url, init) => {
          const body = String(init?.body ?? "");
          if (body.includes("Holistic Final Review Synthesizer")) {
            const userPrompt = (JSON.parse(body) as { messages: Array<{ content: string }> }).messages[1].content;
            sawAllIds = ["\"F1\"", "\"F2\"", "\"F3\"", "\"F4\""].every((id) => userPrompt.includes(id));
            return sse([
              { type: "finding", path: "src/a.ts", hunk: 1, side: "new", newLine: 2, verdict: "adopted", sourceFindingIds: ["F1", "F3"], risk: "high", reason: "merged issue", suggestion: "fix a" },
              { type: "finding", path: "src/a.ts", hunk: 1, side: "new", newLine: 3, verdict: "not_adopted", sourceFindingIds: ["F2"], risk: "low", reason: "false positive", suggestion: "无需修改" },
              { type: "file_reviewed", path: "src/a.ts", risk: "high", summary: "adjudicated" },
            ]);
          }
          if (String(url).includes("moonshot.cn")) {
            return sse([
              { type: "finding", path: "src/a.ts", hunk: 1, side: "new", newLine: 2, risk: "medium", reason: "kimi dup", suggestion: "fix a" },
              { type: "finding", path: "src/a.ts", hunk: 1, side: "new", newLine: 4, risk: "medium", reason: "uncovered issue", suggestion: "check c" },
              { type: "file_reviewed", path: "src/a.ts", risk: "medium", summary: "kimi" },
            ]);
          }
          return sse([
            { type: "finding", path: "src/a.ts", hunk: 1, side: "new", newLine: 2, risk: "high", reason: "ds issue", suggestion: "fix a" },
            { type: "finding", path: "src/a.ts", hunk: 1, side: "new", newLine: 3, risk: "low", reason: "ds noise", suggestion: "drop" },
            { type: "file_reviewed", path: "src/a.ts", risk: "high", summary: "ds" },
          ]);
        },
      });
      assert.equal(sawAllIds, true);
      const items = out.syntheses[0]?.items ?? [];
      assert.deepEqual(
        items.map((i) => [i.verdict, i.risk, i.originalRisk, i.sourceEngines]),
        [
          ["adopted", "high", "high", ["DeepSeek", "Kimi"]],
          ["rejected", "none", "low", ["DeepSeek"]],
          ["needs_verification", "unknown", "medium", ["Kimi"]],
        ],
      );
    } finally { store.close(); }
  });
});
