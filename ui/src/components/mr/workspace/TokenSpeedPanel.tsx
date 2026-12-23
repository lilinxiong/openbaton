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
  else current[index] = { ...event, traceId: event.traceId ?? current[index].traceId, tools: event.tools ?? current[index].tools };
  return current;
}

export function finishTokenSpeeds(previous: TokenSpeedEvent[], stage?: TokenSpeedEvent["stage"]): TokenSpeedEvent[] {
  return previous.flatMap(sample => {
    if (sample.done || (stage !== undefined && sample.stage !== stage)) return [sample];
    return sample.tools || sample.traceId ? [{ ...sample, done: true, tools: finishToolActivity(sample.tools) }] : [];
  });
}

export function formatTokenSpeed(t: TranslateFn, speed?: number | null, estimated?: boolean) {
  if (speed == null || !Number.isFinite(speed) || speed <= 0 || speed > 10_000) {
    return t("plannerOutputSpeed", { count: "—" });
  }
  return t(estimated ? "plannerEstimatedOutputSpeed" : "plannerOutputSpeed", { count: speed });
}

export function TokenSpeedPanel({ samples, t }: { samples: TokenSpeedEvent[]; t: TranslateFn }) {
  const active = samples.filter(sample => !sample.done);
  const visible = active.length ? active : [...new Map(samples.map(sample => [sample.engineId, sample])).values()];
  if (!visible.length) return null;
  const numbers = new Map(samples.map((sample, index) => [sample, index + 1]));
  const shown = new Set(visible);
  const history = samples.filter(sample => sample.done && sample.traceId && !shown.has(sample));
  function renderCall(sample: TokenSpeedEvent) {
    const number = numbers.get(sample)!;
    const traceId = sample.traceId;
    const content = <span>
      {(traceId || samples.length > 1) && t("mrTokenSpeedCall", { count: number }) + " · "}
      {!sample.done && sample.agentPhase === "reasoning"
        ? t("plannerReasoning") : formatTokenSpeed(t, sample.outputTokensPerSecond, sample.outputSpeedEstimated)}
      {sample.outputTokens !== undefined && " · " + t("plannerOutputTokens", { count: sample.outputTokens })}
      {sample.reasoningTokens !== undefined && " · " + t("plannerReasoningTokens", { count: sample.reasoningTokens })}
    </span>;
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
  return (
    <div class="field-hint mono">
      {tools && <ToolActivityPanel tools={tools} t={t} />}
      {visible.map(renderCall)}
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

export function ToolActivityPanel({ tools, t }: { tools: ToolActivity; t: TranslateFn }) {
  const [now, setNow] = useState(Date.now);
  const running = tools.active.length > 0;
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(timer);
  }, [running]);
  const seconds = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1);
  const elapsed = tools.elapsedMs + tools.active.reduce((sum, tool) => sum + Math.max(0, now - tool.startedAt), 0);
  return <div class="field-hint" role="status">
    <div>{t("mrToolActivityTotal", { count: tools.count, seconds: seconds(elapsed) })}</div>
    {tools.active.map((tool, index) => <div key={`${tool.id}-${index}`}>
      {t("mrToolActivityRunning", { name: tool.name, seconds: seconds(now - tool.startedAt) })}
    </div>)}
  </div>;
}
