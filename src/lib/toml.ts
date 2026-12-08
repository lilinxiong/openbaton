import { parse, stringify } from "smol-toml";

const FORBIDDEN_TOML_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_TOML_TABLE_SEGMENT_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

function assertSafeTomlKey(key: string, kind: "key" | "table segment" = "key", checkPattern = true): void {
  if (!key || FORBIDDEN_TOML_KEYS.has(key)) throw new Error(`invalid TOML ${kind}: ${key || "<empty>"}`);
  if (!checkPattern) return;
  const re = kind === "table segment" ? SAFE_TOML_TABLE_SEGMENT_RE : SAFE_TOML_KEY_RE;
  if (!re.test(key) || (kind === "table segment" && key.split(".").some((s) => FORBIDDEN_TOML_KEYS.has(s)))) {
    throw new Error(`invalid TOML ${kind}: ${JSON.stringify(key)}`);
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date);
}

function sanitizeParsed(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeParsed);
  if (!isPlainObject(value)) return value;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    assertSafeTomlKey(key, "key", false);
    out[key] = sanitizeParsed(value[key]);
  }
  return out;
}

function prepareItem(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(prepareItem);
  return isPlainObject(value) ? prepareForStringify(value, false) : value;
}

function prepareForStringify(obj: Record<string, unknown>, dropEmptyTables: boolean): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (isPlainObject(value)) {
      assertSafeTomlKey(key, "table segment");
      const cleaned = prepareForStringify(value, true);
      if (!dropEmptyTables || Object.keys(cleaned).length > 0) out[key] = cleaned;
    } else {
      assertSafeTomlKey(key, "key");
      out[key] = Array.isArray(value) ? value.map(prepareItem) : value;
    }
  }
  return out;
}

export function parseToml(text: string): Record<string, unknown> {
  return sanitizeParsed(parse(text)) as Record<string, unknown>;
}

export function stringifyToml(obj: Record<string, unknown>): string {
  return stringify(prepareForStringify(obj, true));
}
