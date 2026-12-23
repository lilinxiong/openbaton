import { batchedGrep, formatGrepOutput } from "./mcp-search.js";
import { snapshotRead, cancelledResult } from "./mcp-cache.js";
import { createToolTracker, type ReviewTelemetry } from "./tool-activity.js";
import { collectSchema, createToolBudget, grepArgs, line, mergeRequests, numberedLines, pathSchema,
  querySchema, symbolSchema } from "./mcp-collect.js";
import type { RiskToolBudget } from "../mr/reviewer/risk-contract.js";
import { execFile } from "node:child_process";
import type { TraceRecorder } from "../trace/index.js";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { promisify } from "node:util";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

interface BatchChild {
  id: string;
  input: Record<string, unknown>;
  limit: number;
  record?: () => void;
}

interface Snapshot {
  repoDir: string;
  canonicalUrl?: string;
  headSha: string;
  baseSha: string;
  signal: AbortSignal;
  telemetry?: ReviewTelemetry;
  riskToolBudget?: RiskToolBudget;
  allowedTools?: readonly string[];
  searchPaths?: readonly string[];
  evidence?: { record(tool: string, input: unknown, text: string): void };
}

const tools = ["list_files", "read_file", "get_diff", "search_code", "find_references", "find_definition", "get_history"];
const git = promisify(execFile);
const optionalPath = { path: pathSchema.optional() };
const failure = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] });
const annotations = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };

