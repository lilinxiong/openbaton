import { readFileSync } from "node:fs";

const manifest = new URL("../benchmarks/code-review-benchmark/quick20.json", import.meta.url);
export const quick20Ids: string[] = JSON.parse(readFileSync(manifest, "utf8"));
if (!Array.isArray(quick20Ids) || quick20Ids.length !== 20 || new Set(quick20Ids).size !== 20
  || quick20Ids.some(id => typeof id !== "string" || !/^cr-[a-f0-9]{20}$/.test(id))) {
  throw new Error("Invalid quick20.json: expected 20 distinct benchmark IDs");
}
Object.freeze(quick20Ids);

export function selectQuick20<T extends { id: string }>(cases: T[]): T[] {
  const byId = new Map<string, T>();
  for (const item of cases) {
    if (byId.has(item.id)) throw new Error(`Duplicate benchmark ID: ${item.id}`);
    byId.set(item.id, item);
  }
  const missing = quick20Ids.filter(id => !byId.has(id));
  if (missing.length) throw new Error(`Missing quick20 cases: ${missing.join(", ")}`);
  return quick20Ids.map(id => byId.get(id)!);
}
