import {
  applyProxyEnv,
  hasProxyUrlFields,
  type EffectiveProxy,
} from "../../proxy.js";
import { isRecord } from "../../../types.js";
import type { MrApiEngineProtocol } from "../types.js";
import {
  makeAbortError,
  resolveEffectiveIdleTimeoutMs,
  resolveEffectiveTotalTimeoutMs,
  stripMrAuthEnv,
} from "./env-proxy.js";
import { extractApiResponseText, stripLeadingSseComments } from "./extractors.js";
import { createIsolatedFetch } from "./isolated-fetch.js";
import { postJsonViaCurl } from "./http.js";
import type { InvokeReviewEngineOptions } from "./types.js";

export interface AttemptFailureState {
  httpFailure?: { status: number; text: string };
}

export function stripAdditionalPropertiesForGemini(schema: unknown): unknown {
  if (Array.isArray(schema)) {
    return schema.map(stripAdditionalPropertiesForGemini);
  }
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "additionalProperties") continue;
    out[key] = stripAdditionalPropertiesForGemini(value);
  }
  return out;
}

function normalizeHeadersRecord(headers: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!headers) return out;
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      out[key] = value;
    });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const [key, value] of headers) {
      out[key] = value;
    }
    return out;
  }
  for (const [key, value] of Object.entries(headers)) {
    if (value !== undefined) {
      out[key] = String(value);
    }
  }
  return out;
}

function normalizeOutgoingBody(
  protocol: MrApiEngineProtocol,
  rawBody: BodyInit | null | undefined,
): string | undefined {
  if (typeof rawBody !== "string") return undefined;
  if (protocol !== "gemini") return rawBody;
  try {
    const parsed = JSON.parse(rawBody) as unknown;
    if (!isRecord(parsed) || !isRecord(parsed.generationConfig)) return rawBody;
    if (!("responseJsonSchema" in parsed.generationConfig)) return rawBody;
    const genCfg: Record<string, unknown> = { ...parsed.generationConfig };
    genCfg.responseSchema = stripAdditionalPropertiesForGemini(genCfg.responseJsonSchema);
    delete genCfg.responseJsonSchema;
    return JSON.stringify({ ...parsed, generationConfig: genCfg });
  } catch {
    return rawBody;
  }
}

function normalizeAnthropicJsonResponse(bodyText: string): string {
  try {
    const parsed = JSON.parse(bodyText) as unknown;
    if (!isRecord(parsed) || !Array.isArray(parsed.content)) return bodyText;
    if (parsed.type === "message" && isRecord(parsed.usage)) return bodyText;
    return JSON.stringify({
      type: "message",
      usage: { input_tokens: 0, output_tokens: 0 },
      ...parsed,
    });
  } catch {
    return bodyText;
  }
}

