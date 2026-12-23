import { z } from "zod";
import type { RiskToolBudget } from "../mr/reviewer/risk-contract.js";
import { validSnapshotPath } from "./snapshot.js";

export const pathSchema = z.string().min(1).max(1024).refine(validSnapshotPath,
  "Use a literal repository-relative path without dot segments");
export const line = z.number().int().min(1).max(1_000_000);
export const querySchema = z.string().min(1).max(256).regex(/^[^\x00\r\n]+$/);
export const symbolSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const path = pathSchema.optional();

const operation = z.discriminatedUnion("tool", [
  z.strictObject({ tool: z.literal("read_file"), path: pathSchema, startLine: line, endLine: line }),
  z.strictObject({ tool: z.literal("search_code"), query: querySchema, path }),
  z.strictObject({ tool: z.literal("find_definition"), symbol: symbolSchema, path }),
  z.strictObject({ tool: z.literal("find_references"), symbol: symbolSchema, path }),
]).refine(item => item.tool !== "read_file" ||
  (item.endLine >= item.startLine && item.endLine - item.startLine < 200), "Request 1–200 inclusive lines (startLine <= endLine <= startLine + 199). Prefer 10–40 lines around the target.");
export const collectSchema = { requests: z.array(operation).min(1).max(8) };
type Operation = z.infer<typeof operation>;

export function mergeRequests(requests: Operation[]) {
  const reads = requests.filter(item => item.tool === "read_file")
    .sort((a, b) => a.path.localeCompare(b.path) || a.startLine - b.startLine);
  const merged: typeof reads = [];
  for (const item of reads) {
    const previous = merged.at(-1);
    if (previous?.path === item.path && item.startLine <= previous.endLine + 1) {
      previous.endLine = Math.max(previous.endLine, item.endLine);
    } else merged.push({ ...item });
  }
  const queries = new Map<string, Operation>();
  for (const item of requests) if (item.tool !== "read_file") queries.set(JSON.stringify(item), item);
  return [...queries.values(), ...merged];
}

export function grepArgs(head: string, tool: "search_code" | "find_definition" | "find_references",
  value: string, path?: string) {
  const definition = tool === "find_definition";
  const pattern = definition
    ? "(^|[^[:alnum:]_])(class|struct|type|interface|enum|def|func|function|fun|fn|let|var|val|const|object|trait)[[:space:]]+" +
      value + "([^[:alnum:]_]|$)" : value;
  return ["grep", "--no-textconv", "--no-color", "-n", "-I", ...(tool === "find_references" ? ["-w"] : []),
    definition ? "-E" : "-F", "-e", pattern, head, "--", ...(path ? [path] : [])];
}

// A new MCP transport is created per HTTP request. Keep this ledger on the
// task's service, reserving calls synchronously before dispatching any work.
export function createToolBudget({ maxCalls, maxChars }: RiskToolBudget) {
  if (![maxCalls, maxChars].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error("Invalid review tool budget");
  return {
    reserve(count: number) {
      if (count > maxCalls || !maxChars) return false;
      maxCalls -= count;
      return true;
    },
    refusal(count: number) {
      const remaining = `Remaining calls: ${maxCalls}. Remaining result characters: ${maxChars}.`;
      if (!maxChars || !maxCalls) {
        return `Tool budget exhausted. ${remaining} Stop tool calls and answer now. Use needs_verification for unresolved items.`;
      }
      return `Tool budget insufficient for ${count} calls. ${remaining} Request fewer operations only if essential.`;
    },
    get remaining() { return Math.min(maxChars, 24000); },
    consume(text: string, limit = 24000) {
      const size = Math.min(limit, maxChars);
      const exhausted = "\n[0 result characters left. Answer now.]\n[truncated]";
      const suffix = size === maxChars && size >= exhausted.length ? exhausted : "\n[truncated]";
      const output = text.length <= size ? text :
        text.slice(0, Math.max(0, size - suffix.length)) + suffix.slice(0, size);
      maxChars -= output.length;
      return output;
    },
  };
}

export function numberedLines(text: string, first: number, limit: number) {
  let result = "";
  if (!text) return "(empty)";
  for (const [index, row] of text.split("\n").entries()) {
    if (index) result += "\n";
    result += (first + index) + ":" + row;
    if (result.length > limit) break;
  }
  return result;
}
