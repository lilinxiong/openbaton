import * as v from "valibot";
import { isRecord, type UnknownRecord } from "../../types.js";

const CLI_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/i;
export const FORBIDDEN_CLI_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Parse an unknown value with a Valibot schema and throw a plain Error using the first issue message. */
export function parseWith<T>(schema: v.GenericSchema<unknown, T>, value: unknown): T {
  const result = v.safeParse(schema, value, { abortEarly: true });
  if (!result.success) {
    throw new Error(result.issues[0].message);
  }
  return result.output;
}

/** Valibot schema matching non-array record tables with a custom error message. */
export function tableSchema(message: string): v.GenericSchema<unknown, UnknownRecord> {
  return v.custom<UnknownRecord>(isRecord, message);
}

/** Valibot schema allowing undefined/null (mapped to undefined) or a validated value. */
export function nullableField<T>(schema: v.GenericSchema<unknown, T>) {
  return v.optional(
    v.pipe(
      v.nullable(schema),
      v.transform((val): T | undefined => (val === null ? undefined : val)),
    ),
  );
}

/** Valibot schema for optional/nullable trimmed strings (empty strings collapse to undefined). */
export function nullableTrimmedStringSchema(message: string) {
  return v.optional(
    v.pipe(
      v.nullable(v.string(message)),
      v.transform((val) => (typeof val === "string" ? val.trim() || undefined : undefined)),
    ),
  );
}

/** Valibot schema for positive safe integers. */
export function positiveIntSchema(field: string) {
  const msg = `${field} must be a positive integer`;
  return v.pipe(v.number(msg), v.safeInteger(msg), v.minValue(1, msg));
}

/** Valibot picklist schema for string enums using the repo's standard error wording. */
export function enumSchema<const T extends readonly string[]>(allowed: T, field: string) {
  return v.picklist(allowed, `${field} must be one of ${allowed.join(", ")}`);
}

/** Validate a string enum value synchronously with Valibot. */
export function validateEnum<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  field: string,
): T[number] {
  return parseWith(enumSchema(allowed, field), value);
}

/** Validate a positive safe integer synchronously with Valibot. */
export function validatePositiveInt(value: unknown, field: string): number {
  return parseWith(positiveIntSchema(field), value);
}

/** Extract a trimmed non-empty string if present, returning undefined otherwise. */
export function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

/** Coerce an array of items into a deduplicated list of trimmed non-empty strings. */
export function stringList(value: unknown): string[] {
  return Array.isArray(value)
    ? [
        ...new Set(
          value.map((item) => String(item || "").trim()).filter(Boolean),
        ),
      ]
    : [];
}

/** Validate a CLI/provider table key against TOML injection and prototype pollution. */
export function validateCliKey(id: string): void {
  if (
    !id ||
    FORBIDDEN_CLI_KEYS.has(id) ||
    !CLI_KEY_RE.test(id) ||
    id.split(".").some((segment) => !segment || FORBIDDEN_CLI_KEYS.has(segment))
  ) {
    throw new Error(`Invalid CLI key "${id}"`);
  }
}

/** Strip undefined entries from an object; returns undefined when no keys remain. */
export function compactObject<T extends Record<string, unknown>>(value: T): T | undefined {
  const entries = Object.entries(value).filter(([, item]) => item !== undefined);
  return entries.length > 0 ? (Object.fromEntries(entries) as T) : undefined;
}
