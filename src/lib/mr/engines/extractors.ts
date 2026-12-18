import { isRecord } from "../../../types.js";
import { redactProxyCredentials } from "../../proxy.js";
import type { MrApiEngineProtocol } from "../types.js";

const NON_TEXT_DELTA_TYPES = new Set([
  "thought",
  "thought_summary",
  "thought_signature",
  "thinking",
  "thinking_delta",
  "reasoning",
  "reasoning_delta",
  "signature_delta",
  "input_json_delta",
]);

const GEMINI_FAILURE_STATUSES = new Set([
  "failed",
  "incomplete",
  "error",
  "cancelled",
  "budget_exceeded",
]);

function extractTextFromContentParts(parts: readonly unknown[]): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      chunks.push(part.text);
    }
  }
  return chunks.join("");
}

function extractModelOutputFromSteps(steps: readonly unknown[]): string {
  const chunks: string[] = [];
  for (const step of steps) {
    if (!isRecord(step) || step.type !== "model_output") continue;
    const content = Array.isArray(step.content) ? step.content : [];
    const text = extractTextFromContentParts(content);
    if (text) chunks.push(text);
  }
  return chunks.join("");
}

export function extractCodexNdjsonOutput(stdout: string): {
  agentText: string | null;
  ndjsonError: string | null;
} {
  let agentText: string | null = null;
  let ndjsonError: string | null = null;

  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isRecord(event)) continue;
    if (event.type === "error" || event.type === "turn.failed") {
      const msg =
        (typeof event.message === "string" && event.message) ||
        (isRecord(event.error) && typeof event.error.message === "string"
          ? event.error.message
          : "") ||
        JSON.stringify(event);
      ndjsonError = msg;
    } else if (
      event.type === "item.completed" &&
      isRecord(event.item) &&
      event.item.type === "agent_message" &&
      typeof event.item.text === "string"
    ) {
      agentText = event.item.text;
    }
  }

  return { agentText, ndjsonError };
}

export function parseAgyJsonEnvelope(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isRecord(parsed)) return parsed;
  } catch {
    // Fall back to scanning trailing JSON lines (e.g. if a CLI warning precedes the JSON envelope).
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (isRecord(parsed)) return parsed;
    } catch {
      // keep scanning
    }
  }
  return null;
}

export function unwrapAgyOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return trimmed;
  const parsed = parseAgyJsonEnvelope(trimmed);
  if (parsed) {
    if (Array.isArray(parsed.items)) {
      return JSON.stringify(parsed);
    }
    for (const key of [
      "structured_output",
      "result",
      "response",
      "text",
      "content",
      "message",
    ]) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim()) {
        return val;
      }
      if (isRecord(val)) {
        if (Array.isArray(val.items)) {
          return JSON.stringify(val);
        }
        for (const innerKey of ["response", "text", "content"]) {
          const inner = val[innerKey];
          if (typeof inner === "string" && inner.trim()) {
            return inner;
          }
        }
      }
    }
    if (
      parsed.status === "ERROR" ||
      (typeof parsed.error === "string" && parsed.error.trim())
    ) {
      throw new Error(
        `Agy CLI error: ${redactProxyCredentials(
          typeof parsed.error === "string" && parsed.error.trim()
            ? parsed.error.trim()
            : JSON.stringify(parsed),
        )}`,
      );
    }
  }
  return trimmed;
}

