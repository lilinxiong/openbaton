/** @jsxImportSource preact */
import type { TranslateFn } from "../../../types";
import type { TokenSpeedEvent } from "../../../types/mr-stream";

export function nextTokenSpeeds(previous: TokenSpeedEvent[], event: TokenSpeedEvent): TokenSpeedEvent[] {
  const matchesEngine = (sample: TokenSpeedEvent) =>
    sample.stage === event.stage && sample.engineId === event.engineId;
  const current = previous.filter(sample => !matchesEngine(sample) || !sample.done);
  const index = current.findIndex(sample => sample.callId === event.callId);
  if (index < 0) current.push(event);
  else current[index] = event;
  return current;
}

export function finishTokenSpeeds(previous: TokenSpeedEvent[], stage?: TokenSpeedEvent["stage"]): TokenSpeedEvent[] {
  return previous.filter(sample => sample.done || (stage !== undefined && sample.stage !== stage));
}

export function formatTokenSpeed(t: TranslateFn, speed?: number | null, estimated?: boolean) {
  if (speed == null || !Number.isFinite(speed) || speed <= 0 || speed > 10_000) {
    return t("plannerOutputSpeed", { count: "—" });
  }
  return t(estimated ? "plannerEstimatedOutputSpeed" : "plannerOutputSpeed", { count: speed });
}

export function TokenSpeedPanel({ samples, t }: { samples: TokenSpeedEvent[]; t: TranslateFn }) {
  const active = samples.filter(sample => !sample.done);
  const visible = active.length ? active : samples;
  if (!visible.length) return null;
  return (
    <div class="field-hint mono">
      {visible.map((sample, index) => (
        <div key={sample.callId}>
          {visible.length > 1 && t("mrTokenSpeedCall", { count: index + 1 }) + " · "}
          {formatTokenSpeed(t, sample.outputTokensPerSecond, sample.outputSpeedEstimated)}
        </div>
      ))}
    </div>
  );
}
