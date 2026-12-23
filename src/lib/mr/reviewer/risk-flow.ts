import { randomUUID } from "node:crypto";
import { z } from "zod";
import { parsePatchLines } from "../context.js";
import { providerConcurrencyLimit } from "../../providers/concurrency.js";
import type { EngineReviewResult, ReviewHunkItem } from "../types.js";
import { OmittedReviewFilesError, runReviewClusters } from "./cluster-scheduler.js";
import { computeMrCustomPromptHash, engineCacheFields, throwIfAborted } from "./helpers.js";
import { markReviewExpired } from "./risk-budget.js";
import type { RiskAssessment, RiskEvidence, RiskOptions } from "./risk-contract.js";
import { createRiskEvidence } from "./risk-evidence.js";
import { selectRiskProbes } from "./risk-probes.js";
import { runRiskInitial } from "./risk-initial.js";
import { verifyRiskGroup } from "./risk-verify.js";
import { HOLISTIC_CLUSTER_DIFF_BUDGET, type HolisticCluster } from "./types.js";

// The progress row may already refer to the new run. Bind each incomplete
// assessment to its own revision, even for identical patches across heads.
const checkpointSchema = z.object({
  headSha: z.string(),
  baseSha: z.string(),
  priority: z.enum(["high", "medium", "low"]),
  summary: z.string(),
  facts: z.array(z.string()),
  symbols: z.array(z.string()),
});

function restorePending(
  options: RiskOptions, file: RiskAssessment["file"], model: string, promptHash: string,
): RiskAssessment | undefined {
  const { store, engine, mrMeta: { headSha, baseSha, canonicalUrl } } = options;
  if (!store || !headSha.trim() || !baseSha.trim() || !model.trim()) return;
  const path = file.file.path;
  const cached = store.getEngineReview({
    canonicalUrl, path, fingerprint: file.fingerprint, isLfs: file.isLfs,
    engineId: engine.id, expectedModel: model, promptHash, allowUnsetPromptHash: false,
  });
  if (!cached || cached.error || cached.engineId !== engine.id || cached.engineKind !== engine.kind ||
      cached.model !== model || !Array.isArray(cached.items)) return;
  const context = cached.context;
  if (context?.mode !== "risk-verify" || context.complete !== false) return;
  const checkpoint = checkpointSchema.safeParse(context.riskCheckpoint).data;
  if (!checkpoint || checkpoint.headSha !== headSha || checkpoint.baseSha !== baseSha) return;
  const findings: ReviewHunkItem[] = [];
  const questions: string[] = [];
  const lines = cached.items.some(item => item?.risk !== "unknown") ? parsePatchLines(file.file.patch) : [];
  for (const item of cached.items) {
    if (item?.path !== path || typeof item.reason !== "string" || !item.reason.trim()) return;
    if (item.risk === "unknown") {
      if (item.side !== "file" || item.hunk !== 0 || item.title !== "待核验") return;
      questions.push(item.reason);
      continue;
    }
    if (!["high", "medium", "low"].includes(item.risk) ||
        typeof item.suggestion !== "string" || !item.suggestion.trim() ||
        !lines.some(line => line.hunkIndex === item.hunk && line.content === item.codeSnippet &&
          ((item.side === "new" && line.kind === "add" && line.newLine === item.newLine) ||
           (item.side === "old" && line.kind === "del" && line.oldLine === item.oldLine)))) return;
    findings.push(item);
  }
  if (!questions.length) return;
  const { priority, summary, symbols, facts } = checkpoint;
  return { file, model, priority, summary, symbols, facts, findings, questions };
}

