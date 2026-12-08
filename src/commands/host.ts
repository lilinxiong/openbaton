import type { WritableLike } from "../types.js";
import { parseFlags } from "../lib/args.js";
import { detectInvokingHosts, parseHostId, resolveRuntimeHost, type HostId } from "../lib/hosts.js";

interface HostCommandOptions {
  cwd: string;
  stdout: WritableLike;
  env?: NodeJS.ProcessEnv;
}

export function runHost(args: string[], { cwd, stdout, env = process.env }: HostCommandOptions): number {
  const sub = args[0] || "detect";
  const flags = parseFlags(args.slice(1), [], ["json"]);
  const json = Boolean(flags.json);

  if (sub !== "detect") throw new Error("usage: baton host detect [--json]");

  const matches = detectInvokingHosts(env);
  const fromEnv = String(env.BATON_HOST || "").trim();
  const invoking = fromEnv
    ? parseHostId(fromEnv, env)
    : matches.length === 1
      ? matches[0]
      : null;

  let resolved: HostId | null = null;
  let source: "baton_host_env" | "runtime_signal" | null = null;
  try {
    resolved = resolveRuntimeHost({ cwd, env });
    source = fromEnv ? "baton_host_env" : "runtime_signal";
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!message.startsWith("HOST_REQUIRED")) throw error;
  }

  const payload = {
    invoking,
    matches,
    resolved,
    source,
  };

  if (json) stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else {
    const resolvedLabel = payload.resolved || "(none)";
    const sourceLabel = payload.source ? ` (${payload.source})` : "";
    stdout.write(`invoking: ${payload.invoking || "(none)"}\nresolved: ${resolvedLabel}${sourceLabel}\n`);
  }
  return 0;
}
