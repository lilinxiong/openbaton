import { searchRoots } from "../../agent/mcp-search.js";
import { snapshotText, type GitSnapshot } from "../../agent/snapshot.js";
import { formatAnnotatedPatchForPrompt } from "../context.js";
import type { ReviewPlan, ReviewTask } from "../planner/index.js";
import type { EngineReviewResult, MrFileDiff } from "../types.js";
import type { HolisticCluster, ReviewableMrFile } from "./types.js";

export function buildPlannedClusters(plan: ReviewPlan, files: readonly ReviewableMrFile[], priorityPath?: string): HolisticCluster[] {
  const byPath = new Map(files.map(file => [file.file.path, file]));
  const remaining = [...plan.tasks];
  const complete = new Set<string>();
  const clusters: HolisticCluster[] = [];
  while (remaining.length > 0) {
    const ready = remaining.filter(task => task.dependsOn.every(id => complete.has(id)));
    const cached = ready.find(task => task.primaryPaths.every(path => !byPath.has(path)));
    if (cached) {
      complete.add(cached.id);
      remaining.splice(remaining.indexOf(cached), 1);
      continue;
    }
    ready.sort((a, b) => Number(b.primaryPaths.includes(priorityPath ?? "")) - Number(a.primaryPaths.includes(priorityPath ?? "")) || b.priority - a.priority);
    const task = ready[0];
    if (!task) throw new Error("Invalid review task dependencies");
    remaining.splice(remaining.indexOf(task), 1);
    const primary = task.primaryPaths.flatMap(path => byPath.has(path) ? [byPath.get(path)!] : []);
    if (primary.length > 0) {
      clusters.push({ files: primary, totalBytes: primary.reduce((sum, file) => sum + file.patchBytes, 0), task });
    }
    for (const file of primary) byPath.delete(file.file.path);
    complete.add(task.id);
  }
  if (byPath.size > 0) throw new Error("Review plan omitted files requiring review");
  return clusters;
}

// Keep at least 2k characters per selected path. Extra explicit paths remain
// addressable by name without front-loading their contents into every call.
const evidenceBudget = 24_000;
const maxEvidencePaths = 12;

export function taskEvidence(task: ReviewTask, plan: ReviewPlan, primaryPaths: readonly string[], files: readonly MrFileDiff[], results?: ReadonlyMap<string, ReadonlyMap<string, EngineReviewResult>>) {
  const primary = new Set(primaryPaths);
  const prerequisites = plan.tasks.filter(other => task.dependsOn.includes(other.id));
  const paths = new Set([...task.contextPaths, ...task.primaryPaths].filter(path => !primary.has(path)));
  // A dependency orders tasks. Only sample implicit supporting paths when
  // the planner has not already identified specific files in that task.
  for (const other of prerequisites) {
    if (other.primaryPaths.some(path => paths.has(path))) continue;
    for (const path of other.primaryPaths) {
      if (paths.size >= 4) break;
      if (!primary.has(path)) paths.add(path);
    }
  }
  const contextPaths = [...paths];
  const selected = contextPaths.slice(0, maxEvidencePaths);
  const byPath = new Map(files.map(file => [file.path, file]));
  const related = selected.flatMap(path => byPath.get(path) ?? []);
  const perFile = Math.floor(evidenceBudget / Math.max(1, selected.length));
  return {
    id: task.id,
    title: task.title,
    priority: task.priority,
    reason: task.reason,
    dependsOn: task.dependsOn,
    contextPaths,
    suggestedSearchPaths: searchRoots([...primaryPaths, ...contextPaths]),
    evidence: related.map(file => {
      const reviews = [...(results?.get(file.path)?.values() ?? [])].filter(result => !result.error);
      const priorReviews = JSON.stringify(reviews).slice(0, Math.floor(perFile / 2));
      return {
        path: file.path,
        annotatedDiff: formatAnnotatedPatchForPrompt(file).slice(0, perFile - priorReviews.length),
        priorReviews,
      };
    }),
  };
}

export async function withSnapshotEvidence(snapshot: GitSnapshot, task: ReturnType<typeof taskEvidence>) {
  const included = new Set(task.evidence.map(item => item.path));
  const selected = task.contextPaths.slice(0, maxEvidencePaths);
  const limit = Math.floor(evidenceBudget / Math.max(1, selected.length));
  const unchanged: { path: string; source: string }[] = [];
  for (const path of selected) {
    if (included.has(path)) continue;
    const source = await snapshotText(snapshot, path, limit);
    if (source !== undefined) unchanged.push({ path, source });
  }
  return { ...task, unchanged };
}