// Never queue a low-risk probe ahead of an outstanding high-risk question.
// Within a priority band, pack related paths first without duplicating a file.
function verificationGroups(queue: Map<string, RiskAssessment>, evidence: RiskEvidence): HolisticCluster[] {
  const groups: HolisticCluster[] = [];
  for (const priority of ["high", "medium", "low"]) {
    const remaining = new Map([...queue].filter(([, item]) => item.priority === priority));
    while (remaining.size) {
      const cluster: HolisticCluster = { files: [], totalBytes: 0 };
      const related = new Set<string>();
      let questions = 0;
      while (remaining.size && cluster.files.length < 5) {
        function firstFit(paths: Iterable<string>) {
          for (const path of paths) {
            const item = remaining.get(path);
            if (item && (!cluster.files.length || (questions + item.questions.length <= 18 &&
                cluster.totalBytes + item.file.patchBytes <= HOLISTIC_CLUSTER_DIFF_BUDGET))) return path;
          }
        }
        const next = firstFit(related) ?? firstFit(remaining.keys());
        if (next === undefined) break;
        const item = remaining.get(next)!;
        const { file } = item;
        questions += item.questions.length;
        remaining.delete(next);
        cluster.files.push(file);
        cluster.totalBytes += file.patchBytes;
        for (const path of evidence.related(next)) related.add(path);
      }
      groups.push(cluster);
    }
  }
  return groups;
}

