import fs from "node:fs";
import { one, parseFlags } from "../lib/args.js";
import { exportTrace, listTraces } from "../lib/trace-export.js";
import type { WritableLike } from "../types.js";

export function runTrace(args: string[], options: { env: NodeJS.ProcessEnv; stdout: WritableLike }): number {
  const [command, ...rest] = args;
  if (command === "list") {
    const flags = parseFlags(rest, [], ["json"]);
    const traces = listTraces(options.env);
    options.stdout.write(flags.json
      ? `${JSON.stringify(traces, null, 2)}\n`
      : `${traces.map(trace => `${trace.id} ${new Date(trace.startedAt).toISOString()} ${trace.runtime} ${trace.model} ${trace.status}`).join("\n")}${traces.length ? "\n" : "No traces found.\n"}`);
    return 0;
  }
  if (command === "export") {
    const [id, ...exportArgs] = rest;
    if (!id) throw new Error("Usage: baton trace export ID [--format jsonl|perfetto] [--output FILE]");
    const flags = parseFlags(exportArgs, ["format", "output"]);
    const format = one(flags, "format") ?? "jsonl";
    if (format !== "jsonl" && format !== "perfetto") throw new Error("--format must be jsonl or perfetto");
    const output = exportTrace(id, format, options.env);
    const outputFile = one(flags, "output");
    if (outputFile) fs.writeFileSync(outputFile, output, { mode: 0o600, flag: "wx" });
    else options.stdout.write(output);
    return 0;
  }
  throw new Error("Usage: baton trace list [--json] | baton trace export ID [--format jsonl|perfetto] [--output FILE]");
}
