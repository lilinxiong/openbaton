import { reviewRef } from "../../trace/review-title.js";
import { startTrace } from "../../trace/index.js";
import type { InvokeReviewEngineOptions } from "./types.js";

export function reviewTraceContext(options: InvokeReviewEngineOptions) {
  const { engine } = options;
  return {
    provider: engine && "providerId" in engine ? engine.providerId : undefined,
    reviewRef: reviewRef(options.canonicalUrl),
    reviewScope: options.reviewScope,
  };
}

export function startRequestTrace(options: InvokeReviewEngineOptions, api?: { model: string; apiKey: string }) {
  const { engine, secrets } = options;
  const credentials = api ? [api.apiKey] : [];
  if (secrets && typeof secrets === "object" && "engineApiKeys" in secrets) {
    credentials.push(...Object.values(secrets.engineApiKeys),
      ...Object.values(secrets.hostTokens ?? {}).map(record => record.token),
      ...Object.values(secrets.hostCookies ?? {}).flatMap(record => record.cookies.map(cookie => cookie.value)));
  }
  const trace = startTrace({
    ...reviewTraceContext(options),
    runtime: api ? "model" : "cli",
    engineId: engine.id, model: api?.model ?? engine.model,
    stage: options.reviewStage, callId: options.reviewCallId, parentTraceId: options.parentTraceId,
    system: options.systemPrompt, prompt: options.userPrompt,
  }, options.env, credentials);
  return trace.id ? trace : undefined;
}

// Plain-model text may include inline reasoning tags split across SSE chunks.
// Keep only a possible tag prefix and discard hidden content as it arrives.
export function visibleDeltaFilter() {
  const tags = ["<think", "<thinking", "<analysis", "<reasoning"];
  let tail = "";
  let closing = "";
  return (chunk: string) => {
    let text = tail + chunk;
    tail = "";
    let visible = "";
    while (text) {
      if (closing) {
        const end = text.search(new RegExp(closing, "i"));
        if (end < 0) {
          tail = text.slice(1 - closing.length);
          break;
        }
        text = text.slice(end + closing.length);
        closing = "";
        continue;
      }
      const start = /<(thinking|think|analysis|reasoning)\b(?=.)/is.exec(text);
      if (start) {
        visible += text.slice(0, start.index) + "[REDACTED]";
        closing = "</" + start[1].toLowerCase() + ">";
        text = text.slice(start.index + start[0].length);
        continue;
      }
      const last = text.lastIndexOf("<");
      if (last >= 0 && tags.some(tag => tag.startsWith(text.slice(last).toLowerCase()))) {
        tail = text.slice(last);
        text = text.slice(0, last);
      }
      visible += text;
      break;
    }
    return visible;
  };
}