export async function runRiskReview(options: RiskOptions): Promise<EngineReviewResult[]> {
  const { engine, config, env, dirtyFiles, riskBudget, emit, mrMeta } = options;
  const engineInfo = { engineId: engine.id, engineName: engine.name };
  const model = engine.candidateModels[0] ?? engine.model ?? "";
  const promptHash = engineCacheFields(config, engine, computeMrCustomPromptHash(config.mr?.custom_prompt)).promptHash;
  throwIfAborted(options.signal);
  const evidence = createRiskEvidence(dirtyFiles);
  const probes = selectRiskProbes(mrMeta.files);
  const results = new Map<string, EngineReviewResult>();
  const queue = new Map<string, RiskAssessment>();
  const started = Date.now();
  const cutoff = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, cutoff.signal]) : cutoff.signal;
  const stop = () => cutoff.abort(new DOMException("Risk verification budget exhausted", "TimeoutError"));
  function stopped() {
    if (Date.now() >= Math.min(riskBudget.reviewUntil, riskBudget.deadlineAt)) stop();
    return signal.aborted;
  }
  const ms = Math.min(riskBudget.reviewUntil, riskBudget.deadlineAt) - started;
  const timer = ms > 0 ? setTimeout(stop, ms) : undefined;
  if (!timer) stop();
  let sampledCandidates = 0;
  let pending = 0;
  let verified = 0;
  let initialCount = 0;

  function report(phase: "initial" | "verify") {
    emit({
      type: "risk_progress", ...riskBudget, engineId: engine.id, phase,
      completed: phase === "initial" ? initialCount : verified,
      total: phase === "initial" ? dirtyFiles.length : queue.size,
      pending: queue.size - verified + pending,
    });
  }

  function save(item: RiskAssessment) {
    throwIfAborted(options.signal);
    const { file: { path }, fingerprint, isLfs } = item.file;
    if (results.has(path)) return;
    const items: ReviewHunkItem[] = item.findings.map(finding => ({ ...finding, path, id: finding.id ?? randomUUID() }));
    for (const question of item.questions) {
      items.push({ id: randomUUID(), path, hunk: 0, side: "file", risk: "unknown", title: "待核验",
        reason: question, suggestion: "请结合相关代码核验此疑点" });
    }
    const { priority, summary, facts, symbols } = item;
    const result: EngineReviewResult = {
      ...engineInfo, engineKind: engine.kind, model: item.model || model,
      items: items.length ? items : [{ id: randomUUID(), path, hunk: 0, side: "file", risk: "none",
        reason: item.summary, suggestion: "无需修改" }],
      context: {
        mode: item.excluded ? "risk-excluded" : queue.has(path) ? "risk-verify" : "risk-initial",
        complete: !item.questions.length,
        ...(item.questions.length ? {
          riskCheckpoint: { headSha: mrMeta.headSha, baseSha: mrMeta.baseSha, priority, summary, facts, symbols },
        } : {}),
      },
      durationMs: Date.now() - started, updatedAt: Date.now(),
    };
    options.store?.saveEngineReview({ canonicalUrl: mrMeta.canonicalUrl, path, fingerprint, isLfs, promptHash, result });
    results.set(path, result);
    for (const finding of items) {
      emit({ type: "engine_finding", ...engineInfo, model: result.model, path, finding });
    }
    emit({ type: "engine_file_done", ...engineInfo, path, result });
  }

  function receive(item: RiskAssessment) {
    const path = item.file.file.path;
    if (stopped() || results.has(path) || queue.has(path)) return;
    initialCount++;
    if (!item.excluded && !item.questions.length && !item.findings.length) {
      const probe = probes.get(path);
      if (probe) {
        item = { ...item, priority: "medium", questions: [probe] };
      } else if (item.priority === "low" && ++sampledCandidates <= 200 && sampledCandidates % 100 === 1) {
        item = { ...item, questions: ["抽检：本次改动是否会破坏现有调用约定或引入可复现的边界错误？"] };
      }
    }
    evidence.record(item);
    if (item.questions.length) queue.set(path, item);
    else save(item);
    report("initial");
  }

  async function verify() {
    const groups = verificationGroups(queue, evidence);
    const providerId = engine.providerId || engine.id.replace(/^provider:/, "");
    const limit = providerConcurrencyLimit({
      providerId, limit: config.providers?.[providerId]?.max_concurrency, env,
    });
    await runReviewClusters(groups, undefined, limit, signal, async (group, batch) => {
      if (stopped()) return;
      const paths = group.files.map(item => item.file.path);
      const taskId = "verify-" + batch;
      emit({ type: "engine_progress", ...engineInfo, taskId, paths, clusterIndex: batch,
        totalClusters: groups.length, totalFiles: dirtyFiles.length, message: `定向核验 ${batch}/${groups.length}` });
      try {
        const items = paths.map(path => queue.get(path)!);
        const assessed = await verifyRiskGroup({ ...options, signal }, items, evidence);
        if (stopped()) return;
        for (const item of items) {
          const updated = assessed.find(entry => entry.file.file.path === item.file.file.path) ?? item;
          evidence.record(updated);
          save(updated);
          if (updated.questions.length) pending++;
          verified++;
          report("verify");
        }
      } finally {
        emit({ type: "engine_task_done", engineId: engine.id, taskId });
      }
    });
  }

  try {
    throwIfAborted(options.signal);
    emit({ type: "engine_start", ...engineInfo, model, totalFiles: dirtyFiles.length });
    report("initial");
    try {
      const initialFiles = options.resume === true ? dirtyFiles.filter(file => {
        if (stopped()) return true;
        const restored = restorePending(options, file, model, promptHash);
        if (!restored) return true;
        receive(restored);
        return false;
      }) : dirtyFiles;
      if (initialFiles.length && !stopped()) {
        await runRiskInitial({ ...options, dirtyFiles: initialFiles, signal }, evidence, receive);
      }
    } catch (error) {
      // Verify valid siblings before reporting the exact missing paths below.
      if (!(error instanceof OmittedReviewFilesError)) throw error;
    }
    report("verify");
    if (queue.size && !stopped()) await verify();
  } catch (error) {
    throwIfAborted(options.signal);
    if (!cutoff.signal.aborted) throw error;
  } finally {
    clearTimeout(timer);
    // The review cutoff reserves time for synthesis. Never promote an unchecked
    // question to a clean result, or invent results for absent first-pass rows.
    if (!options.signal?.aborted) {
      for (const item of queue.values()) if (!results.has(item.file.file.path)) save(item);
    }
  }

  throwIfAborted(options.signal);
  const missing = dirtyFiles.filter(item => !results.has(item.file.path));
  if (missing.length) {
    if (cutoff.signal.aborted) markReviewExpired(riskBudget);
    throw new OmittedReviewFilesError(`初审未返回 ${missing.length} 个文件：${missing.slice(0, 5).map(item => item.file.path).join(", ")}`);
  }
  return dirtyFiles.map(item => results.get(item.file.path)!);
}