function snapshotServer({ repoDir, headSha, baseSha, signal, allowedTools, canonicalUrl, searchPaths, evidence }: Snapshot, track: ReturnType<typeof createToolTracker>,
  request: { trace?: TraceRecorder; input?: unknown }, budget?: ReturnType<typeof createToolBudget>) {
  const server = new McpServer({ name: "review", version: "1.0.0" });
  async function run(index: number, args: string[], cancelled: AbortSignal, range?: [number, number],
    batch?: BatchChild) {
    const { trace } = request;
    const input = batch?.input ?? request.input;
    if (!batch && budget && !budget.reserve(1)) return failure(budget.refusal(1));
    const name = tools[index];
    const metadata: { batchSize?: number; cache?: "hit" | "miss" | "joined" } = {};
    let record: (() => void) | undefined;
    const read = async () => {
      const timeout = AbortSignal.timeout(8000);
      const result = await snapshotRead(
        JSON.stringify([canonicalUrl, repoDir, baseSha, headSha, name, args]),
        AbortSignal.any([signal, cancelled, timeout]),
        abort => execute(args, abort, metadata), metadata,
      );
      if (result.isError) {
        if (timeout.aborted && args[0] === "grep") {
          const hint = searchPaths?.length ? " Suggested paths: " + JSON.stringify(searchPaths) : "";
          return { isError: true, content: [{ type: "text" as const, text:
            "Search timed out. Results are unknown. Retry with a narrower file or directory path." + hint }] };
        }
        return result;
      }
      // Cache the committed blob once, but expose only this caller's slice.
      let text = result.content[0].text;
      if (range) text = text.split("\n").slice(range[0] - 1, range[1]).join("\n");
      if (evidence && !result.truncated && (!budget || text.length <= 24000)) {
        const source = text;
        record = () => {
          if (!signal.aborted && !cancelled.aborted) evidence.record(name, input, source);
        };
      }
      if (batch && range) text = numberedLines(text, range[0], batch.limit);
      if (text.length > 24000 || result.truncated) {
        const hint = args[0] === "grep" ? " Narrow the query or path."
          : range ? " Request a narrower line range." : " Use a more specific path.";
        text = text.slice(0, 24000) + "\n[truncated]" + hint;
      }
      return { isError: false, content: [{ type: "text" as const, text: text || "(empty)" }] };
    };
    const invoke = () => track(name, async () => {
      const result = await read();
      if (batch) {
        batch.record = record;
        return result;
      }
      const raw = result.content[0].text;
      const text = budget ? budget.consume(raw) : raw;
      if (!text && budget) return failure(budget.refusal(1));
      if (text === raw) record?.();
      return { ...result, content: [{ type: "text" as const, text }] };
    });
    if (!trace?.id) return invoke();
    // SDK events measure the model's tool round trip. Record the actual local
    // execution separately, including calls that never make it back to the SDK.
    const id = randomUUID();
    trace.event("mcp.start", { id, name, ...(batch && { parentId: batch.id }), arguments: input });
    try {
      const result = await invoke();
      trace.event("mcp.end", { id, name, ...metadata, failed: Boolean(result.isError), result: result.content });
      return result;
    } catch (error) {
      trace.event("mcp.end", { id, name, failed: true, error: String(error) });
      throw error;
    }
  }
  async function gitOutput(args: string[], signal: AbortSignal) {
    signal.throwIfAborted();
    const result = await git("git", [
      "--no-replace-objects", "--literal-pathspecs", "-c", "core.quotePath=false", ...args,
    ], {
      cwd: repoDir, signal, maxBuffer: 1024 * 1024, encoding: "utf8",
      // Keep Git -w and the combined result filter on identical ASCII word boundaries.
      env: { PATH: process.env.PATH, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
    });
    return result.stdout;
  }
  async function execute(args: string[], abort: AbortSignal, metadata: { batchSize?: number }) {
    let output: string | undefined;
    let truncated = false;
    try {
      if (args[0] === "grep" && args.at(-1) === "--" && args.at(-5) === "-F") {
        const flags = args.slice(0, -4);
        const group = JSON.stringify([canonicalUrl, repoDir, baseSha, headSha, flags]);
        output = await batchedGrep(group, args.at(-3)!, abort, flags.includes("-w"), async (queries, signal) => {
          metadata.batchSize = queries.length;
          try {
            return await gitOutput([...flags, "-z", ...queries.flatMap(query => ["-e", query]), headSha, "--"], signal);
          } catch (error) {
            if (error.code === 1 && !error.stderr) return "";
            throw error;
          }
        });
      }
      if (output === undefined) {
        output = args[0] === "grep"
          ? formatGrepOutput(await gitOutput(["grep", "-z", ...args.slice(1)], abort), false)
          : await gitOutput(args, abort);
      }
    } catch (error) {
      if (args[0] === "grep" && error.code === 1 && !error.stderr) output = "";
      else if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && error.stdout) {
        output = args[0] === "grep" ? formatGrepOutput(error.stdout, true) : error.stdout;
        truncated = true;
      } else {
        if (abort.aborted) return cancelledResult();
        return { isError: true, content: [{ type: "text" as const, text: "Unable to read the requested Git snapshot or path." }] };
      }
    }
    if (output.includes("\0")) return { isError: true, content: [{ type: "text" as const, text: "Binary file omitted." }] };
    if (args[0] === "grep") output = output.replace(new RegExp("^" + headSha + ":", "gm"), "");
    return { truncated, content: [{ type: "text" as const, text: output }] };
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
    description: "Search for a literal string in pinned head text files, prefer a file or module path. Omitting path scans the whole repository.",
    inputSchema: { query: querySchema, ...optionalPath }, annotations,
  }, ({ query, path }, extra) => run(3, grepArgs(headSha, "search_code", query, path), extra.signal));
  const symbolInput = { ...optionalPath, symbol: symbolSchema };
  if (!allowedTools || allowedTools.includes(tools[4])) server.registerTool(tools[4], {
    description: "Find whole-word occurrences of an identifier in pinned head text files. Prefer a file or module path to a full repository scan.",
    inputSchema: symbolInput, annotations,
  }, ({ symbol, path }, extra) => run(4, grepArgs(headSha, "find_references", symbol, path), extra.signal));

  if (!allowedTools || allowedTools.includes(tools[5])) server.registerTool(tools[5], {
    description: "Find likely identifier declarations in pinned head files using common declaration keywords. Prefer a file or module path to a full repository scan.",
    inputSchema: symbolInput, annotations,
  }, ({ symbol, path }, extra) => run(5, grepArgs(headSha, "find_definition", symbol, path), extra.signal));

  if (!allowedTools || allowedTools.includes(tools[6])) server.registerTool(tools[6], {
    description: "List the last ten commits affecting a literal path through the pinned head.",
    inputSchema: { path: pathSchema }, annotations,
  }, ({ path }, extra) => run(6, ["log", "--no-color", "--no-show-signature", "--format=%h %s", "-10",
    headSha, "--", path], extra.signal));
  if (budget && (!allowedTools || allowedTools.includes("collect_evidence"))) server.registerTool("collect_evidence", {
    description: "Batch 1–8 pinned-head searches, symbol lookups and inclusive reads (1–200 lines each). " +
      "Prefer 10–40 lines per read, endLine <= startLine + 199. Duplicate searches and overlapping or adjacent reads are merged. " +
      "Reads return a path header then line:text. Searches return path:line:text.",
    inputSchema: collectSchema, annotations,
  }, async ({ requests }, extra) => {
    const jobs = mergeRequests(requests);
    if (allowedTools && jobs.some(job => !allowedTools.includes(job.tool))) return failure("Tool not enabled.");
    if (!budget.reserve(jobs.length)) return failure(budget.refusal(jobs.length));
    const id = randomUUID();
    const limit = Math.floor(24000 / jobs.length) - 1;
    const { trace } = request;
    trace?.event("mcp.start", { id, name: "collect_evidence", arguments: request.input, subcalls: jobs.length });
    const results = await Promise.all(jobs.map(async job => {
      const { tool, ...input } = job;
      const batch: BatchChild = { id, input, limit };
      const result = job.tool === "read_file"
        ? await run(1, ["cat-file", "blob", headSha + ":" + job.path], extra.signal, [job.startLine, job.endLine], batch)
        : await run(tools.indexOf(tool), grepArgs(headSha, job.tool,
          "query" in job ? job.query : job.symbol, job.path), extra.signal, undefined, batch);
      const section = JSON.stringify(job) + "\n" + (result.isError ? "ERROR: " : "") + result.content[0].text;
      return { failed: !!result.isError, section, record: batch.record };
    }));
    // Divide the remaining output fairly between operations, including separators.
    // Only share complete sections actually delivered to the model.
    const available = budget.remaining;
    const size = Math.floor(available / jobs.length);
    const text = results.map(({ section, record }, index) => {
      const full = (index ? "\n" : "") + section;
      const exposed = budget.consume(full, size + (index < available % jobs.length ? 1 : 0));
      if (exposed === full) record?.();
      return exposed;
    }).join("");
    const failed = !text || results.every(item => item.failed);
    trace?.event("mcp.end", { id, name: "collect_evidence", failed, subcalls: jobs.length, chars: text.length });
    return text ? { isError: failed, content: [{ type: "text" as const, text }] } : failure(budget.refusal(jobs.length));
  });
  return server;
}

