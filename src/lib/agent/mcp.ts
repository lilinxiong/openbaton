import { createToolTracker, type ReviewTelemetry } from "./tool-activity.js";
import { validSnapshotPath } from "./snapshot.js";
import { execFile } from "node:child_process";
import type { TraceRecorder } from "../trace/index.js";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

interface Snapshot {
  repoDir: string;
  headSha: string;
  baseSha: string;
  signal: AbortSignal;
  telemetry?: ReviewTelemetry;
  allowedTools?: readonly string[];
}

const tools = ["list_files", "read_file", "get_diff", "search_code", "find_references", "find_definition", "get_history"];
const git = promisify(execFile);
const pathSchema = z.string().min(1).max(1024).refine(validSnapshotPath,
  "Use a literal repository-relative path without dot segments");
const optionalPath = { path: pathSchema.optional() };
const line = z.number().int().min(1).max(1_000_000);
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

function snapshotServer({ repoDir, headSha, baseSha, signal, allowedTools }: Snapshot, track: ReturnType<typeof createToolTracker>,
  request: { trace?: TraceRecorder; input?: unknown }) {
  const server = new McpServer({ name: "review", version: "1.0.0" });
  async function run(index: number, args: string[], cancelled: AbortSignal, range?: [number, number]) {
    const { trace, input } = request;
    const name = tools[index];
    const invoke = () => track(name, () => execute(args, cancelled, range));
    if (!trace?.id) return invoke();
    // SDK events measure the model's tool round trip. Record the actual local
    // execution separately, including calls that never make it back to the SDK.
    const id = randomUUID();
    trace.event("mcp.start", { id, name, arguments: input });
    try {
      const result = await invoke();
      trace.event("mcp.end", { id, name, failed: Boolean(result.isError), result: result.content });
      return result;
    } catch (error) {
      trace.event("mcp.end", { id, name, failed: true, error: String(error) });
      throw error;
    }
  }
  async function execute(args: string[], cancelled: AbortSignal, range?: [number, number]) {
    const abort = AbortSignal.any([signal, cancelled, AbortSignal.timeout(8000)]);
    let output = "";
    let truncated = false;
    try {
      abort.throwIfAborted();
      const result = await git("git", [
        "--no-replace-objects", "--literal-pathspecs", "-c", "core.quotePath=false", ...args,
      ], {
        cwd: repoDir, signal: abort, maxBuffer: 1024 * 1024, encoding: "utf8",
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
      });
      output = result.stdout;
    } catch (error) {
      if (args[0] === "grep" && error.code === 1 && !error.stderr) output = "";
      else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.stdout) {
        output = error.stdout;
        truncated = true;
      } else {
        return { isError: true, content: [{ type: "text" as const, text: abort.aborted
          ? "Snapshot request cancelled or timed out." : "Unable to read the requested Git snapshot or path." }] };
      }
    }
    if (output.includes("\0")) return { isError: true, content: [{ type: "text" as const, text: "Binary file omitted." }] };
    if (range) output = output.split("\n").slice(range[0] - 1, range[1]).join("\n");
    if (output.length > 24000 || truncated) output = output.slice(0, 24000) + "\n[truncated]";
    return { content: [{ type: "text" as const, text: output || "(empty)" }] };
  }

  if (!allowedTools || allowedTools.includes(tools[0])) server.registerTool(tools[0], {
    description: "List tracked files recursively in the pinned head, optionally under a literal path.",
    inputSchema: optionalPath, annotations,
  }, ({ path }, extra) => run(0, ["ls-tree", "-r", "--name-only", headSha, "--", ...pathArgs(path)], extra.signal));

  if (!allowedTools || allowedTools.includes(tools[1])) server.registerTool(tools[1], {
    description: "Read text from the pinned head. Optional line numbers are one-based and inclusive.",
    inputSchema: { path: pathSchema, startLine: line.optional(), endLine: line.optional() }, annotations,
  }, ({ path, startLine, endLine }, extra) =>
    run(1, ["cat-file", "blob", headSha + ":" + path], extra.signal, [startLine ?? 1, endLine ?? 1_000_000]));

  if (!allowedTools || allowedTools.includes(tools[2])) server.registerTool(tools[2], {
    description: "Get the base-to-head patch, optionally for a literal path.",
    inputSchema: optionalPath, annotations,
  }, ({ path }, extra) => run(2, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
    baseSha, headSha, "--", ...pathArgs(path)], extra.signal));

  if (!allowedTools || allowedTools.includes(tools[3])) server.registerTool(tools[3], {
    description: "Search for a literal string in pinned head text files, optionally under a path.",
    inputSchema: { query: z.string().min(1).max(256).regex(/^[^\x00\r\n]+$/), ...optionalPath }, annotations,
  }, ({ query, path }, extra) => run(3, ["grep", "--no-textconv", "--no-color", "-n", "-I", "-F", "-e",
    query, headSha, "--", ...pathArgs(path)], extra.signal));
  const symbolInput = { symbol: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/) };
  if (!allowedTools || allowedTools.includes(tools[4])) server.registerTool(tools[4], {
    description: "Find whole-word occurrences of an identifier in pinned head text files.",
    inputSchema: symbolInput, annotations,
  }, ({ symbol }, extra) => run(4, ["grep", "--no-textconv", "--no-color", "-n", "-I", "-w", "-F",
    "-e", symbol, headSha, "--"], extra.signal));

  if (!allowedTools || allowedTools.includes(tools[5])) server.registerTool(tools[5], {
    description: "Find likely identifier declarations in pinned head files using common declaration keywords.",
    inputSchema: symbolInput, annotations,
  }, ({ symbol }, extra) => run(5, ["grep", "--no-textconv", "--no-color", "-n", "-I", "-E", "-e",
    "(^|[^[:alnum:]_])(class|struct|type|interface|enum|def|func|function|fun|fn|let|var|val|const|object|trait)[[:space:]]+" +
    symbol + "([^[:alnum:]_]|$)", headSha, "--"], extra.signal));

  if (!allowedTools || allowedTools.includes(tools[6])) server.registerTool(tools[6], {
    description: "List the last ten commits affecting a literal path through the pinned head.",
    inputSchema: { path: pathSchema }, annotations,
  }, ({ path }, extra) => run(6, ["log", "--no-color", "--no-show-signature", "--format=%h %s", "-10",
    headSha, "--", path], extra.signal));
  return server;
}

