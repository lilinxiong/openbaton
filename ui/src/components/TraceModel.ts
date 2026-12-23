import type { TraceEventSummary as Event } from "../api/traces.js";
import type { TranslateFn } from "../types";

export function failed(event: Event) {
  return !!event.data.failed || /\.(error|invalid|failed)$/.test(event.type)
    || /^(error|failed|timeout|cancelled)$/.test(String(event.data.status));
}

export function lane(event: Event) {
  if (failed(event)) return "Errors";
  if (event.type.startsWith("tool.") || event.type.startsWith("mcp.")) return "Tools";
  if (/^(sdk|text|turn)\./.test(event.type) || event.type === "usage") return "Model";
  return "Workflow";
}

export function elapsed(ms: number) {
  if (ms < 1000) return Math.max(0, ms) + " ms";
  if (ms < 60000) return (ms / 1000).toFixed(1) + " s";
  return Math.floor(ms / 60000) + "m " + Math.floor(ms % 60000 / 1000) + "s";
}

const phases: Record<string, string> = {
  waiting: "traceWaiting", reasoning: "traceReasoning", generating: "traceGenerating", validating: "traceValidating",
};
const steps: Record<string, string> = {
  "plan.start": "traceStart", "plan.invoke": "traceInvoke", "plan.sdk": "traceSdk",
  "plan.response": "traceResponse", "plan.repair": "traceRepair", "plan.invalid": "traceInvalid",
  "plan.validated": "traceValidated", "plan.saved": "traceSaved", "plan.ready": "traceReady",
  "plan.fallback": "traceFallback", "plan.cache": "traceCache", "plan.error": "traceFailure",
};

export function title(event: Event, t: TranslateFn) {
  const { phase, name, status, attempt, taskCount, outputChars, totalFiles } = event.data;
  const action = Object.hasOwn(steps, event.type) ? t(steps[event.type])
    : event.type.endsWith(".activity") ? "" : event.type;
  const { taskIndex, field, kind } = event.data;
  const repair = event.type !== "plan.repair" ? undefined
    : kind === "missing-dependencies" ? t("traceEmptyDeps")
    : kind === "duplicate-primary" ? t("traceDuplicate") : undefined;
  const phaseText = typeof phase === "string" && Object.hasOwn(phases, phase) ? t(phases[phase]) : phase;
  return [typeof taskIndex === "number" && t("traceTask", { count: taskIndex }),
    repair || action, !repair && field, phaseText, name, status,
    typeof attempt === "number" && t("traceAttempt", { count: attempt }),
    typeof taskCount === "number" && t("traceTasks", { count: taskCount }),
    typeof totalFiles === "number" && t("traceFiles", { count: totalFiles }),
    typeof outputChars === "number" && (outputChars > 0 || event.type !== "plan.activity") && t("traceChars", { count: outputChars }),
  ].filter(v => typeof v === "string" && v).join(" · ") || event.type;
}

// SDK reports are snapshots with different scopes. Never sum cumulative usage
// or add reasoning tokens to output, which may already include them.
export function latestUsage(events: Event[]) {
  const counts: { input?: number; output?: number; reasoning?: number } = {};
  for (const { data, type } of events) {
    if (type === "turn.start" || type === "plan.invoke") {
      delete counts.input;
      delete counts.output;
      delete counts.reasoning;
    }
    const usage = (data.usage || data) as Record<string, unknown>;
    const input = usage.input_tokens ?? usage.promptTokenCount ?? usage.inputTokens;
    const output = usage.output_tokens ?? usage.candidatesTokenCount ?? usage.outputTokens;
    const reasoning = usage.reasoning_output_tokens ?? usage.thoughtsTokenCount ?? usage.reasoningTokens;
    if (typeof input === "number") counts.input = input;
    if (typeof output === "number") counts.output = output;
    if (typeof reasoning === "number") counts.reasoning = reasoning;
  }
  return counts;
}

export function trajectory(events: Event[], query: string, errors: boolean, t: TranslateFn) {
  const search = query.trim().toLowerCase();
  let group = "";
  return events.flatMap(event => {
    if (event.type === "turn.start" || event.type === "plan.invoke") {
      group = event.type === "plan.invoke" ? title(event, t) : t("traceTurn", { count: event.seq });
    }
    if (errors && !failed(event)) return [];
    const label = title(event, t);
    if (search && ![event.type, label, JSON.stringify(event.data)].join(" ").toLowerCase().includes(search)) return [];
    return [{ event, label, group, lane: lane(event) }];
  });
}

export type Row = ReturnType<typeof trajectory>[number];

// One representative per lane and time bin keeps the overview bounded even when
// a model emits hundreds of fragments in a second. Prefer the selected fragment.
export function overview(rows: Row[], start: number, end: number, selected?: number) {
  const bins = new Map<string, { row: Row; count: number; offset: number }>();
  for (const row of rows) {
    const offset = Math.min(1, Math.max(0, (row.event.time - start) / Math.max(1, end - start)));
    const key = row.lane + Math.floor(offset * 64);
    const bin = bins.get(key);
    if (bin) {
      bin.count++;
      if (bin.row.event.cursor === selected) continue;
    }
    bins.set(key, { row, count: bin?.count ?? 1, offset });
  }
  return [...bins.values()];
}

// Span endpoints come from the unfiltered stream. A filtered-out end must
// never make a completed operation look like it is still in progress.
export function intervals(events: Event[], rows: Row[], end: number) {
  const visible = new Map(rows.map(row => [row.event.cursor, row]));
  const active = new Map<string, Event>();
  const bars: { row: Row; until: number }[] = [];
  function finish(key: string, until: number) {
    const start = active.get(key);
    if (!start) return;
    const row = visible.get(start.cursor);
    if (row && start.time < until) bars.push({ row, until });
    active.delete(key);
  }
  for (const event of events) {
    const [kind, action] = event.type.split(".");
    if (kind === "plan") {
      if (action === "activity" && active.get(kind)?.data.phase === event.data.phase) continue;
      finish(kind, event.time);
      if (action === "activity" || action === "invoke" || action === "validated") active.set(kind, event);
    } else if (["turn", "tool", "mcp"].includes(kind)) {
      const key = kind === "turn" ? kind : kind + ":" + (event.data.id ?? event.data.name);
      if (action === "start") active.set(key, event);
      if (action === "end") finish(key, event.time);
    } else if (event.type === "run.end") {
      for (const key of active.keys()) finish(key, event.time);
    }
  }
  for (const key of active.keys()) finish(key, end);
  return bars.sort((a, b) => (b.until - b.row.event.time) - (a.until - a.row.event.time)).slice(0, 160);
}
