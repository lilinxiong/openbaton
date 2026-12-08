import { parseArgs } from "node:util";

export type FlagValue = string | boolean | string[];
export type Flags = Record<string, FlagValue>;

export interface ParseFlagsOptions {
  argumentLabel?: string;
}

/**
 * Parse `--flag` CLI arguments via `node:util` `parseArgs` while preserving
 * Baton's error messages and repeated-flag semantics.
 */
export function parseFlags(
  args: readonly string[],
  values: readonly string[],
  booleans: readonly string[] = [],
  opts: ParseFlagsOptions = {},
): Flags {
  const valueSet = new Set(values);
  const booleanSet = new Set(booleans);
  const options: Record<string, { type: "string" | "boolean"; multiple: true }> = {};
  for (const name of values) options[name] = { type: "string", multiple: true };
  for (const name of booleans) options[name] = { type: "boolean", multiple: true };

  const label = opts.argumentLabel || "unknown argument";
  const { tokens } = parseArgs({ args: [...args], options, strict: false, tokens: true });
  const flags: Flags = {};

  for (const token of tokens) {
    if (token.kind === "positional") throw new Error(`${label}: ${token.value}`);
    if (token.kind === "option-terminator") throw new Error("unknown option: --");
    if (!token.rawName.startsWith("--")) throw new Error(`${label}: ${args[token.index]}`);
    if (!valueSet.has(token.name) && !booleanSet.has(token.name)) {
      throw new Error(`unknown option: ${token.rawName}`);
    }
    if (booleanSet.has(token.name)) {
      if (token.inlineValue) throw new Error(`${token.rawName} does not take a value`);
      flags[token.name] = true;
      continue;
    }
    if (token.value === undefined || (!token.inlineValue && token.value.startsWith("--"))) {
      throw new Error(`${token.rawName} requires a value`);
    }
    const prior = flags[token.name];
    flags[token.name] = prior === undefined
      ? token.value
      : Array.isArray(prior)
        ? [...prior, token.value]
        : [prior as string, token.value];
  }
  return flags;
}

/** Return the last string value supplied for `name`, or `undefined`. */
export function one(flags: Flags, name: string): string | undefined {
  const value = flags[name];
  const last = Array.isArray(value) ? value.at(-1) : value;
  return typeof last === "string" ? last : undefined;
}

/** Return all string values supplied for `name` in order. */
export function many(flags: Flags, name: string): string[] {
  const value = flags[name];
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter((item): item is string => typeof item === "string");
}

/** Return the last non-empty string value supplied for `name`, or throw. */
export function required(flags: Flags, name: string): string {
  const value = one(flags, name);
  if (!value) throw new Error(`--${name} is required`);
  return value;
}
