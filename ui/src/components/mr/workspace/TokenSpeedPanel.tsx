/** @jsxImportSource preact */
import { openTraceModal } from "../../TraceModalRouting";
import type { TranslateFn } from "../../../types";
import { useEffect, useState } from "preact/hooks";
import type { ToolActivity, TokenSpeedEvent } from "../../../types/mr-stream";

export function nextTokenSpeeds(previous: TokenSpeedEvent[], event: TokenSpeedEvent): TokenSpeedEvent[] {
  const matchesEngine = (sample: TokenSpeedEvent) =>
    sample.stage === event.stage && sample.engineId === event.engineId;
  const current = previous.filter(sample => !matchesEngine(sample) || !sample.done || sample.tools !== undefined || !!sample.traceId);
  const index = current.findIndex(sample => matchesEngine(sample) && sample.callId === event.callId);
  if (index < 0) current.push(event);
  else {
    const prior = current[index];
    // Title belongs to one attempt. A fresh meter snapshot without it clears a failed attempt's title.
    current[index] = {
      ...event,
      traceId: event.traceId ?? prior.traceId,
      reviewScope: event.reviewScope ?? prior.reviewScope,
      tools: event.tools ?? prior.tools,
    };
  }
  return current;
}

export function finishTokenSpeeds(previous: TokenSpeedEvent[], stage?: TokenSpeedEvent["stage"], engineId?: string): TokenSpeedEvent[] {
  return previous.flatMap(sample => {
    if (sample.done || (stage !== undefined && sample.stage !== stage) || (engineId !== undefined && sample.engineId !== engineId)) return [sample];
    return sample.tools || sample.traceId ? [{ ...sample, done: true, tools: finishToolActivity(sample.tools) }] : [];
  });
}

export function formatTokenSpeed(t: TranslateFn, speed?: number | null, estimated?: boolean) {
  if (speed == null || !Number.isFinite(speed) || speed <= 0 || speed > 10_000) {
    return null;
  }
  return t(estimated ? "plannerEstimatedOutputSpeed" : "plannerOutputSpeed", { count: speed });
}

const stageLabels = {
  prefilter: "mrTaskPrefilter", review: "mrTaskReview",
  synthesis: "mrTaskSynthesis", reconcile: "mrTaskReconcile",
};

function requestNames(samples: TokenSpeedEvent[], t: TranslateFn) {
  // Include history, but count each path only once across retries.
  const paths = new Set(samples.map(sample => sample.reviewScope?.path).filter(Boolean));
  const suffixes = new Map<string, number>();
  for (const path of paths) {
    if (!path) continue;
    const parts = path.split(/[\/]/);
    for (let i = parts.length - 1; i >= 0; i--) {
      const suffix = parts.slice(i).join("/");
      suffixes.set(suffix, (suffixes.get(suffix) ?? 0) + 1);
    }
  }
  return (sample: TokenSpeedEvent) => {
    const title = sample.taskTitle?.trim();
    if (title) return title;
    const { path, count } = sample.reviewScope ?? {};
    const parts = path?.split(/[\/]/) ?? [];
    let name = parts.pop();
    if (!name) return t(stageLabels[sample.stage]);
    while (parts.length && (suffixes.get(name) ?? 0) > 1) name = parts.pop() + "/" + name;
    return count && count > 1 ? t("mrTaskFiles", { name, count }) : name;
  };
}

