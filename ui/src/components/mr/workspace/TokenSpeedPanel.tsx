/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import { useEffect, useState } from "preact/hooks";
import type { ToolActivity, TokenSpeedEvent } from "../../../types/mr-stream";

export function nextTokenSpeeds(previous: TokenSpeedEvent[], event: TokenSpeedEvent): TokenSpeedEvent[] {
  const matchesEngine = (sample: TokenSpeedEvent) =>
    sample.stage === event.stage && sample.engineId === event.engineId;
  const current = previous.filter(sample => !matchesEngine(sample) || !sample.done || sample.tools !== undefined);
  const index = current.findIndex(sample => matchesEngine(sample) && sample.callId === event.callId);
  if (index < 0) current.push(event);
  else current[index] = { ...event, tools: event.tools ?? current[index].tools };
  return current;
}

export function finishTokenSpeeds(previous: TokenSpeedEvent[], stage?: TokenSpeedEvent["stage"]): TokenSpeedEvent[] {
  return previous.flatMap(sample => {
    if (sample.done || (stage !== undefined && sample.stage !== stage)) return [sample];
    return sample.tools ? [{ ...sample, done: true, tools: finishToolActivity(sample.tools) }] : [];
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
  const toolSamples = samples.flatMap(sample => sample.tools ? [sample.tools] : []);
  const tools = toolSamples.length ? {
    count: toolSamples.reduce((sum, activity) => sum + activity.count, 0),
    elapsedMs: toolSamples.reduce((sum, activity) => sum + activity.elapsedMs, 0),
    active: toolSamples.flatMap(activity => activity.active),
  } : undefined;
  return (
    <div class="field-hint mono">
      {tools && <ToolActivityPanel tools={tools} t={t} />}
      {visible.map((sample, index) => (
        <div key={sample.callId}>
          {visible.length > 1 && t("mrTokenSpeedCall", { count: index + 1 }) + " · "}
          {!sample.done && sample.agentPhase === "reasoning"
            ? t("plannerReasoning") : formatTokenSpeed(t, sample.outputTokensPerSecond, sample.outputSpeedEstimated)}
          {sample.outputTokens !== undefined && " · " + t("plannerOutputTokens", { count: sample.outputTokens })}
          {sample.reasoningTokens !== undefined && " · " + t("plannerReasoningTokens", { count: sample.reasoningTokens })}
        </div>
      ))}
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
