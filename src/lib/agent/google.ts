import { createAgentActivity } from "./activity.js";
import { Gemini, InMemoryRunner, LlmAgent, McpToolset, StreamingMode, isFinalResponse, setLogger } from "@google/adk";
import type { AgentRequest, AgentRunner } from "./types.js";

// ADK logs to stdout by default, which corrupts CLI JSON output.
setLogger(null);

// Keep gateway paths and explicit API versions local to this invocation.
class ReviewGemini extends Gemini {
  private readonly endpoint: string;

  constructor(request: AgentRequest) {
    super({
      model: request.model,
      apiKey: request.apiKey,
      vertexai: false,
      useInteractionsApi: false,
      headers: request.authMode === "bearer"
        ? { Authorization: `Bearer ${request.apiKey}`, "x-goog-api-key": "" }
        : undefined,
    });
    this.endpoint = request.baseUrl.replace(/\/+$/, "");
  }

  protected override getHttpOptions() {
    const baseUrl = this.endpoint;
    return {
      ...super.getHttpOptions(),
      baseUrl,
      apiVersion: /\/v\d+(?:alpha|beta)?\d*$/.test(baseUrl) ? "" : "v1beta",
    };
  }
}

export const runGoogle: AgentRunner = async (request) => {
  const reportPhase = createAgentActivity(request);
  const { signal, mcp, maxTurns } = request;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let hasUsage = false;
  signal.throwIfAborted();
  if (maxTurns !== undefined && (!Number.isSafeInteger(maxTurns) || maxTurns < 1)) throw new Error("Invalid Google agent turn limit");
  if (!request.apiKey.trim()) throw new Error("Google agent requires an API key");

  // ADK treats an empty filter as unrestricted. Only attach the review server
  // when the caller provided an explicit list of read-only tools.
  const tools = mcp?.tools.length ? [new McpToolset({
    connectionParams: {
      type: "StreamableHTTPConnectionParams",
      url: mcp.url,
      transportOptions: {
        requestInit: { headers: { Authorization: `Bearer ${mcp.token}` } },
        fetch: (url, init) => fetch(url, {
          ...init,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        }),
      },
    },
    toolFilter: [...mcp.tools],
  })] : [];

  const agent = new LlmAgent({
    name: "review",
    model: new ReviewGemini(request),
    instruction: () => request.system,
    tools,
  });
  const runner = new InMemoryRunner({ agent, appName: "openbaton" });
  try {
    const session = await runner.sessionService.createSession({ appName: runner.appName, userId: "local" });
    request.trace?.event("thread.start", { id: session.id });
    request.trace?.event("turn.start", {});
    let result = "";
    for await (const event of runner.runAsync({
      userId: session.userId,
      sessionId: session.id,
      newMessage: { role: "user", parts: [{ text: request.prompt }] },
      // ADK defaults to 500 calls when omitted. Zero disables that cap.
      runConfig: { maxLlmCalls: maxTurns ?? 0, ...(request.onTextDelta ? { streamingMode: StreamingMode.SSE } : {}) },
      abortSignal: signal,
    })) {
      signal.throwIfAborted();
      if (event.usageMetadata) {
        request.trace?.event("usage", { ...event.usageMetadata });
        if (!event.partial && event.usageMetadata.candidatesTokenCount !== undefined) {
          const thoughts = event.usageMetadata.thoughtsTokenCount ?? 0;
          outputTokens += event.usageMetadata.candidatesTokenCount + thoughts;
          reasoningTokens += thoughts;
          hasUsage = true;
        }
      }
      if (event.author === agent.name) {
        for (const part of event.content?.parts ?? []) {
          if (part.thought) reportPhase("reasoning");
          else if (part.text) reportPhase("generating");
        }
      }
      if (!event.partial) {
        for (const part of event.content?.parts ?? []) {
          if (event.author === agent.name && !part.thought && part.text) {
            request.trace?.event("text.complete", { id: event.id, text: part.text });
          }
          if (part.functionCall) {
            const call = part.functionCall;
            request.trace?.event("tool.start", { id: call.id, name: call.name, arguments: call.args });
          }
          if (part.functionResponse) {
            const response = part.functionResponse;
            request.trace?.event("tool.end", { id: response.id, name: response.name, result: response.response });
          }
        }
      }
      if (event.errorCode || event.errorMessage) {
        request.trace?.event("sdk.error", { code: event.errorCode, error: event.errorMessage });
        throw new Error(`Google agent failed (${event.errorCode ?? "unknown"})`);
      }
      if (event.content?.parts?.some(part => part.text || part.functionCall || part.functionResponse)) {
        request.onActivity?.();
      }
      if (event.author === agent.name && event.partial) {
        for (const part of event.content?.parts ?? []) {
          if (!part.thought && part.text) {
            request.trace?.event("text.delta", { id: event.id, text: part.text });
            request.onTextDelta?.(part.text);
          }
        }
      }
      if (event.author === agent.name && !event.partial) request.onTextBlockEnd?.();
      if (event.author !== agent.name || event.partial || !isFinalResponse(event)) continue;
      result = event.content?.parts?.filter(part => !part.thought).map(part => part.text ?? "").join("") ?? "";
    }
    signal.throwIfAborted();
    if (!result.trim()) throw new Error("Google agent returned an empty response");
    if (hasUsage) request.onOutputUsage?.(outputTokens, reasoningTokens);
    request.trace?.event("turn.end", { status: "completed" });
    request.onText?.(result);
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    await runner.close();
  }
};
