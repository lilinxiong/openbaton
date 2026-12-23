import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { traceDir, type TraceEvent } from "../src/lib/trace/index.js";
import type { ReviewStreamEvent } from "../src/lib/mr/reviewer.js";

export type ReviewStrategy = "classic" | "risk";

interface Counters {
  agentCalls: number | null;
  agentFailures: number | null;
  toolCalls: number | null;
  requests: number | null;
  retries: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  totalTokens: number | null;
}

export interface BenchmarkMetrics extends Counters {
  stages: Record<string, Counters & { elapsedMs: number }>;
  agentErrors: string[];
}

interface Call {
  stage: string;
  group: string;
  start: number;
  end: number;
  attempts: TraceEvent["data"][];
  agent?: { tools: number; error?: string };
}

function agentUsage(rows: TraceEvent[], runtime: string) {
  const usage = rows.filter(row => row.type === "usage").map(row => row.data);
  if (runtime === "codex") return usage.at(-1) ?? {};
  if (runtime === "claude") {
    // Streaming events and assistant messages repeat the final session totals.
    const total = usage.find(row => row.total === true);
    if (!total) return {};
    const { input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write } = total;
    return {
      input_tokens: typeof input === "number" && typeof read === "number" && typeof write === "number"
        ? input + read + write : undefined,
      cached_input_tokens: read, output_tokens: total.output_tokens,
    };
  }
  // Google traces don't mark partial response usage. Never double count it.
  if (usage.length !== 1) return {};
  const [single] = usage;
  const output = single.candidatesTokenCount;
  return {
    input_tokens: single.promptTokenCount, cached_input_tokens: single.cachedContentTokenCount,
    output_tokens: typeof output === "number" && typeof single.totalTokenCount === "number"
      && typeof single.promptTokenCount === "number" ? single.totalTokenCount - single.promptTokenCount : undefined,
    reasoning_output_tokens: single.thoughtsTokenCount,
  };
}

// Every attempt counts, including failed calls. Only sum counters reported for
// every attempt. Cache and reasoning are subsets of input and output.
function counters(calls: Call[]): Counters {
  const attempts = calls.flatMap(call => call.attempts);
  function sum(field: string) {
    if (!attempts.length) return null;
    let total = 0;
    for (const attempt of attempts) {
      const value = attempt[field];
      if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return null;
      total += value;
    }
    return total;
  }
  const inputTokens = sum("input_tokens");
  const outputTokens = sum("output_tokens");
  const agents = calls.flatMap(call => call.agent ? [call.agent] : []);
  return {
    agentCalls: agents.length, agentFailures: agents.filter(agent => agent.error).length,
    toolCalls: agents.reduce((total, agent) => total + agent.tools, 0),
    // SDK sessions may contain multiple hidden provider requests and retries.
    requests: agents.length ? null : attempts.length,
    retries: agents.length ? null : attempts.length - new Set(calls.map(call => call.group)).size,
    inputTokens, outputTokens, cachedInputTokens: sum("cached_input_tokens"),
    reasoningTokens: sum("reasoning_output_tokens"),
    totalTokens: inputTokens === null || outputTokens === null ? null : inputTokens + outputTokens,
  };
}

export function emptyMetrics(): BenchmarkMetrics {
  return { ...counters([]), stages: {}, agentErrors: [] };
}

export async function reviewMetrics(env: NodeJS.ProcessEnv, strategy: ReviewStrategy,
  events: ReviewStreamEvent[]): Promise<BenchmarkMetrics> {
  const dir = traceDir(env);
  const calls: Call[] = [];
  const missing = new Set(events.filter(event => event.type === "token_speed").map(event => event.callId));
  const unknown = { ...emptyMetrics(), requests: null, retries: null, agentCalls: null, agentFailures: null, toolCalls: null };
  try {
    for (const file of await readdir(dir)) {
      if (!file.endsWith(".jsonl")) continue;
      const rows: TraceEvent[] = (await readFile(join(dir, file), "utf8")).trim().split("\n").map(line => JSON.parse(line));
      const first = rows[0];
      const last = rows.at(-1)!;
      if (first.type !== "run.start" || first.data.truncated) return unknown;
      const runtime = String(first.data.runtime);
      if (!["model", "codex", "google", "claude"].includes(runtime)) continue;
      if (last.type !== "run.end" || last.data.dropped || last.data.truncated) return unknown;
      const { stage, callId, reviewScope, engineId } = first.data;
      if (typeof callId !== "string" || typeof stage !== "string") return unknown;
      missing.delete(callId);
      const attempts: Call["attempts"] = [];
      let agent: Call["agent"];
      if (runtime !== "model") {
        attempts.push(agentUsage(rows, runtime));
        agent = {
          tools: rows.filter(row => row.type === "mcp.start" && row.data.name !== "collect_evidence").length,
          ...(last.data.status !== "success" && { error: String(last.data.error || last.data.status).slice(0, 500) }),
        };
      } else for (const row of rows) {
        if (row.type === "attempt.start") attempts.push({});
        if (row.type === "usage" && attempts.length) attempts[attempts.length - 1] = row.data;
      }
      if (!attempts.length) return unknown;
      // Risk initial splits and classic review retries reuse a batch number.
      // Verification can issue distinct calls for the same path without a batch.
      const batch = (reviewScope as { batch?: number } | undefined)?.batch;
      const group = JSON.stringify([stage, engineId, batch ?? callId]);
      const phase = strategy === "risk" && stage === "prefilter" ? "initial"
        : strategy === "risk" && stage === "review" ? "verify" : stage;
      calls.push({ stage: phase, group, start: first.time, end: last.time, attempts, agent });
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && !missing.size && !calls.length) return emptyMetrics();
    return unknown;
  }
  if (missing.size) return unknown;
  const stages: BenchmarkMetrics["stages"] = {};
  for (const stage of new Set(calls.map(call => call.stage))) {
    const group = calls.filter(call => call.stage === stage);
    const elapsedMs = Math.max(...group.map(call => call.end)) - Math.min(...group.map(call => call.start));
    stages[stage] = { ...counters(group), elapsedMs };
  }
  return { ...counters(calls), stages, agentErrors: calls.flatMap(call => call.agent?.error ? [call.agent.error] : []) };
}
