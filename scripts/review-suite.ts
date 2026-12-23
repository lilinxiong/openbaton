import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { adaptDiff, type BenchmarkCase, type runCase } from "./review-benchmark.js";

type Result = Awaited<ReturnType<typeof runCase>>;
type Options = { baseline?: string; prices?: string; adjudications?: string };

function digest(data: unknown) {
  return createHash("sha256").update(JSON.stringify(data)).digest("hex");
}

function revision() {
  const git = (...args: string[]) => execFileSync("git", args, {
    cwd: import.meta.dirname, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  try {
    return { commit: git("rev-parse", "HEAD"), dirty: !!git("status", "--porcelain") };
  } catch {
    return { commit: null, dirty: null };
  }
}

export async function beginRun(out: string, cases: BenchmarkCase[], strategy: "classic" | "risk", engineId: string, offline: boolean, replay = false) {
  const run = {
    id: randomUUID(), suite: "quick20", startedAt: new Date().toISOString(), ...revision(),
    strategy, engineId, offline, replay, datasetSha256: digest(cases), caseIds: cases.map(item => item.id),
  };
  await writeFile(join(out, "run.json"), JSON.stringify(run, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  return run;
}

async function readJson(path: string) {
  return JSON.parse(await readFile(path, "utf8"));
}

async function replaceFile(path: string, content: string) {
  const temporary = path + "." + randomUUID();
  await writeFile(temporary, content, { flag: "wx", mode: 0o600 });
  await rename(temporary, path);
}

// Keep scoring separate from inference. Report-only never needs a provider or credentials.
export async function generateReport(out: string, cases: BenchmarkCase[], options: Options) {
  const run: Awaited<ReturnType<typeof beginRun>> = await readJson(join(out, "run.json"));
  if (run.suite !== "quick20" || run.datasetSha256 !== digest(cases) || digest(run.caseIds) !== digest(cases.map(c => c.id))) {
    throw new Error("Run manifest does not match quick20");
  }
  const { loadGold, loadAdjudications, scoreCase } = await import("./review-score.js");
  const { buildReviewReport, renderReviewReportMarkdown } = await import("./review-report.js");
  const gold = new Map((await loadGold()).map(entry => [entry.id, entry]));
  const decisions = options.adjudications ? await loadAdjudications(options.adjudications) : [];
  if (decisions.some(d => !run.caseIds.includes(d.caseId))) throw new Error("Adjudication outside quick20");
  const results = await Promise.all(cases.map(async item => {
    const result: Result & { engineId?: string; diffSha256?: string; model?: string } = await readJson(join(out, item.id + ".json"));
    if (!!result.replay !== !!run.replay || result.id !== item.id || result.strategy !== run.strategy || result.offline !== run.offline
      || (result.engineId && result.engineId !== run.engineId)
      || (result.status === "completed" && result.diffSha256 !== digest(adaptDiff(item)))) {
      throw new Error("Mismatched run result for " + item.id);
    }
    const reference = gold.get(item.id);
    if (!reference) throw new Error("Missing gold for " + item.id);
    const { id, language, requiredScope, status, offline, engineId, model, diffSha256, elapsedMs, metrics } = result;
    const score = scoreCase(result, reference, decisions.filter(d => d.caseId === item.id));
    const stopReason = "progress" in result ? result.progress?.reason : undefined;
    const diffLabels = reference.golden_comments.filter(c => c.context_required === "diff" && c.original_metadata?.path_in_patch === true);
    const eligibleTP = diffLabels.filter(c => c.label === "tp").length;
    const eligibleFP = diffLabels.length - eligibleTP;
    return { replay: result.replay, agentRuntime: "agentRuntime" in result ? result.agentRuntime : undefined, stopReason, eligibleTP, eligibleFP, id, language, requiredScope, status, offline, engineId, model, diffSha256, elapsedMs, metrics, score };
  }));
  const scores = results.map(row => row.score);
  const baseline = options.baseline ? await readJson(options.baseline) : undefined;
  const compareModes = run.replay && baseline && !baseline.cases.some((c: { replay?: unknown }) => c.replay);
  const report = buildReviewReport({
    id: run.id, strategy: run.strategy, cases: results,
    datasetSha256: run.datasetSha256, scoringMethod: "diff-only-v1-" + digest(cases.map(item => gold.get(item.id))),
    prices: options.prices ? await readJson(options.prices) : undefined,
    baseline: compareModes ? undefined : baseline,
  });
  await replaceFile(join(out, "scores.json"), JSON.stringify(scores, null, 2) + "\n");
  await replaceFile(join(out, "report.json"), JSON.stringify({ ...report, run }, null, 2) + "\n");
  await replaceFile(join(out, "report.md"), renderReviewReportMarkdown(report));
  if (compareModes) {
    const { compareReplay, renderReplayComparison } = await import("./review-replay-comparison.js");
    const comparison = compareReplay(baseline, report);
    await replaceFile(join(out, "comparison.json"), JSON.stringify(comparison, null, 2) + "\n");
    await replaceFile(join(out, "comparison.md"), renderReplayComparison(comparison));
  }
  console.log("Report", join(out, "report.md"));
  return report;
}
