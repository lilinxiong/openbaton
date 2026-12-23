import type { ReviewPlan } from "../planner/index.js";
import { AsyncEventQueue, throwIfAborted } from "./helpers.js";
import type { HolisticCluster } from "./types.js";

/** An incomplete but otherwise valid answer always qualifies for one retry. */
export class OmittedReviewFilesError extends Error {}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

// The SDK adapters redact and wrap some errors as plain Error instances.
// Never replay a denied operation, and don't fan a provider-wide failure out
// into one request per batch. A local timeout still leaves other batches usable.
function failurePolicy(error: unknown): "stop" | "skip" | "retry" {
  if (error instanceof OmittedReviewFilesError) return "retry";
  const details = error as { httpStatus?: number; status?: number; code?: string };
  const status = details?.httpStatus ?? details?.status;
  const text = message(error);
  if ([401, 402, 403, 429].includes(status) ||
      /^(?:HTTP (?:401|402|403|429)\b|unexpected status (?:401|402|403|429)\b|insufficient_quota\b)/i.test(text) ||
      /^Provider "[^"]+" (?:is not enabled for MR review|disclaimer has not been accepted|host whitelist is empty)/.test(text) ||
      /^(?:Host|Local repository origin remote host) "[^"]+" is not in provider "[^"]+" allowed_hosts whitelist$/.test(text) ||
      /^(?:Unable to verify local repository origin remote host against provider|Invalid MR\/PR URL for provider|Missing MR canonicalUrl for global provider) /.test(text) ||
      /^Global provider "[^"]+" (?:is disabled|was not found in config)$/.test(text) ||
      /^Missing (?:API key|baseUrl|model) for MR review engine /.test(text) ||
      text === "Agent runtimes require a direct provider connection" ||
      /^(?:SQLITE_(?:FULL|IOERR|READONLY|CORRUPT)|ENOSPC|EACCES)$/.test(details?.code ?? "")) return "stop";
  if (error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)) return "skip";
  if (/prohibited|permission denied|tool.*(?:disabled|denied|not allowed)|turn limit|timed? ?out|timeout/i.test(text)) return "skip";
  return "retry";
}

/** Drain ready tasks before retrying failed ones. Every cluster gets at most
 * two attempts, including descendants first unlocked by a successful retry. */
export async function runReviewClusters<T>(
  clusters: readonly HolisticCluster[],
  plan: ReviewPlan | undefined,
  limit: number,
  parent: AbortSignal | undefined,
  run: (cluster: HolisticCluster, batch: number, signal: AbortSignal, retry: boolean) => Promise<T>,
): Promise<T[]> {
  const signal = parent ?? new AbortController().signal;
  const pending = new Map(clusters.map((cluster, index) => [index, cluster]));
  const activeIds = new Set(clusters.map(cluster => cluster.task?.id));
  const cached = new Set(plan?.tasks.filter(task => !activeIds.has(task.id)));
  const completed = new Set<string>();
  const settled = new AsyncEventQueue<number>();
  const results: T[] = [];
  const batches = new Map<number, number>();
  const failures = new Map<number, unknown>();
  const retryQueue = new Set<number>();
  let stopped = false;
  let running = 0;

  // A cache-only task between two dirty tasks must still respect its prerequisites.
  function advanceCache() {
    let changed: boolean;
    do {
      changed = false;
      for (const task of cached) {
        if (task.dependsOn.every(id => completed.has(id))) {
          completed.add(task.id);
          cached.delete(task);
          changed = true;
        }
      }
    } while (changed && cached.size);
  }

  async function launch(index: number, cluster: HolisticCluster) {
    running++;
    const retry = batches.has(index);
    const batch = batches.get(index) ?? batches.size + 1;
    batches.set(index, batch);
    try {
      results[index] = await run(cluster, batch, signal, retry);
      failures.delete(index);
    } catch (error) {
      failures.set(index, error);
      const policy = plan ? failurePolicy(error) : "stop";
      if (policy === "stop") stopped = true;
      else if (policy === "retry" && !retry) retryQueue.add(index);
    } finally {
      settled.push(index);
    }
  }

  while (true) {
    advanceCache();
    for (const [index, cluster] of pending) {
      if (stopped || signal.aborted || running >= limit) break;
      if (cluster.task && !cluster.task.dependsOn.every(id => completed.has(id))) continue;
      pending.delete(index);
      void launch(index, cluster);
    }
    if (!running) {
      if (stopped || signal.aborted || !retryQueue.size) break;
      for (const index of retryQueue) pending.set(index, clusters[index]);
      retryQueue.clear();
      continue;
    }
    // Only the caller interrupts active SDK processes. A sibling failure
    // never cancels work that can still be checkpointed.
    const { value: index } = await settled.next();
    running--;
    const task = clusters[index].task;
    if (task && !failures.has(index)) completed.add(task.id);
  }
  throwIfAborted(parent);
  if (failures.size) {
    if (!plan) throw failures.values().next().value;
    const label = (index: number) => {
      const task = clusters[index].task!;
      return task.title && task.title !== task.id ? `${task.title} [${task.id}]` : task.id;
    };
    const failed = [...failures].map(([index, error]) => `${label(index)} (${message(error)})`);
    const blocked = [...pending.keys()].filter(index => !failures.has(index)).map(label);
    throw new Error(`Failed review tasks: ${failed.join("; ")}` + (blocked.length ? `. Blocked tasks: ${blocked.join(", ")}` : ""));
  }
  if (pending.size) throw new Error("Invalid review task dependencies");
  return results;
}
