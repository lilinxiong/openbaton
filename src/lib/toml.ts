const FORBIDDEN_TOML_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SAFE_TOML_KEY_RE = /^[A-Za-z0-9_-]+$/;
const SAFE_TOML_TABLE_SEGMENT_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

function assertSafeTomlKey(key: string, kind: "key" | "table segment" = "key"): void {
  if (!key || FORBIDDEN_TOML_KEYS.has(key)) {
    throw new Error(`invalid TOML ${kind}: ${key || "<empty>"}`);
  }
  if (kind === "table segment") {
    if (!SAFE_TOML_TABLE_SEGMENT_RE.test(key) || key.split(".").some((seg) => FORBIDDEN_TOML_KEYS.has(seg))) {
      throw new Error(`invalid TOML ${kind}: ${JSON.stringify(key)}`);
    }
    return;
  }
  if (!SAFE_TOML_KEY_RE.test(key)) {
    throw new Error(`invalid TOML ${kind}: ${JSON.stringify(key)}`);
  }
}

/**
 * Minimal TOML subset: comments, [tables], [[arrays]], string/number/bool.
 * Enough for baton config. Not a general TOML implementation.
 */
export function parseToml(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  let current: Record<string, unknown> = root;
  let arrayKey = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = stripTomlComment(raw).trim();
    if (!line) continue;

    const array = line.match(/^\[\[([^\]\n]+)\]\]$/);
    if (array) {
      const key = array[1].trim();
      assertSafeTomlKey(key, "key");
      if (!Object.hasOwn(root, key) || !Array.isArray(root[key])) root[key] = [];
      const items = root[key] as unknown[];
      current = {};
      items.push(current);
      arrayKey = key;
      continue;
    }

    const table = line.match(/^\[([^\]\n]+)\]$/);
    if (table) {
      current = ensureTable(root, table[1].trim());
      arrayKey = null;
      continue;
    }

    const kv = line.match(/^([A-Za-z0-9_-]+)\s*=\s*(.+)$/);
    if (!kv) {
      throw new Error(`unsupported TOML line: ${raw}`);
    }
    assertSafeTomlKey(kv[1], "key");
    current[kv[1]] = parseValue(kv[2].trim());
  }

  void arrayKey;
  return root;
}

function stripTomlComment(raw: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        quote = null;
      }
      continue;
    }
    if (quote === "'") {
      if (char === "'") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#") {
      return raw.slice(0, index);
    }
  }
  return raw;
}

function ensureTable(root: Record<string, unknown>, dotted: string): Record<string, unknown> {
  const parts = dotted.split(".").map((part) => part.trim());
  if (!parts.length || parts.some((part) => !part)) throw new Error("empty TOML table name");
  let current: Record<string, unknown> = root;
  for (const part of parts) {
    assertSafeTomlKey(part, "key");
    const existing = Object.hasOwn(current, part) ? current[part] : undefined;
    if (!existing || typeof existing !== "object" || Array.isArray(existing)) current[part] = {};
    current = current[part] as Record<string, unknown>;
  }
  return current;
}

function parseValue(raw: string): unknown {
  if (raw === "true") return true;
  if (raw === "false") return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  if (/^-?\d+\.\d+$/.test(raw)) return Number(raw);
  if (raw.startsWith("[") && raw.endsWith("]")) {
    const inner = raw.slice(1, -1).trim();
    if (!inner) return [];
    return splitTomlList(inner).map((item) => parseValue(item));
  }
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) {
    return raw.slice(1, -1);
  }
  return raw;
}

function splitTomlList(inner: string): string[] {
  const items: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (const char of inner) {
    if (quote) {
      current += char;
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === ",") {
      if (current.trim()) items.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) items.push(current.trim());
  return items;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isObjectArray(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.length > 0 && value.every(isPlainObject);
}

function writeTable(pathParts: string[], table: Record<string, unknown>, lines: string[]): void {
  for (const part of pathParts) {
    assertSafeTomlKey(part, "table segment");
  }
  const scalars: Array<[string, unknown]> = [];
  const nested: Array<[string, Record<string, unknown>]> = [];
  for (const [k, v] of Object.entries(table)) {
    if (v === undefined) continue;
    if (isPlainObject(v)) {
      assertSafeTomlKey(k, "table segment");
      nested.push([k, v]);
    } else {
      assertSafeTomlKey(k, "key");
      scalars.push([k, v]);
    }
  }
  if (scalars.length) {
    if (lines.length) lines.push("");
    lines.push(`[${pathParts.join(".")}]`);
    for (const [k, v] of scalars) lines.push(`${k} = ${formatValue(v)}`);
  }
  for (const [sub, inner] of nested) {
    writeTable([...pathParts, sub], inner, lines);
  }
}

export function stringifyToml(obj: Record<string, unknown>): string {
  const lines: string[] = [];
  const tables: Array<[string, Record<string, unknown>]> = [];
  const arrays: Array<[string, Record<string, unknown>[]]> = [];

  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (isObjectArray(value)) {
      assertSafeTomlKey(key, "key");
      arrays.push([key, value]);
    } else if (isPlainObject(value)) {
      assertSafeTomlKey(key, "table segment");
      tables.push([key, value]);
    } else {
      assertSafeTomlKey(key, "key");
      lines.push(`${key} = ${formatValue(value)}`);
    }
  }

  for (const [key, table] of tables) {
    writeTable([key], table, lines);
  }

  for (const [key, items] of arrays) {
    for (const item of items) {
      if (lines.length) lines.push("");
      lines.push(`[[${key}]]`);
      for (const [k, v] of Object.entries(item)) {
        if (v === undefined) continue;
        assertSafeTomlKey(k, "key");
        lines.push(`${k} = ${formatValue(v)}`);
      }
    }
  }

  return lines.join("\n") + "\n";
}

function formatValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => formatValue(item)).join(", ")}]`;
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  throw new Error(`cannot serialize ${typeof value}`);
}
