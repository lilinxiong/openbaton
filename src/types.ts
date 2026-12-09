export interface WritableLike {
  write(chunk: string): unknown;
}

export type UnknownRecord = Record<string, unknown>;

export function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface CodedError extends Error {
  code?: string;
  status?: number;
}