function pathArgs(path?: string) {
  return path ? [path] : [];
}

// A loopback URL alone does not identify a tools-only server owned by this process.
const activeServers = new WeakMap<string[], { url: string; token: string }>();

export function isActiveReviewMcp(mcp: { tools: string[]; url: string; token: string }) {
  const active = activeServers.get(mcp.tools);
  return !!active && active.url === mcp.url && active.token === mcp.token;
}

export async function startReviewMcp(options: Snapshot) {
  // Without a stable MR identity, reuse results only within this service.
  const snapshot = { ...options, canonicalUrl: options.canonicalUrl || randomUUID() };
  const { signal } = snapshot;
  signal.throwIfAborted();
  if (![snapshot.headSha, snapshot.baseSha].every(sha => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(sha))) {
    throw new Error("Review MCP requires full Git object IDs");
  }
  const token = randomBytes(32).toString("hex");
  const budget = snapshot.riskToolBudget && createToolBudget(snapshot.riskToolBudget);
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
    const server = snapshotServer({ ...snapshot, signal: AbortSignal.any([shutdown.signal, disconnected.signal]) }, track, request, budget);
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
  const url = "http://" + host + "/mcp";
  const enabled = [...tools, ...(budget ? ["collect_evidence"] : [])].filter(name => !snapshot.allowedTools || snapshot.allowedTools.includes(name));
  activeServers.set(enabled, { url, token });
  let closing: Promise<void> | undefined;
  function close() {
    return closing ??= new Promise<void>((resolve) => {
      activeServers.delete(enabled);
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
  return { setTrace, url, token, tools: enabled, close };
}
