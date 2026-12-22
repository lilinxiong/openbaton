// Generate the offline capacity index only. This is never used to select or enable models.
import { readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";

const source = "https://models.dev/api.json";
async function download() {
  const response = await fetch(source, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`models.dev HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}
const raw = process.argv[2] ? await readFile(process.argv[2]) : await download();
const data = JSON.parse(raw);
const endpoints = new Map();
const defaults = {
  openai: ["https://api.openai.com/v1"],
  anthropic: ["https://api.anthropic.com/v1", "https://api.anthropic.com"],
  google: ["https://generativelanguage.googleapis.com/v1beta", "https://generativelanguage.googleapis.com/v1"],
  deepseek: ["https://api.deepseek.com/v1"],
};
const positive = n => Number.isSafeInteger(n) && n > 0 ? n : 0;
for (const [id, provider] of Object.entries(data)) {
  for (const endpoint of [provider.api, ...(Object.hasOwn(defaults, id) ? defaults[id] : [])]) {
    if (typeof endpoint !== "string" || !endpoint.startsWith("https://") || !URL.canParse(endpoint)) continue;
    const url = new URL(endpoint);
    if (url.username || url.password || url.search || url.hash || /[{}$]/.test(endpoint)) continue;
    const key = url.href.replace(/\/+$/, "");
    if (!endpoints.has(key)) endpoints.set(key, new Map());
    const models = endpoints.get(key);
    for (const model of Object.values(provider.models ?? {})) {
      if (!model.id || !model.limit) continue;
      const limits = ["context", "input", "output"].map(field => positive(model.limit[field]));
      if (!limits.some(Boolean)) continue;
      const old = models.get(model.id);
      models.set(model.id, old ? limits.map((n, i) => old[i] && n ? Math.min(n, old[i]) : old[i] || n) : limits);
    }
  }
}
if (!endpoints.size) throw new Error("No models.dev capacity records");
const sorted = map => Object.fromEntries([...map].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
const rows = Object.entries(sorted(endpoints)).filter(([, models]) => models.size)
  .map(([endpoint, models]) => JSON.stringify([endpoint, sorted(models)]));
const sha256 = createHash("sha256").update(raw).digest("hex");
await writeFile(new URL("../templates/model-limits/models.dev.json", import.meta.url),
  `{"source":"${source}","sha256":"${sha256}","endpoints":[\n${rows.join(",\n")}\n]}\n`);
console.log(`Indexed ${rows.length} endpoints from ${source}`);
