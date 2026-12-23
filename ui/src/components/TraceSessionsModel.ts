import type { TraceSummary } from "../api/traces.js";
import type { TranslateFn, UiLang } from "../types";

export function traceSessionTitle(trace: TraceSummary, t: TranslateFn) {
  const stages: Record<string, string> = {
    planner: "traceSessionPlanning", prefilter: "traceSessionPrefilter", review: "traceSessionReview",
    synthesis: "traceSessionSynthesis", reconcile: "traceSessionReconcile", probe: "traceSessionProbe",
  };
  const stage = trace.stage && Object.hasOwn(stages, trace.stage) ? t(stages[trace.stage]) : "";
  const files = trace.stage === "planner" && typeof trace.totalFiles === "number"
    ? t("traceFiles", { count: trace.totalFiles }) : "";
  return [stage, trace.title?.trim(), files].filter(Boolean).join(" · ") || t("traceSessionUntitled");
}

export function traceSessionStatus(trace: TraceSummary, t: TranslateFn) {
  const statuses: Record<string, string> = {
    running: "pluginJobStatusRunning", success: "pluginJobStatusSucceeded", error: "pluginJobStatusFailed",
    failed: "pluginJobStatusFailed", cancelled: "mrEngineStatusCancelled", timeout: "traceStatusTimeout",
  };
  return Object.hasOwn(statuses, trace.status) ? t(statuses[trace.status]) : trace.status;
}

export function traceSessionTime(trace: TraceSummary, lang: UiLang) {
  return new Date(trace.startedAt).toLocaleTimeString(lang, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

export function traceSessionDate(trace: TraceSummary, lang: UiLang) {
  return new Date(trace.startedAt).toLocaleDateString(lang, { year: "numeric", month: "short", day: "numeric" });
}

function providerGroup(trace: TraceSummary, t: TranslateFn) {
  const provider = trace.provider?.trim();
  if (provider) return { key: ["provider", provider], label: provider };
  // Legacy engine IDs include stable CLI names and provider:<name> identifiers.
  const engine = trace.engineId?.trim().replace(/^provider:/, "") || "";
  const readable = /^[\p{L}][\p{L}\p{N} ._-]{0,39}$/u.test(engine)
    && !/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i.test(engine)
    && !/[a-f0-9]{12,}/i.test(engine) && !/[a-z0-9]{24,}/i.test(engine) && engine.toLowerCase() !== "unknown";
  return readable ? { key: ["engine", engine], label: t("traceEngineGroup", { engine }) }
    : { key: null, label: t("traceUnknownProvider") };
}

function modelGroup(trace: TraceSummary, t: TranslateFn) {
  const model = trace.model?.trim();
  const key = model && model.toLowerCase() !== "unknown" ? model : null;
  return { key, label: key || t("traceUnknownModel") };
}

export function filterTraceSessions(traces: TraceSummary[], query: string, lang: UiLang, t: TranslateFn) {
  const search = query.trim().toLowerCase();
  if (!search) return traces;
  return traces.filter(trace => [Object.values(trace).join(" "), traceSessionTitle(trace, t),
    traceSessionDate(trace, lang), traceSessionTime(trace, lang), traceSessionStatus(trace, t),
    providerGroup(trace, t).label, modelGroup(trace, t).label].join(" ").toLowerCase().includes(search));
}

export function locateTraceSession(traces: TraceSummary[], query: string, selectedId: string) {
  const search = query.trim().toLowerCase();
  return traces.find(trace => trace.id.toLowerCase() === search || trace.sessionId?.toLowerCase() === search)
    ?? traces.find(trace => trace.id === selectedId) ?? traces[0];
}

export type TraceSessionGroup = {
  key: string;
  label: string;
  count: number;
  ids: string[];
  groups: TraceSessionGroup[];
  traces: TraceSummary[];
};

export function groupTraceSessions(traces: TraceSummary[], lang: UiLang, t: TranslateFn) {
  const root: TraceSessionGroup[] = [];
  const indexed = new Map<string, TraceSessionGroup>();
  for (const trace of [...traces].sort((a, b) => b.startedAt - a.startedAt)) {
    const date = new Date(trace.startedAt);
    const provider = providerGroup(trace, t);
    const model = modelGroup(trace, t);
    const labels = [traceSessionDate(trace, lang), provider.label, model.label];
    const keys = [JSON.stringify([date.getFullYear(), date.getMonth(), date.getDate()]), provider.key, model.key];
    let level = root;
    let group: TraceSessionGroup | undefined;
    for (let depth = 0; depth < labels.length; depth++) {
      const key = JSON.stringify(keys.slice(0, depth + 1));
      group = indexed.get(key);
      if (!group) {
        group = { key, label: labels[depth], count: 0, ids: [], groups: [], traces: [] };
        indexed.set(key, group);
        level.push(group);
      }
      group.ids.push(trace.id);
      group.count++;
      level = group.groups;
    }
    group?.traces.push(trace);
  }
  return root;
}
