import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadCases } from "../scripts/review-benchmark.js";
import { selectQuick20 } from "../scripts/review-quick20.js";
import { openReplay } from "../scripts/review-replay.js";

test("rebuild isolated head/base from vendored Java source and a synthetic Kotlin addition", async () => {
  const selected = selectQuick20(await loadCases()).slice(0, 2);
  const source = join(import.meta.dirname, "../benchmarks/code-review-benchmark/repos", selected[1].id);
  expect(existsSync(join(source, ".git"))).toBe(false);
  const replay = await openReplay(selected);
  const snapshots = [...replay.snapshots.values()];
  try {
    expect(snapshots.map(row => row.kind)).toEqual(["synthetic", "repository"]);
    for (const snapshot of snapshots) {
      const git = (...args: string[]) => execFileSync("git", args, { cwd: snapshot.repoDir, encoding: "utf8" }).trim();
      expect(git("remote")).toBe("");
      expect(git("rev-parse", "HEAD")).toBe(snapshot.headSha);
      expect(git("rev-parse", "HEAD^")).toBe(snapshot.baseSha);
      expect(git("diff", "--name-only", snapshot.baseSha, snapshot.headSha)).not.toBe("");
      expect(git("ls-tree", "-r", "--name-only", "HEAD")).not.toContain("golden.jsonl");
    }
    expect(existsSync(join(snapshots[1].repoDir, "src"))).toBe(true);
  } finally {
    await replay.close();
  }
  for (const snapshot of snapshots) expect(existsSync(snapshot.repoDir)).toBe(false);
  expect(existsSync(join(source, ".git"))).toBe(false);
}, 30000);