export function TokenSpeedPanel({ samples, t }: { samples: TokenSpeedEvent[]; t: TranslateFn }) {
  const active = samples.filter(sample => !sample.done);
  const visible = active.length ? active : [...new Map(samples.map(sample => [sample.engineId, sample])).values()];
  if (!visible.length) return null;
  const requestName = requestNames(samples, t);
  const shown = new Set(visible);
  const history = samples.filter(sample => sample.done && sample.traceId && !shown.has(sample));
  function callDetails(sample: TokenSpeedEvent) {
    return [
      !sample.done && sample.agentPhase === "reasoning"
        ? t("plannerReasoning") : formatTokenSpeed(t, sample.outputTokensPerSecond, sample.outputSpeedEstimated),
      sample.outputTokens !== undefined && t("plannerOutputTokens", { count: sample.outputTokens }),
      sample.reasoningTokens !== undefined && t("plannerReasoningTokens", { count: sample.reasoningTokens }),
    ].filter(Boolean);
  }
  const single = samples.length === 1 ? samples[0] : undefined;
  const toolTraceId = single?.tools?.active.length && !single.done && !callDetails(single).length
    ? single.traceId : undefined;
  function renderCall(sample: TokenSpeedEvent) {
    const traceId = sample.traceId;
    const details = callDetails(sample);
    if (traceId || samples.length > 1 || sample.taskTitle || sample.reviewScope?.path) {
      details.unshift(requestName(sample));
    }
    if (!details.length) return null;
    const content = <span>{details.join(" · ")}</span>;
    if (!traceId) return <div key={sample.callId}>{content}</div>;
    return <button key={sample.callId} type="button" class="mr-trace-request" aria-haspopup="dialog"
      onClick={() => openTraceModal(traceId)}>
      {content}
      <span class="mr-trace-action">Trace</span>
    </button>;
  }
  const toolSamples = samples.flatMap(sample => sample.tools ? [sample.tools] : []);
  const tools = toolSamples.length ? {
    count: toolSamples.reduce((sum, activity) => sum + activity.count, 0),
    elapsedMs: toolSamples.reduce((sum, activity) => sum + activity.elapsedMs, 0),
    active: toolSamples.flatMap(activity => activity.active),
  } : undefined;
  const calls = toolTraceId ? [] : visible.map(renderCall);
  if (!tools && !calls.some(Boolean) && !history.length) return null;
  return (
    <div class="mr-token-speed field-hint mono">
      {tools && <ToolActivityPanel tools={tools} t={t} traceId={toolTraceId} taskName={toolTraceId && single ? requestName(single) : undefined} />}
      {calls}
      {history.length > 0 && <details class="mr-trace-history">
        <summary>{t("mrTraceHistory", { count: history.length })}</summary>
        <div>{history.slice().reverse().map(renderCall)}</div>
      </details>}
    </div>
  );
}

export function finishToolActivity(tools?: ToolActivity): ToolActivity | undefined {
  if (!tools?.active.length) return tools;
  const now = Date.now();
  return {
    ...tools,
    elapsedMs: tools.elapsedMs + tools.active.reduce((sum, tool) => sum + Math.max(0, now - tool.startedAt), 0),
    active: [],
  };
}

type ToolActivityProps = { tools: ToolActivity; t: TranslateFn; traceId?: string; taskName?: string };

export function ToolActivityPanel(props: ToolActivityProps) {
  const [now, setNow] = useState(Date.now);
  const running = props.tools.active.length > 0;
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [running]);
  return renderToolActivity(props, now);
}

export function renderToolActivity({ tools, t, traceId, taskName }: ToolActivityProps, now: number) {
  const { elapsedMs, groups } = summarizeToolActivity(tools, now);
  const seconds = (ms: number) => (ms / 1000).toFixed(1);
  return <div class="field-hint" role="status">
    <div>{t("mrToolActivityTotal", { count: tools.count, seconds: seconds(elapsedMs) })}</div>
    {groups.map(({ name, count, longestMs }, index) => {
      const label = count > 1
        ? t("mrToolActivityConcurrent", { name, count, seconds: seconds(longestMs) })
        : t("mrToolActivityRunning", { name, seconds: seconds(longestMs) });
      if (!traceId || index > 0) return <div key={name} class="mr-tool-running">{label}</div>;
      return <button key={name} type="button" class="mr-trace-request mr-tool-running" aria-haspopup="dialog"
        onClick={() => openTraceModal(traceId)}>
        <span>{taskName ? `${taskName} · ${label}` : label}</span>
        <span class="mr-trace-action">Trace</span>
      </button>;
    })}
  </div>;
}

export function summarizeToolActivity(tools: ToolActivity, now: number) {
  const byName = new Map<string, { name: string; count: number; longestMs: number }>();
  let elapsedMs = tools.elapsedMs;
  for (const { name, startedAt } of tools.active) {
    const duration = Math.max(0, now - startedAt);
    elapsedMs += duration;
    const group = byName.get(name) ?? { name, count: 0, longestMs: 0 };
    group.count++;
    group.longestMs = Math.max(group.longestMs, duration);
    byName.set(name, group);
  }
  return { elapsedMs, groups: [...byName.values()] };
}
