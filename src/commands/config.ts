import { cliIds, getCliAdapter } from "../adapters/registry.js";
import type {
  CliAdapterProvider,
  CliId,
  CliModel,
  CliModelCatalog,
} from "../adapters/contract.js";
import { many, one, parseFlags, type Flags } from "../lib/args.js";
import {
  cliProfileForHost,
  effectiveWatchdogIntervalSec,
  loadConfig,
  saveConfig,
  DEFAULT_SUBAGENTS,
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  MAX_SUBAGENTS,
  WATCHDOG_INTERVAL_OPTIONS,
  validateSubagents,
  validateWatchdogInterval,
  type CliProfileSettings,
  type WatchdogIntervalSec,
} from "../lib/config.js";
import { detectInvokingHost, syncHostAutoTrigger } from "../lib/hosts.js";
import { trySaveUiModelCacheEntry } from "../lib/model-cache.js";
import {
  createTerminalPrompt,
  isInteractiveIo,
  type PromptChoice,
  type SelectPrompt,
} from "../lib/prompt.js";
import {
  applyProxyEnv,
  resolveEffectiveProxy,
  type EffectiveProxy,
} from "../lib/proxy.js";
import type { WritableLike } from "../types.js";
import { runUi, type UiCommandOptions } from "./ui.js";

export interface ConfigCommandOptions {
  cwd: string;
  stdout: WritableLike;
  stderr?: WritableLike;
  stdin?: NodeJS.ReadableStream;
  env?: NodeJS.ProcessEnv;
  adapterProvider?: CliAdapterProvider;
  prompt?: SelectPrompt;
  clis?: CliId[];
  launchAppWindow?: UiCommandOptions["launchAppWindow"];
  idleGraceMs?: number;
  startupGraceMs?: number;
}
const modelFlags = [
  "execution-model",
  "implementation-model",
  "investigation-model",
  "review-model",
  "fallback-model",
] as const;

const WATCHDOG_CHOICE_LABELS: Record<WatchdogIntervalSec, string> = {
  0: "Off (0s)",
  60: "60s",
  90: "90s (default)",
  120: "120s",
  180: "180s",
  300: "300s",
};

function parseWatchdogIntervalFlag(raw: string): WatchdogIntervalSec {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `--watchdog-interval must be one of ${WATCHDOG_INTERVAL_OPTIONS.join(", ")}`,
    );
  }
  return validateWatchdogInterval(Number(trimmed));
}

function parseConfigFlags(args: string[]): Flags {
  const flags = parseFlags(
    args,
    ["cli", "max-subagents", "watchdog-interval", ...modelFlags],
    [
      "enable",
      "disable",
      "auto-trigger",
      "no-auto-trigger",
      "fallback-to-root",
      "no-fallback-to-root",
      "json",
      "test-subagents",
    ],
    { argumentLabel: "unknown config argument" },
  );
  if (flags.enable && flags.disable) {
    throw new Error("--enable and --disable are mutually exclusive");
  }
  if (flags["auto-trigger"] && flags["no-auto-trigger"]) {
    throw new Error("--auto-trigger and --no-auto-trigger are mutually exclusive");
  }
  if (flags["fallback-to-root"] && flags["no-fallback-to-root"]) {
    throw new Error("--fallback-to-root and --no-fallback-to-root are mutually exclusive");
  }
  const counts = many(flags, "max-subagents");
  if (counts.length > 1) throw new Error("--max-subagents may be supplied once");
  if (counts.length) {
    const count = validateSubagents(Number(counts[0]));
    if (count > DEFAULT_SUBAGENTS && !flags["test-subagents"]) {
      throw new Error("--max-subagents above 3 requires --test-subagents");
    }
  }
  const intervals = many(flags, "watchdog-interval");
  if (intervals.length > 1) throw new Error("--watchdog-interval may be supplied once");
  if (intervals.length) parseWatchdogIntervalFlag(intervals[0]);
  if (many(flags, "cli").length > 1) throw new Error("--cli may be supplied once");
  return flags;
}
function parseCli(value: string, env: NodeJS.ProcessEnv): CliId {
  const id = value.trim().toLowerCase();
  if (cliIds(env).includes(id)) return id;
  throw new Error(`invalid CLI choice: ${value}`);
}
function choices(models: CliModel[]): PromptChoice<string>[] {
  return models.map((model) => ({
    value: model.id,
    label: `${model.display_name} (${model.id})`,
    ...(model.description ? { hint: model.description } : {}),
  }));
}
function parseModels(
  models: CliModel[],
  raw: string[],
  label: string,
): string[] {
  const values = raw
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.some((value) => value.toLowerCase() === "all"))
    return models.map((model) => model.id);
  if (
    values.length === 1 &&
    ["-", "0", "none"].includes(values[0].toLowerCase())
  )
    return [];
  const selected: string[] = [];
  for (const value of values) {
    const model = models.find((item) => item.id === value);
    if (!model)
      throw new Error(
        `${label} ${value} is not in the ${models.length}-model CLI response`,
      );
    if (!selected.includes(model.id)) selected.push(model.id);
  }
  return selected;
}
function askFor(
  prompt: SelectPrompt | undefined,
  stdin: NodeJS.ReadableStream,
  stdout: WritableLike,
  env: NodeJS.ProcessEnv,
): SelectPrompt {
  if (prompt) return prompt;
  if (isInteractiveIo(stdin, stdout))
    return createTerminalPrompt({ stdin, stdout, env });
  throw new Error(
    "interactive config requires a TTY; pass --cli, model flags, and --enable or --disable",
  );
}
export function cliPromptChoices(
  env: NodeJS.ProcessEnv = process.env,
): PromptChoice<CliId>[] {
  return cliIds(env).map((value) => ({ value, label: value }));
}

