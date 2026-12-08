import type {
  CliAdapter,
  CliId,
} from "./contract.js";
import { discoverAdapters, type DiscoveredAdapter } from "./sdk.js";

export interface CliAdapterRegistrySnapshot {
  readonly discovered: readonly DiscoveredAdapter[];
  readonly adapters: readonly CliAdapter[];
}

/**
 * A command-scoped view of installed adapters. It deliberately has no global
 * cache: callers may reuse one snapshot while preserving current environment
 * and filesystem state between commands.
 */
export function createCliAdapterRegistrySnapshot(
  env: NodeJS.ProcessEnv = process.env,
): CliAdapterRegistrySnapshot {
  const discovered = discoverAdapters(env);
  return { discovered, adapters: discovered.map(toCliAdapter) };
}

function snapshotFor(
  env: NodeJS.ProcessEnv,
  snapshot?: CliAdapterRegistrySnapshot,
): CliAdapterRegistrySnapshot {
  return snapshot || createCliAdapterRegistrySnapshot(env);
}

/** The only source of truth for supported CLI adapters in this release. */
function toCliAdapter(adapter: DiscoveredAdapter): CliAdapter {
  const { manifest, directory } = adapter;
  return {
    id: manifest.adapter.id,
    ...(adapter.testSubagents ? { testSubagents: adapter.testSubagents } : {}),
    host: { id: manifest.adapter.id, skillPath: manifest.runtime_skill.destination,
      isInvoking: (env = process.env) => Boolean(String(env[manifest.invocation.signal] || "").trim()),
      executionHandleKind: manifest.native.execution_handle_kind,
      ...(manifest.auto_trigger ? {
        autoTrigger: {
          ruleDestination: manifest.auto_trigger.rule_destination,
          ruleMode: manifest.auto_trigger.rule_mode,
          ...(manifest.auto_trigger.skill_policy_file ? { skillPolicyFile: manifest.auto_trigger.skill_policy_file } : {}),
          ...(manifest.auto_trigger.skill_ref ? { skillRef: manifest.auto_trigger.skill_ref } : {}),
        },
      } : {}) },
    resolveCommand: () => manifest.catalog.command.startsWith("/") ? manifest.catalog.command : `${directory}/${manifest.catalog.command}`,
    discoverModels: async (options = {}) => {
      const catalog = await adapter.discoverModels(options);
      return { cli: catalog.adapter_id, adapter_id: catalog.adapter_id, version: catalog.version, models: catalog.models.map((model) => ({
        id: model.id, model: model.model || model.id, display_name: model.display_name || model.id,
        description: model.description || "", hidden: model.hidden === true,
        reasoning_efforts: model.reasoning_efforts || [], default_reasoning_effort: model.default_reasoning_effort ?? null,
        input_modalities: model.input_modalities || [], additional_speed_tiers: model.additional_speed_tiers || [],
        service_tiers: model.service_tiers || [], default_service_tier: model.default_service_tier ?? null,
        is_default: model.is_default === true, ...model,
      })) as any,
        ...(catalog.capabilities ? { capabilities: catalog.capabilities } : {}) } as any;
    },
  };
}

/** Public list, derived from the registry. */
export function listCliAdapters(
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): readonly CliAdapter[] {
  return snapshotFor(env, snapshot).adapters;
}

export function cliIds(env: NodeJS.ProcessEnv = process.env, snapshot?: CliAdapterRegistrySnapshot): readonly CliId[] {
  return listCliAdapters(env, snapshot).map((adapter) => adapter.id);
}

export function isCliId(value: string, env: NodeJS.ProcessEnv = process.env, snapshot?: CliAdapterRegistrySnapshot): value is CliId {
  return listCliAdapters(env, snapshot).some((adapter) => adapter.id === value);
}

export function parseCliId(value: string, env: NodeJS.ProcessEnv = process.env, snapshot?: CliAdapterRegistrySnapshot): CliId {
  const cli = String(value || "").trim().toLowerCase();
  if (isCliId(cli, env, snapshot)) return cli;
  throw new Error(`invalid CLI: ${value || "<empty>"} (expected ${listCliAdapters(env, snapshot).map((a) => a.id).join("|") || "none"})`);
}

export function getCliAdapter(
  value: CliId | string,
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): CliAdapter {
  const cli = String(value || "").trim().toLowerCase();
  const adapter = listCliAdapters(env, snapshot).find((candidate) => candidate.id === cli);
  if (adapter) return adapter;
  throw new Error(`invalid CLI: ${value || "<empty>"} (expected ${listCliAdapters(env, snapshot).map((a) => a.id).join("|") || "none"})`);
}

export function runtimeSkillSource(
  value: CliId | string,
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): string {
  const found = snapshotFor(env, snapshot).discovered.find((candidate) => candidate.manifest.adapter.id === String(value).trim().toLowerCase());
  if (!found) throw new Error(`invalid CLI: ${value || "<empty>"}`);
  return `${found.directory}/${found.manifest.runtime_skill.source}`;
}

export type { CliAdapter, CliAdapterProvider, CliId } from "./contract.js";
