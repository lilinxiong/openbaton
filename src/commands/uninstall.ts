import { one, parseFlags } from "../lib/args.js";
import { hostIds, resolveRuntimeHost, type HostId } from "../lib/hosts.js";
import {
  applyUninstallPlan,
  buildUninstallPlan,
  type UninstallPlan,
} from "../lib/uninstall.js";
import type { WritableLike } from "../types.js";

export interface UninstallCommandOptions {
  cwd: string;
  stdout: WritableLike;
  stderr?: WritableLike;
  interactive?: boolean;
  env?: NodeJS.ProcessEnv;
}

function print(
  stdout: WritableLike,
  plan: UninstallPlan,
  json: boolean,
  applied: boolean,
): void {
  if (json) {
    stdout.write(`${JSON.stringify({ ...plan, applied }, null, 2)}\n`);
    return;
  }
  stdout.write(
    `Baton uninstall ${applied ? "applied" : "plan"}${plan.clean ? " (clean)" : ""}:\n`,
  );
  for (const target of plan.targets)
    stdout.write(
      `  ${target.action.padEnd(14)} ${target.path} (${target.reason})\n`,
    );
}
export async function runUninstall(
  args: string[],
  options: UninstallCommandOptions,
): Promise<number> {
  const flags = parseFlags(args, ["host"], ["clean", "dry-run", "json"], {
    argumentLabel: "unknown uninstall argument",
  });
  const env = options.env || process.env;
  const clean = Boolean(flags.clean);
  const dryRun = Boolean(flags["dry-run"]);
  const json = Boolean(flags.json);
  const explicit = one(flags, "host");
  if (clean && explicit)
    throw new Error("--clean cannot be combined with --host");
  const hosts: HostId[] = clean
    ? [...hostIds(env)]
    : [resolveRuntimeHost({ cwd: options.cwd, env, explicitHost: explicit })];
  const plan = buildUninstallPlan({
    cwd: options.cwd,
    env,
    hosts,
    clean,
    dry_run: dryRun,
  });
  if (dryRun) {
    print(options.stdout, plan, json, false);
    return 0;
  }
  if (plan.targets.some((target) => target.action === "conflict")) {
    print(options.stdout, plan, json, false);
    return 1;
  }
  applyUninstallPlan(plan, { env });
  print(options.stdout, plan, json, true);
  return 0;
}