async function configure(
  cli: CliId,
  catalog: CliModelCatalog,
  flags: Flags,
  current: CliProfileSettings,
  ask: () => SelectPrompt,
  interactive: boolean,
  capacity: () => Promise<number>,
): Promise<CliProfileSettings> {
  if (catalog.cli !== cli || (catalog.adapter_id && catalog.adapter_id !== cli))
    throw new Error(`${cli} returned a catalog for a different CLI`);
  const visible = catalog.models.filter((model) => !model.hidden);
  if (!visible.length)
    throw new Error(`${cli} returned no picker-visible models`);
  const selected = async (
    flag: (typeof modelFlags)[number],
    existing: string[],
  ): Promise<string[]> => {
    const supplied = many(flags, flag);
    if (supplied.length)
      return parseModels(visible, supplied, flag.replace("-", " "));
    if (!interactive) return [...existing];
    return ask().multiSelect({
      message: `Select ${flag.replace("-model", "")} models in priority order`,
      choices: choices(visible),
      initial: existing.filter((id) =>
        visible.some((model) => model.id === id),
      ),
    });
  };
  const execution = await selected(
    "execution-model",
    current.execution_models || [],
  );
  const implementation = await selected(
    "implementation-model",
    current.implementation_models || [],
  );
  const investigation = await selected(
    "investigation-model",
    current.investigation_models || [],
  );
  const review = await selected(
    "review-model",
    current.review_models || [],
  );
  const fallback = await selected(
    "fallback-model",
    current.fallback_models || [],
  );
  const max_concurrent_subagents = await capacity();
  const enabled = flags.enable
    ? true
    : flags.disable
      ? false
      : interactive
        ? await ask().select({
            message: `Enable this ${cli} configuration?`,
            choices: [
              { value: true, label: "yes" },
              { value: false, label: "no" },
            ],
            initial: current.enabled,
          })
        : current.enabled;
  const auto_trigger = flags["auto-trigger"]
    ? true
    : flags["no-auto-trigger"]
      ? false
      : interactive
        ? await ask().select({
            message: `Enable auto-trigger for ${cli}? (allows host to auto-activate Baton for configured work modes)`,
            choices: [
              { value: false, label: "no" },
              { value: true, label: "yes" },
            ],
            initial: current.auto_trigger === true,
          })
        : current.auto_trigger === true;
  const fallback_to_root = flags["fallback-to-root"]
    ? true
    : flags["no-fallback-to-root"]
      ? false
      : interactive
        ? await ask().select({
            message: `Allow root takeover for ${cli} when all configured models fail? (never silent; always discloses failures to user)`,
            choices: [
              { value: false, label: "no" },
              { value: true, label: "yes" },
            ],
            initial: current.fallback_to_root === true,
          })
        : current.fallback_to_root === true;
  const suppliedWatchdog = one(flags, "watchdog-interval");
  const currentWatchdog = effectiveWatchdogIntervalSec(current);
  const watchdog_interval_sec =
    suppliedWatchdog !== undefined
      ? parseWatchdogIntervalFlag(suppliedWatchdog)
      : interactive
        ? validateWatchdogInterval(
            await ask().select({
              message: `Select worker watchdog check interval for ${cli}`,
              choices: WATCHDOG_INTERVAL_OPTIONS.map((value) => ({
                value,
                label: WATCHDOG_CHOICE_LABELS[value],
              })),
              initial: currentWatchdog,
            }),
          )
        : currentWatchdog;
  return {
    enabled,
    ...(auto_trigger ? { auto_trigger: true } : {}),
    max_concurrent_subagents,
    ...(execution.length ? { execution_models: execution } : {}),
    ...(implementation.length ? { implementation_models: implementation } : {}),
    ...(investigation.length ? { investigation_models: investigation } : {}),
    ...(review.length ? { review_models: review } : {}),
    ...(fallback.length ? { fallback_models: fallback } : {}),
    ...(fallback_to_root ? { fallback_to_root: true } : {}),
    ...(watchdog_interval_sec !== DEFAULT_WATCHDOG_INTERVAL_SEC
      ? { watchdog_interval_sec }
      : {}),
    ...(current.proxy ? { proxy: current.proxy } : {}),
  };
}