function pathArgs(path?: string) {
  return path ? [path] : [];
}

export async function startReviewMcp(options: Snapshot) {
  const snapshot = { ...options };
  const { signal } = snapshot;
  signal.throwIfAborted();
  if (![snapshot.headSha, snapshot.baseSha].every(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha))) {
    throw new Error("Review MCP requires full Git object IDs");
  }
  const token = randomBytes(32).toString("hex");
  const track = createToolTracker(snapshot.telemetry);
  const shutdown = new AbortController();
  let host: string;
  let trace: TraceRecorder | undefined;
  function setTrace(recorder: TraceRecorder) { trace = recorder; }
  const http = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, async (req, res) => {
    if (req.url !== "/mcp" || req.headers.host !== host || req.headers.origin) return res.writeHead(403).end();
    if (req.headers.authorization !== "Bearer " + token) return res.writeHead(401).end();
    if (req.method !== "POST") return res.writeHead(405, { Allow: "POST" }).end();
    const disconnected = new AbortController();
    const request: { trace?: TraceRecorder; input?: unknown } = { trace };
    const server = snapshotServer({ ...snapshot, signal: AbortSignal.any([shutdown.signal, disconnected.signal]) }, track, request);
    res.once("close", () => {
      disconnected.abort();
      void server.close().catch(() => {});
    });
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65536) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (!body || typeof body !== "object" || Array.isArray(body)) return res.writeHead(400).end();
      if (body.method === "tools/call") request.input = body.params?.arguments;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  http.maxConnections = 16;
  http.setTimeout(15000);
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", resolve);
  });
  const address = http.address();
  if (!address || typeof address === "string") {
    http.close();
    throw new Error("Review MCP failed to bind");
  }
  host = "127.0.0.1:" + address.port;
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= new Promise<void>((resolve) => {
      signal.removeEventListener("abort", close);
      shutdown.abort();
      http.close(() => resolve());
      http.closeAllConnections();
    });
  }
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    await close();
    signal.throwIfAborted();
  }
  return { setTrace, url: "http://" + host + "/mcp", token, tools: tools.filter(name => !snapshot.allowedTools || snapshot.allowedTools.includes(name)), close };
}