function buildSynthesizedSseBody(
  protocol: MrApiEngineProtocol,
  model: string,
  text: string,
  rawResponse: string,
): string {
  if (protocol === "openai-compatible") {
    // Some compatible providers reply to streamed requests with a single JSON completion.
    const usage = JSON.parse(rawResponse).usage;
    return `data: ${JSON.stringify({ usage: isRecord(usage) ? usage : undefined, choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`;
  }
  if (protocol === "gemini") {
    return `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP" }] })}\n\n`;
  }
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_synth",
        type: "message",
        role: "assistant",
        content: [],
        model,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    })}`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    })}`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    })}`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 0 },
    })}`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}`,
    "",
  ].join("\n\n");
}

/**
 * Create a Vercel AI SDK `fetch` adapter that preserves custom `fetchOverride` / `globalThis.fetch`,
 * global-proxy `curl` transport, idle/total timeouts, and test mock payload compatibility.
 */
export function createSdkFetch(params: {
  protocol: MrApiEngineProtocol;
  model: string;
  wantsStream: boolean;
  effectiveProxy: EffectiveProxy | null;
  baseEnv: NodeJS.ProcessEnv;
  timeoutMs: number;
  disableTimeouts?: boolean;
  idleTimeoutMs?: number;
  totalTimeoutMs?: number;
  externalSignal?: AbortSignal;
  fetchOverride?: InvokeReviewEngineOptions["fetchOverride"];
  attemptState: AttemptFailureState;
  onActivity?: () => void;
}): typeof fetch {
  const {
    protocol,
    model,
    wantsStream,
    effectiveProxy,
    baseEnv,
    timeoutMs,
    disableTimeouts,
    idleTimeoutMs: explicitIdleMs,
    totalTimeoutMs: explicitTotalMs,
    externalSignal,
    fetchOverride,
    attemptState,
    onActivity,
  } = params;

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // SSE keep-alive comments and ping/control records do not count as model activity.
    let activityBuffer = "";
    const reportActivity = (chunk: string) => {
      if (!onActivity) return;
      activityBuffer += chunk;
      const lines = activityBuffer.split(/\r?\n/);
      activityBuffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (!data || data === "[DONE]") continue;
        try {
          const event = JSON.parse(data);
          if (/^(ping|keepalive|message_start|message_stop|content_block_stop|response.created|response.in_progress)$/i.test(event.type ?? "")) continue;
          if (event.choices && !event.choices.some(choice =>
            choice.delta?.content || choice.delta?.reasoning_content || choice.delta?.tool_calls?.length)) continue;
          if (event.type === "content_block_delta" && !event.delta?.text && !event.delta?.thinking && !event.delta?.partial_json) continue;
          onActivity();
        } catch {
          // Ignore partial or malformed event records.
        }
      }
    };
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = normalizeHeadersRecord(init?.headers);
    const body = normalizeOutgoingBody(protocol, init?.body);

    const processBufferedSuccess = (status: number, text: string, respHeaders?: Headers): Response => {
      const contentType = (respHeaders?.get("content-type") ?? "").toLowerCase();
      const cleaned = stripLeadingSseComments(text);
      if (!cleaned.trim()) {
        throw new Error(
          `Engine "${model}" (${protocol}) returned empty response body after keep-alive comments`,
        );
      }
      if (wantsStream) {
        if (
          contentType.includes("text/event-stream") ||
          /^(?:data|event|id|retry):/.test(cleaned)
        ) {
          return new Response(cleaned, {
            status,
            headers: { "Content-Type": "text/event-stream" },
          });
        }
        const extracted = extractApiResponseText(protocol, cleaned);
        return new Response(buildSynthesizedSseBody(protocol, model, extracted, cleaned), {
          status,
          headers: { "Content-Type": "text/event-stream" },
        });
      }
      const finalBody = protocol === "anthropic" ? normalizeAnthropicJsonResponse(cleaned) : cleaned;
      return new Response(finalBody, {
        status,
        headers: respHeaders ?? { "Content-Type": "application/json" },
      });
    };

    if (
      !fetchOverride &&
      effectiveProxy &&
      effectiveProxy.source === "global" &&
      hasProxyUrlFields(effectiveProxy)
    ) {
      const proxyEnv = applyProxyEnv(stripMrAuthEnv(baseEnv), effectiveProxy);
      const res = await postJsonViaCurl({
        method: (init?.method as "GET" | "POST" | undefined) ?? "POST",
        url,
        headers,
        ...(body !== undefined ? { body } : {}),
        env: proxyEnv,
        timeoutMs,
        noBuffer: wantsStream,
        onRawChunk: onActivity ? reportActivity : undefined,
        disableTimeouts,
        idleTimeoutMs: explicitIdleMs,
        totalTimeoutMs: explicitTotalMs,
        signal: externalSignal ?? init?.signal ?? undefined,
      });
      if (res.status < 200 || res.status >= 300) {
        attemptState.httpFailure = { status: res.status, text: res.text };
        return new Response(res.text, { status: res.status });
      }
      return processBufferedSuccess(res.status, res.text);
    }

    const doFetch = fetchOverride ?? (effectiveProxy && effectiveProxy.source !== "global"
      ? createIsolatedFetch(effectiveProxy) : disableTimeouts ? createIsolatedFetch({ source: "direct" }) : globalThis.fetch);
    const controller = new AbortController();
    const idleTimeoutMs = resolveEffectiveIdleTimeoutMs(timeoutMs, explicitIdleMs);
    const totalTimeoutMs = resolveEffectiveTotalTimeoutMs(timeoutMs, explicitTotalMs, explicitIdleMs);
    let timedOutMessage: string | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (idleTimer) clearTimeout(idleTimer);
      clearTimeout(totalTimer);
      if (externalSignal) externalSignal.removeEventListener("abort", onSignalAbort);
      if (init?.signal && init.signal !== externalSignal) {
        init.signal.removeEventListener("abort", onInitAbort);
      }
    };

    const resetIdle = () => {
      if (disableTimeouts) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOutMessage = `API request timed out after ${idleTimeoutMs}ms`;
        controller.abort(new Error(timedOutMessage));
      }, idleTimeoutMs);
    };

    const onSignalAbort = () => controller.abort(externalSignal?.reason);
    const onInitAbort = () => controller.abort(init?.signal?.reason);

    if (externalSignal?.aborted) {
      throw makeAbortError(externalSignal.reason);
    }
    if (init?.signal?.aborted) {
      throw makeAbortError(init?.signal?.reason);
    }

    resetIdle();
    const totalTimer = disableTimeouts ? undefined : setTimeout(() => {
      timedOutMessage = `API request timed out after ${totalTimeoutMs}ms`;
      controller.abort(new Error(timedOutMessage));
    }, totalTimeoutMs);

    externalSignal?.addEventListener("abort", onSignalAbort, { once: true });
    if (init?.signal && init.signal !== externalSignal) {
      init.signal.addEventListener("abort", onInitAbort, { once: true });
    }

    try {
      const response = await doFetch(url, {
        ...init,
        headers,
        ...(body !== undefined ? { body } : {}),
        signal: controller.signal,
      });
      resetIdle();

      if (!response.ok) {
        const errorText = await response.text();
        clearTimers();
        attemptState.httpFailure = { status: response.status, text: errorText };
        return new Response(errorText, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
      if (wantsStream && response.body && contentType.includes("text/event-stream")) {
        const reader = response.body.getReader();
        const stream = new ReadableStream<Uint8Array>({
          async pull(streamController) {
            try {
              if (controller.signal.aborted) {
                if (externalSignal?.aborted) {
                  throw makeAbortError(externalSignal.reason);
                }
                throw new Error(timedOutMessage ?? `API request timed out after ${idleTimeoutMs}ms`);
              }
              const { value, done } = await reader.read();
              if (done) {
                clearTimers();
                streamController.close();
                return;
              }
              resetIdle();
              if (value) {
                reportActivity(new TextDecoder().decode(value));
                streamController.enqueue(value);
              }
            } catch (err) {
              clearTimers();
              if (externalSignal?.aborted) {
                streamController.error(makeAbortError(externalSignal.reason));
              } else if (timedOutMessage) {
                streamController.error(new Error(timedOutMessage));
              } else {
                streamController.error(err);
              }
            }
          },
          cancel() {
            clearTimers();
            reader.cancel().catch(() => {});
          },
        });
        return new Response(stream, {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }

      const text = await response.text();
      if (/^(?:data:|event:|:)/.test(text.trimStart())) reportActivity(text);
      else if (text.trim()) onActivity?.();
      clearTimers();
      return processBufferedSuccess(response.status, text, response.headers);
    } catch (error) {
      clearTimers();
      if (externalSignal?.aborted) {
        throw makeAbortError(externalSignal.reason);
      }
      if (timedOutMessage) {
        throw new Error(timedOutMessage);
      }
      throw error;
    }
  }) as typeof fetch;
}