async function configureCapacity(
  cli: CliId,
  flags: Flags,
  current: CliProfileSettings,
  interactive: boolean,
  ask: () => SelectPrompt,
  adapter: ReturnType<CliAdapterProvider>,
  options: ConfigCommandOptions,
  effectiveProxy: EffectiveProxy | null,
): Promise<number> {
  const report = (message: string) => (options.stderr || process.stderr).write(`${message}\n`);
  const retained = current.max_concurrent_subagents ?? DEFAULT_SUBAGENTS;
  const fallback = `keeping configured value ${retained}`;
  const supplied = one(flags, "max-subagents");
  const requested = supplied !== undefined ? validateSubagents(Number(supplied)) : undefined;
  let test = Boolean(flags["test-subagents"]);
  if (!test && requested !== undefined) return requested;
  if (!test && !interactive) return retained;
  try {
    if (!test) test = await ask().select({
      message: `Test subagent capacity for ${cli}? (uses model calls; up to ${MAX_SUBAGENTS} probes)`,
      choices: [{ value: false, label: `Keep current value (${retained}) — skip test` }, { value: true, label: "Test capacity" }],
      initial: false,
    });
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "cancelled") throw error;
    report(`Subagent test cancelled; ${fallback}.`);
    return retained;
  }
  if (!test) return retained;
  if (!adapter.testSubagents) {
    report(`${cli} does not support a capacity test; ${fallback}.`);
    return retained;
  }
  report(`Testing ${cli} in a fresh session, up to ${MAX_SUBAGENTS} subagents. Ctrl-C cancels this test and keeps ${retained}.`);
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  let result;
  try {
    const baseEnv = options.env ?? process.env;
    const probeEnv = effectiveProxy ? applyProxyEnv(baseEnv, effectiveProxy) : options.env;
    result = await adapter.testSubagents({ cwd: options.cwd, env: probeEnv, signal: controller.signal });
    if (controller.signal.aborted) throw new Error("SUBAGENT_TEST_CANCELLED");
    validateSubagents(result.capacity);
    if (result.ceiling_reached !== (result.capacity === MAX_SUBAGENTS)) throw new Error("invalid test ceiling");
  } catch (error) {
    report(`Subagent test inconclusive (${error instanceof Error ? error.message : String(error)}); ${fallback}.`);
    return retained;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
  report(`Tested capacity: ${result.ceiling_reached ? "at least " : ""}${result.capacity}. All probes closed. Applies to this CLI test session.`);
  if (requested !== undefined) {
    if (requested > result.capacity) throw new Error(`--max-subagents must be from 1 to ${result.capacity} (tested capacity)`);
    return requested;
  }
  if (!interactive) return result.capacity;
  try {
    const chosen = await ask().select({
      message: `Select concurrent subagents (1–${result.capacity})`,
      choices: Array.from({ length: result.capacity }, (_, index) => ({ value: index + 1, label: String(index + 1) })),
      initial: Math.min(current.max_concurrent_subagents ?? DEFAULT_SUBAGENTS, result.capacity),
    });
    validateSubagents(chosen);
    if (chosen > result.capacity) throw new Error("selection exceeds tested capacity");
    return chosen;
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "cancelled") throw error;
    report(`Subagent selection cancelled; ${fallback}.`);
    return retained;
  }
}

