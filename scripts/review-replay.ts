import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BenchmarkCase } from "./review-benchmark.js";

type Source = { kind: "synthetic" } | {
  kind: "repository"; repoUrl: string; headSha: string; baseSha: string; headTree: string; baseTree: string;
};
const manifest = new URL("../benchmarks/code-review-benchmark/replay.json", import.meta.url);

function git(cwd: string, args: string[], input?: string) {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
    cwd, input, encoding: "utf8", env: {
      PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_REPLACE_OBJECTS: "1", GIT_AUTHOR_NAME: "Benchmark", GIT_AUTHOR_EMAIL: "benchmark@example.invalid",
      GIT_COMMITTER_NAME: "Benchmark", GIT_COMMITTER_EMAIL: "benchmark@example.invalid",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    },
  }).trim();
}

// Synthetic additions have no upstream repository. Do not invent surrounding code.
function seedSynthetic(dir: string, item: BenchmarkCase) {
  git(dir, ["init", "--quiet", "--template=", "--initial-branch=replay-head"]);
  git(dir, ["commit", "--quiet", "--allow-empty", "-m", "Empty base"]);
  git(dir, ["branch", "replay-base"]);
  git(dir, ["apply", "--index", "--whitespace=nowarn", "-"], item.diff.unified_diff);
  git(dir, ["commit", "--quiet", "-m", "Synthetic patch"]);
}

export async function openReplay(cases: BenchmarkCase[]) {
  const sources: Record<string, Source> = JSON.parse(await readFile(manifest, "utf8"));
  const temporary: string[] = [];
  const close = () => Promise.all(temporary.map(dir => rm(dir, { recursive: true, force: true })));
  try {
    const entries = cases.map(item => {
      const source = sources[item.id];
      if (!source || !["synthetic", "repository"].includes(source.kind)) throw new Error("Missing replay source for " + item.id);
      return { item, source };
    });
    const root = await mkdtemp(join(tmpdir(), "baton-quick20-"));
    temporary.push(root);
    const real = entries.filter(entry => entry.source.kind === "repository");
    if (real.length) {
      execFileSync("python3", [resolve(import.meta.dirname, "prepare-review-replay.py"), "--repos", root,
        ...real.flatMap(({ item }) => ["--case", item.id])], { stdio: ["ignore", "inherit", "inherit"] });
    }
    const snapshots = new Map<string, { repoDir: string; kind: Source["kind"]; baseSha: string; headSha: string }>();
    for (const { item, source } of entries) {
      let repoDir = resolve(root, item.id);
      if (source.kind === "synthetic") {
        repoDir = await mkdtemp(join(tmpdir(), "baton-synthetic-"));
        temporary.push(repoDir);
        seedSynthetic(repoDir, item);
      }
      const [baseSha, headSha, baseTree, headTree] = git(repoDir, ["rev-parse", "--revs-only",
        "refs/heads/replay-base^{commit}", "refs/heads/replay-head^{commit}",
        "refs/heads/replay-base^{tree}", "refs/heads/replay-head^{tree}"]).split("\n");
      if (!headTree || (source.kind === "repository" && (baseTree !== source.baseTree || headTree !== source.headTree))) {
        throw new Error("Unverified replay trees for " + item.id);
      }
      snapshots.set(item.id, { repoDir, kind: source.kind, baseSha, headSha });
    }
    return { snapshots, close };
  } catch (error) {
    await close();
    throw error;
  }
}
