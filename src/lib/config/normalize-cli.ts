import * as v from "valibot";
import type { CliId } from "../../adapters/registry.js";
import { isRecord } from "../../types.js";
import { normalizeCliProxy, shouldSerializeCliProxy } from "../proxy.js";
import { parseWith, stringList } from "./shared.js";
import {
  DEFAULT_WATCHDOG_INTERVAL_SEC,
  MAX_SUBAGENTS,
  WATCHDOG_INTERVAL_OPTIONS,
  type CliProfileSettings,
  type Config,
  type WatchdogIntervalSec,
} from "./types.js";

const watchdogIntervalSchema = v.picklist(
  WATCHDOG_INTERVAL_OPTIONS,
  `watchdog_interval_sec must be one of ${WATCHDOG_INTERVAL_OPTIONS.join(", ")}`,
);

const SUBAGENTS_ERROR = `max_concurrent_subagents must be an integer from 1 to ${MAX_SUBAGENTS}`;
const subagentsSchema = v.pipe(
  v.number(SUBAGENTS_ERROR),
  v.safeInteger(SUBAGENTS_ERROR),
  v.minValue(1, SUBAGENTS_ERROR),
  v.maxValue(MAX_SUBAGENTS, SUBAGENTS_ERROR),
);

const CLI_MODEL_LIST_FIELDS = [
  "execution_models",
  "implementation_models",
  "investigation_models",
  "review_models",
  "fallback_models",
] as const;

/** Validate `watchdog_interval_sec` against the fixed allowlist. */
export function validateWatchdogInterval(value: unknown): WatchdogIntervalSec {
  return parseWith(watchdogIntervalSchema, value);
}

/** Return the configured watchdog interval or the default (90s). */
export function effectiveWatchdogIntervalSec(
  profile?: CliProfileSettings,
): WatchdogIntervalSec {
  return profile?.watchdog_interval_sec ?? DEFAULT_WATCHDOG_INTERVAL_SEC;
}

/** Validate `max_concurrent_subagents` as an integer in `[1, MAX_SUBAGENTS]`. */
export function validateSubagents(value: unknown): number {
  return parseWith(subagentsSchema, value);
}

function emptyCliProfile(): CliProfileSettings {
  return { enabled: false };
}

/** Normalize a single host CLI profile entry from parsed config data. */
export function normalizeCliProfile(value: unknown, hostId?: string): CliProfileSettings {
  const profile = isRecord(value) ? value : {};
  const modelFields: Partial<Pick<CliProfileSettings, (typeof CLI_MODEL_LIST_FIELDS)[number]>> = {};
  for (const field of CLI_MODEL_LIST_FIELDS) {
    const models = stringList(profile[field]);
    if (models.length > 0) {
      modelFields[field] = models;
    }
  }
  const rawProxy = isRecord(profile.proxy)
    ? normalizeCliProxy(profile.proxy, hostId)
    : undefined;
  const proxy = rawProxy && shouldSerializeCliProxy(rawProxy) ? rawProxy : undefined;

  return {
    enabled: profile.enabled === true,
    ...(profile.auto_trigger === true ? { auto_trigger: true } : {}),
    ...(profile.max_concurrent_subagents === undefined
      ? {}
      : { max_concurrent_subagents: validateSubagents(profile.max_concurrent_subagents) }),
    ...modelFields,
    ...(profile.fallback_to_root === true ? { fallback_to_root: true } : {}),
    ...(profile.watchdog_interval_sec === undefined
      ? {}
      : { watchdog_interval_sec: validateWatchdogInterval(profile.watchdog_interval_sec) }),
    ...(proxy ? { proxy } : {}),
  };
}

/** Look up the profile settings for a host CLI, falling back to a disabled empty profile. */
export function cliProfileForHost(
  config: Pick<Config, "cli">,
  host: CliId,
): CliProfileSettings {
  return config.cli[host] || emptyCliProfile();
}