export async function runConfig(
  args: string[],
  options: ConfigCommandOptions,
): Promise<number> {
  if (args.includes("--ui")) {
    const uiArgs = args.filter((arg) => arg !== "--ui");
    return await runUi(uiArgs, {
      cwd: options.cwd,
      stdout: options.stdout,
      stderr: options.stderr,
      env: options.env,
      adapterProvider: options.adapterProvider,
      launchAppWindow: options.launchAppWindow,
      idleGraceMs: options.idleGraceMs,
      startupGraceMs: options.startupGraceMs,
    });
  }
  const flags = parseConfigFlags(args);
  const {
    cwd,
    stdout,
    stdin = process.stdin,
    env = process.env,
    adapterProvider,
    prompt,
    clis: preset,
  } = options;
  const flagged = one(flags, "cli");
  const interactive = !preset?.length && flagged === undefined;
  const ask = () => askFor(prompt, stdin, stdout, env);
  let selected: CliId[];
  if (preset?.length) selected = preset;
  else if (flagged !== undefined) selected = [parseCli(flagged, env)];
  else {
    let initial: CliId[] = [];
    try {
      const detected = detectInvokingHost(env);
      if (detected) initial = [detected];
    } catch {
      /* select explicitly */
    }
    selected = await ask().multiSelect({
      message: "Select CLI",
      choices: cliPromptChoices(env),
      initial,
      required: true,
    });
  }
  if (!selected.length) throw new Error("select at least one CLI");
  const config = structuredClone(loadConfig(cwd, { env }));
  const discover = adapterProvider || ((cli: CliId) => getCliAdapter(cli, env));
  const profiles: Array<{ cli: CliId; profile: CliProfileSettings }> = [];
  for (const cli of selected) {
    const adapter = discover(cli);
    const effectiveProxy = resolveEffectiveProxy(config, cli);
    const discoveryEnv = applyProxyEnv(env, effectiveProxy);
    const catalog = await adapter.discoverModels({ cwd, env: discoveryEnv });
    trySaveUiModelCacheEntry(env, cli, {
      version: catalog.version ?? null,
      models: catalog.models,
      fetchedAt: new Date().toISOString(),
    });
    const profile = await configure(
      cli,
      catalog,
      flags,
      cliProfileForHost(config, cli),
      ask,
      interactive,
      () => configureCapacity(cli, flags, cliProfileForHost(config, cli), interactive, ask, adapter, options, effectiveProxy),
    );
    config.cli[cli] = profile;
    profiles.push({ cli, profile });
  }
  const file = saveConfig(cwd, config, { env });
  syncHostAutoTrigger(cwd, config, { env, hosts: selected });
  const payload =
    selected.length === 1
      ? { cli: profiles[0].cli, ...profiles[0].profile, config: file }
      : { profiles, config: file };
  if (flags.json)
    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
  else {
    stdout.write(`wrote ${file}\n`);
    for (const { cli, profile } of profiles)
      stdout.write(
        `  ${cli}: ${profile.enabled ? "enabled" : "disabled"}; auto_trigger=${profile.auto_trigger === true}; subagents=${profile.max_concurrent_subagents}; execution=${profile.execution_models?.join(" > ") || "(none)"}; implementation=${profile.implementation_models?.join(" > ") || "(none)"}; investigation=${profile.investigation_models?.join(" > ") || "(none)"}; review=${profile.review_models?.join(" > ") || "(none)"}; fallback=${profile.fallback_models?.join(" > ") || "(none)"}; fallback_to_root=${profile.fallback_to_root === true}; watchdog=${effectiveWatchdogIntervalSec(profile)}s\n`,
      );
  }
  return 0;
}
