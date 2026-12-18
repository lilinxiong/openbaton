import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import { normalizeConfig, type Config } from "../../src/lib/config.js";
import type { ReviewStreamEvent } from "../../src/lib/mr/reviewer.js";
import type { MrFileDiff } from "../../src/lib/mr/types.js";

const tempDirs: string[] = [];

export function registerMrReviewerTestCleanup(): void {
  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

export function makeTempDir(prefix = "baton-mr-reviewer-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test User",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test User",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

export const mrIncrementalUrl = "https://github.com/octocat/hello/pull/707";

export const mrIncrementalFiles: MrFileDiff[] = [
  {
    path: "src/core.ts",
    oldPath: "src/core.ts",
    status: "M",
    plus: 2,
    minus: 1,
    patch: "@@ -1,2 +1,3 @@\n export function calc(x: number) {\n-  return x;\n+  return x * 2;\n }",
  },
  {
    path: "src/helper.ts",
    oldPath: "src/helper.ts",
    status: "M",
    plus: 2,
    minus: 1,
    patch: "@@ -1,2 +1,3 @@\n export function helper(v: string) {\n-  return v;\n+  return v.trim();\n }",
  },
];

export function makeTwoEngineConfig(overrides?: {
  dsModel?: string;
  kimiEnabled?: boolean;
  synthesizerEnabled?: boolean;
  synthesizerEngineId?: string;
  l0Enabled?: boolean;
  l1Enabled?: boolean;
  l1CustomPrompt?: string;
  customPrompt?: string;
}): Config {
  return normalizeConfig({
    providers: {
      ds: {
        id: "ds",
        name: "DeepSeek",
        protocol: "openai-compatible",
        preset: "deepseek",
        base_url: "https://api.deepseek.com/v1",
        enabled: true,
        mr_enabled: true,
        models: [overrides?.dsModel ?? "deepseek-chat"],
        triage_models: ["deepseek-chat"],
        review_models: [overrides?.dsModel ?? "deepseek-chat"],
        disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
        allowed_hosts: ["github.com"],
      },
      kimi: {
        id: "kimi",
        name: "Kimi",
        protocol: "openai-compatible",
        preset: "kimi",
        base_url: "https://api.moonshot.cn/v1",
        enabled: overrides?.kimiEnabled ?? false,
        mr_enabled: true,
        models: ["moonshot-v1-auto"],
        triage_models: ["moonshot-v1-auto"],
        review_models: ["moonshot-v1-auto"],
        disclaimer_accepted_at: "2026-01-01T00:00:00.000Z",
        allowed_hosts: ["github.com"],
      },
    },
    mr: {
      enabled: true,
      mode: "cross_review",
      synthesizer_enabled: overrides?.synthesizerEnabled ?? false,
      synthesizer_engine_id: overrides?.synthesizerEngineId ?? "provider:ds",
      ...(overrides?.customPrompt !== undefined
        ? { custom_prompt: overrides.customPrompt }
        : {}),
      funnel: {
        l0_enabled: overrides?.l0Enabled ?? false,
        l1_enabled: overrides?.l1Enabled ?? false,
        l1_provider_id: "ds",
        filter_categories: ["doc_only", "rename_or_move", "generated_or_noise"],
        ...(overrides?.l1CustomPrompt !== undefined
          ? { custom_prompt: overrides.l1CustomPrompt }
          : {}),
      },
      engines: [],
    },
  });
}

export async function collectStream(iter: AsyncGenerator<ReviewStreamEvent, unknown, void>) {
  const events: ReviewStreamEvent[] = [];
  while (true) {
    const next = await iter.next();
    if (next.done) return { events, output: next.value };
    events.push(next.value);
  }
}