function unwrapStreamingEventObject(
  event: Record<string, unknown>,
  allowDirectLine: boolean,
): { delta?: string; full?: string; directLine?: boolean } {
  if (
    event.event === "step_update" &&
    isRecord(event.step_update) &&
    event.step_update.step_type === "agent_response" &&
    typeof event.step_update.text_delta === "string"
  ) {
    return { delta: event.step_update.text_delta };
  }
  if (
    event.event === "result" &&
    isRecord(event.result) &&
    typeof event.result.response === "string"
  ) {
    return { full: event.result.response };
  }
  const type = typeof event.type === "string" ? event.type : "";
  if (
    allowDirectLine &&
    (type === "finding" || type === "file_reviewed" || type === "file_done" || type === "summary")
  ) {
    return { directLine: true };
  }
  if (type === "content_block_delta" && isRecord(event.delta) && typeof event.delta.text === "string") {
    return { delta: event.delta.text };
  }
  if (
    (type === "item.agent_message.delta" ||
      type === "agent_message.delta" ||
      type === "response.output_text.delta") &&
    typeof event.delta === "string"
  ) {
    return { delta: event.delta };
  }
  if (isRecord(event.delta)) {
    const deltaType = typeof event.delta.type === "string" ? event.delta.type.toLowerCase() : "";
    if (!NON_TEXT_DELTA_TYPES.has(deltaType)) {
      if (typeof event.delta.text === "string") {
        return { delta: event.delta.text };
      }
      if (Array.isArray(event.delta.content)) {
        const joined = extractTextFromContentParts(event.delta.content);
        if (joined) return { delta: joined };
      }
    }
    return {};
  }
  if (typeof event.delta === "string") {
    return { delta: event.delta };
  }
  if (type === "assistant" && isRecord(event.message) && Array.isArray(event.message.content)) {
    const joined = event.message.content
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
    if (joined) return { full: joined };
  }
  if (
    (type === "item.completed" || type === "item.updated") &&
    isRecord(event.item) &&
    event.item.type === "agent_message" &&
    typeof event.item.text === "string"
  ) {
    return { full: event.item.text };
  }
  if (
    (type === "text" ||
      type === "delta" ||
      type === "text.delta" ||
      type === "content.delta" ||
      type === "step.delta") &&
    typeof event.text === "string"
  ) {
    return { delta: event.text };
  }
  if (typeof event.result === "string" && event.result) {
    return { full: event.result };
  }
  if (Array.isArray(event.steps)) {
    const joined = extractModelOutputFromSteps(event.steps);
    if (joined) return { full: joined };
  }
  if (Array.isArray(event.outputs)) {
    const joined = extractTextFromContentParts(event.outputs);
    if (joined) return { full: joined };
  }
  if (isRecord(event.step) && event.step.type === "model_output" && Array.isArray(event.step.content)) {
    const joined = extractTextFromContentParts(event.step.content);
    if (joined) return { full: joined };
  }
  if (isRecord(event.interaction)) {
    if (Array.isArray(event.interaction.steps)) {
      const joined = extractModelOutputFromSteps(event.interaction.steps);
      if (joined) return { full: joined };
    }
    if (Array.isArray(event.interaction.outputs)) {
      const joined = extractTextFromContentParts(event.interaction.outputs);
      if (joined) return { full: joined };
    }
  }
  if (isRecord(event.content) && event.content.type === "text" && typeof event.content.text === "string") {
    return { full: event.content.text };
  }
  return {};
}

export function unwrapStreamingEventText(
  event: Record<string, unknown>,
): { delta?: string; full?: string; directLine?: boolean } {
  if (isRecord(event.data)) {
    const unwrapped = unwrapStreamingEventObject(event.data, false);
    if (unwrapped.delta !== undefined || unwrapped.full !== undefined) {
      return unwrapped;
    }
  }
  return unwrapStreamingEventObject(event, true);
}

/** Create a JSON streaming text accumulator that deduplicates cumulative/delta text events. */
export function createStreamingTextAccumulator(onTextChunk?: (chunk: string) => void): {
  pushParsed: (parsed: Record<string, unknown>, rawLine: string) => void;
  pushLine: (rawLine: string) => boolean;
  getText: () => string;
} {
  let streamedText = "";
  let lastFullText = "";
  const emitDelta = (chunk: string) => {
    if (!chunk) return;
    streamedText += chunk;
    onTextChunk?.(chunk);
  };
  const pushParsed = (parsed: Record<string, unknown>, rawLine: string) => {
    const info = unwrapStreamingEventText(parsed);
    if (info.directLine) {
      emitDelta(`${rawLine}\n`);
    } else if (info.delta) {
      emitDelta(info.delta);
    } else if (info.full) {
      if (streamedText && info.full.trim() === streamedText.trim()) {
        lastFullText = info.full;
      } else if (info.full.startsWith(lastFullText)) {
        const suffix = info.full.slice(lastFullText.length);
        lastFullText = info.full;
        if (suffix && !streamedText.endsWith(suffix)) {
          emitDelta(suffix);
        }
      } else if (!streamedText) {
        lastFullText = info.full;
        emitDelta(info.full);
      }
    }
  };
  const pushLine = (rawLine: string): boolean => {
    const trimmed = rawLine.replace(/\r$/, "").trim();
    if (!trimmed) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!isRecord(parsed)) return false;
    pushParsed(parsed, trimmed);
    return true;
  };
  return {
    pushParsed,
    pushLine,
    getText: () => streamedText,
  };
}

function formatGeminiCliErrorDetail(rawError: unknown): string {
  if (typeof rawError === "string" && rawError.trim()) {
    return `: ${redactProxyCredentials(rawError.trim())}`;
  }
  if (isRecord(rawError) && typeof rawError.message === "string" && rawError.message.trim()) {
    return `: ${redactProxyCredentials(rawError.message.trim())}`;
  }
  return "";
}

function inspectGeminiStatusAndErrors(obj: Record<string, unknown>): string {
  const candidates: Record<string, unknown>[] = [obj];
  if (isRecord(obj.data)) candidates.push(obj.data);
  if (isRecord(obj.interaction)) candidates.push(obj.interaction);
  if (isRecord(obj.data) && isRecord(obj.data.interaction)) {
    candidates.push(obj.data.interaction);
  }

  let lastStatus = "";
  for (const candidate of candidates) {
    const status = typeof candidate.status === "string" ? candidate.status.trim() : "";
    if (status) {
      lastStatus = status;
      if (GEMINI_FAILURE_STATUSES.has(status.toLowerCase())) {
        const errDetail = formatGeminiCliErrorDetail(candidate.error ?? obj.error);
        throw new Error(`gemini-api CLI run ${status}${errDetail}`);
      }
    }
    const type = typeof candidate.type === "string" ? candidate.type.trim().toLowerCase() : "";
    if (type === "error" || type === "interaction.error") {
      const errDetail = formatGeminiCliErrorDetail(candidate.error ?? candidate.message ?? obj.error);
      throw new Error(`gemini-api CLI run error${errDetail}`);
    }
  }
  return lastStatus;
}

export function extractGeminiApiCliOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) {
    throw new Error("gemini-api CLI returned empty output");
  }

  try {
    const single = JSON.parse(trimmed) as unknown;
    if (!isRecord(single)) {
      throw new Error("gemini-api CLI returned non-JSON output");
    }
    const status = inspectGeminiStatusAndErrors(single);
    const info = unwrapStreamingEventText(single);
    const extracted = (info.full ?? info.delta ?? "").trim();
    if (!extracted) {
      throw new Error(
        `gemini-api CLI response missing .steps[].model_output text (status=${status || "unknown"})`,
      );
    }
    return extracted;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("gemini-api CLI")) {
      throw error;
    }
  }

  const acc = createStreamingTextAccumulator();
  let parsedLines = 0;
  let lastStatus = "";
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) continue;
    parsedLines += 1;
    const status = inspectGeminiStatusAndErrors(parsed);
    if (status) lastStatus = status;
    acc.pushParsed(parsed, line);
  }

  if (parsedLines === 0) {
    throw new Error("gemini-api CLI returned non-JSON output");
  }
  const extracted = acc.getText().trim();
  if (!extracted) {
    throw new Error(
      `gemini-api CLI response missing .steps[].model_output text (status=${lastStatus || "unknown"})`,
    );
  }
  return extracted;
}

export function unwrapCustomCliOutput(stdout: string): string {
  const trimmed = stdout.trim();
  if (!trimmed) return trimmed;
  const parsed = parseAgyJsonEnvelope(trimmed);
  if (parsed) {
    if (Array.isArray(parsed.items)) {
      return JSON.stringify(parsed);
    }
    for (const key of [
      "structured_output",
      "response",
      "text",
      "result",
      "content",
      "message",
    ]) {
      const val = parsed[key];
      if (typeof val === "string" && val.trim()) {
        return val;
      }
      if (isRecord(val)) {
        if (Array.isArray(val.items)) {
          return JSON.stringify(val);
        }
        for (const innerKey of ["text", "content", "response", "result"]) {
          const inner = val[innerKey];
          if (typeof inner === "string" && inner.trim()) {
            return inner;
          }
        }
      }
    }
    if (typeof parsed.error === "string" && parsed.error.trim()) {
      throw new Error(`Local CLI error: ${redactProxyCredentials(parsed.error.trim())}`);
    }
  }
  return trimmed;
}

/** Strip leading SSE keep-alive comment lines (e.g. `: PROCESSING`) from the start of a response body. */
export function stripLeadingSseComments(text: string): string {
  if (!text.trimStart().startsWith(":")) {
    return text;
  }
  return text.replace(/^(?:[ \t\r\n]*:[^\r\n]*(?:\r?\n|$))+[ \t\r\n]*/, "");
}

function throwIfApiErrorPayload(payload: Record<string, unknown>): void {
  if (!isRecord(payload.error)) return;
  const detail =
    typeof payload.error.message === "string" && payload.error.message.trim()
      ? payload.error.message.trim()
      : JSON.stringify(payload.error);
  throw new Error(`API returned error payload: ${redactProxyCredentials(detail)}`);
}

export function extractApiResponseText(
  protocol: MrApiEngineProtocol,
  payloadText: string,
): string {
  const cleaned = stripLeadingSseComments(payloadText);
  let payload: unknown;
  try {
    payload = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(
      `API returned non-JSON HTTP response: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  if (!isRecord(payload)) {
    throw new Error("API returned invalid response object");
  }

  if (protocol === "openai-compatible") {
    const choices = Array.isArray(payload.choices) ? payload.choices : [];
    const first = isRecord(choices[0]) ? choices[0] : null;
    const message = first && isRecord(first.message) ? first.message : null;
    const content = message?.content;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      const joined = content
        .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
        .join("");
      if (joined) return joined;
    }
    throwIfApiErrorPayload(payload);
    throw new Error("OpenAI-compatible response missing choices[0].message.content");
  }

  if (protocol === "gemini") {
    const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
    const first = isRecord(candidates[0]) ? candidates[0] : null;
    const content = first && isRecord(first.content) ? first.content : null;
    const parts = content && Array.isArray(content.parts) ? content.parts : [];
    const text = parts
      .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
      .join("");
    if (text) return text;
    throwIfApiErrorPayload(payload);
    throw new Error("Gemini response missing candidates[0].content.parts");
  }

  const contentBlocks = Array.isArray(payload.content) ? payload.content : [];
  const text = contentBlocks
    .filter((block) => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => (block as Record<string, unknown>).text as string)
    .join("");
  if (text) return text;
  throwIfApiErrorPayload(payload);
  throw new Error("Anthropic response missing text content blocks");
}
