import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { FILE_HEADERS_ONLY, formatPatch, parsePatch } from "diff";
import { defaultMrConfig, loadConfig, normalizeConfig, type Config } from "../src/lib/config.js";
import { parseUnifiedDiff } from "../src/lib/mr/git-diff.js";
import { loadMrSecrets, type MrSecretsData } from "../src/lib/mr/secrets.js";
import { DEFAULT_MR_CUSTOM_PROMPT, resolveTargetReviewEngines, reviewMr, type ReviewMrOptions, type ReviewStreamEvent } from "../src/lib/mr/reviewer.js";
import { openMrStore } from "../src/lib/mr/store.js";
import { assertProviderHostAllowed } from "../src/lib/providers/allowlist.js";

const defaultInput = resolve(import.meta.dirname, "../benchmarks/code-review-benchmark/benchmark.jsonl");
export interface BenchmarkCase {
  id: string;
  language: string;
  diff: { format: "unified_diff"; unified_diff: string };
  context: { required_scope: "diff" | "spec_or_runtime"; domain_notes?: string };
}

export async function loadCases(input = defaultInput): Promise<BenchmarkCase[]> {
  const lines = (await readFile(input, "utf8")).split(/\r?\n/);
  const cases: BenchmarkCase[] = [];
  const ids = new Set<string>();
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    const location = `${input}:${index + 1}`;
    let item: BenchmarkCase;
    try {
      item = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON at ${location}`);
    }
    if (!item || typeof item.id !== "string" || !/^[a-zA-Z0-9_.-]+$/.test(item.id) || ids.has(item.id)
      || typeof item.language !== "string" || !item.language.trim()
      || item.diff?.format !== "unified_diff" || typeof item.diff.unified_diff !== "string" || !item.diff.unified_diff.trim()
      || !["diff", "spec_or_runtime"].includes(item.context?.required_scope)
      || (item.context.domain_notes !== undefined && typeof item.context.domain_notes !== "string")) {
      throw new Error(`Invalid or duplicate benchmark input at ${location}`);
    }
    ids.add(item.id);
    // Project only model-input fields; labels and evaluation metadata are not needed.
    cases.push({
      id: item.id,
      language: item.language,
      diff: { format: "unified_diff", unified_diff: item.diff.unified_diff },
      context: {
        required_scope: item.context.required_scope,
        ...(item.context.domain_notes !== undefined ? { domain_notes: item.context.domain_notes } : {}),
      },
    });
  }
  if (!cases.length) throw new Error(`No benchmark cases in ${input}`);
  return cases;
}

export function adaptDiff(item: BenchmarkCase) {
  const source = item.diff.unified_diff;
  if (!source.trim() || item.diff.format !== "unified_diff") throw new Error("Missing unified diff");
  let gitDiff = source;
  if (!/^diff --git /m.test(source)) {
    const patches = parsePatch(source);
    gitDiff = patches.map(patch => {
      if (!patch.oldFileName || !patch.newFileName || !patch.hunks.length) throw new Error("Incomplete unified diff");
      const oldPath = patch.oldFileName === "/dev/null" ? patch.newFileName.replace(/^b\//, "") : patch.oldFileName.replace(/^a\//, "");
      const newPath = patch.newFileName === "/dev/null" ? oldPath : patch.newFileName.replace(/^b\//, "");
      return `diff --git a/${oldPath} b/${newPath}\n${patch.oldFileName === "/dev/null" ? "new file mode 100644\n" : ""}${formatPatch(patch, FILE_HEADERS_ONLY)}`;
    }).join("\n");
  }
  const files = parseUnifiedDiff(gitDiff);
  if (!files.length) throw new Error("No changed files in unified diff");
  return files;
}

export function smokeSetup() {
  const config = normalizeConfig({
    providers: {
      benchmark: {
        id: "benchmark", name: "Offline fixture", protocol: "openai-compatible", base_url: "https://benchmark.invalid/v1",
        enabled: true, mr_enabled: true, models: ["offline-fixture"], review_models: ["offline-fixture"],
        disclaimer_accepted_at: "2026-01-01T00:00:00Z", allowed_hosts: ["benchmark.local"],
      },
    },
    mr: { enabled: true },
  });
  const secrets: MrSecretsData = {
    engineApiKeys: { "provider:benchmark": "offline-fixture" }, hostCookies: {}, hostTokens: {},
  };
  return { config, secrets, engineId: "provider:benchmark" };
}

// Exercise the actual API adapter, initial review parser and synthesis parser.
// The synthetic response is derived only from the request, never golden comments.
export const smokeFetch: NonNullable<ReviewMrOptions["fetchOverride"]> = async (_url, init) => {
  const messages = JSON.parse(String(init?.body)).messages;
  const request = JSON.parse(messages.filter((message: { role: string }) => message.role === "user").at(-1).content);
  let response: unknown;
  if (request.candidates) {
    response = { items: request.candidates.map(({ findingId }: { findingId: string }) => ({
      sourceFindingIds: [findingId], verdict: "adopted", risk: "medium",
      reason: "Offline fixture evidence", suggestion: "Offline fixture suggestion",
    })) };
  } else if (request.files?.[0]?.questions) {
    response = { items: request.files.flatMap((file: { annotatedDiff: string; questions: Array<{ id: string }> }) => {
      const anchor = /^([+-])(\d+)\|(.+)$/m.exec(file.annotatedDiff);
      if (!anchor) throw new Error("Fixture requires changed line");
      return file.questions.map(({ id }) => ({
        id, verdict: "confirmed", risk: "medium", side: anchor[1] === "+" ? "new" : "old", line: Number(anchor[2]),
        codeSnippet: anchor[3], reason: "Offline fixture verification", suggestion: "Offline fixture suggestion",
      }));
    }) };
  } else {
    response = { files: request.files.map((file: { id: string; annotatedPatch: string }) => {
      const anchor = /^([+-])(\d+)\|(.+)$/m.exec(file.annotatedPatch);
      return anchor ? {
        id: file.id, p: "medium", s: "Offline fixture",
        q: ["Offline fixture question"],
      } : { id: file.id, p: "ok", s: "Offline fixture" };
    }) };
  }
  const content = JSON.stringify(response);
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } });
};

export async function runCase(item: BenchmarkCase, config: Config, secrets: MrSecretsData, engineId: string,
  offline = false) {
  const startedAt = Date.now();
  const metadata = { id: item.id, language: item.language, requiredScope: item.context.required_scope, offline };
  const events: ReviewStreamEvent[] = [];
  let home: string | undefined;
  try {
    const files = adaptDiff(item);
    const hash = createHash("sha256").update(JSON.stringify(files)).digest("hex");
    const baseSha = "0".repeat(40);
    const headSha = hash.slice(0, 40);
    const canonicalUrl = `https://benchmark.local/openbaton-benchmark/case-${randomUUID()}/pull/1`;
    // Use a copy of the user's provider settings, but never their review state
    // or personal custom prompts. The latter could change evaluation conditions.
    const engine = resolveTargetReviewEngines(config, secrets, [engineId]).targetEngines[0];
    if (!engine?.available || !engine.enabled || engine.kind !== "api-key" || !engine.providerId) {
      throw new Error("Select an available API-key provider engine");
    }
    // Diff-only evaluations do not use the agent runtime or repository tools.
    const provider = config.providers![engine.providerId];
    const runConfig = {
      ...config,
      providers: { ...config.providers, [engine.providerId]: { ...provider, agent_runtime: undefined } },
      mr: { ...defaultMrConfig(), enabled: true, mode: "cross_review" as const,
        synthesizer_enabled: true, synthesizer_engine_id: engineId,
        ...(item.context.domain_notes ? { custom_prompt: DEFAULT_MR_CUSTOM_PROMPT + "\n\nCaller contract supplied by the benchmark: " + item.context.domain_notes } : {}) },
    };
    assertProviderHostAllowed({ provider: runConfig.providers![engine.providerId], canonicalUrl, config: runConfig });
    home = await mkdtemp(join(tmpdir(), "openbaton-benchmark-"));
    const env = { ...process.env, HOME: home, USERPROFILE: home };
    const store = await openMrStore({ env });
    try {
      store.saveFileIndex({ canonicalUrl, files, baseSha, headSha });
      let failure: string | undefined;
      try {
        await reviewMr({
          riskReview: true, canonicalUrl, baseSha, headSha, files, config: runConfig,
          secrets: { engineApiKeys: { [engineId]: secrets.engineApiKeys[engineId] }, hostCookies: {}, hostTokens: {} },
          env, store, engineIds: [engineId], onEvent: event => { events.push(event); },
          ...(offline ? { fetchOverride: smokeFetch } : {}),
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      const progress = store.getMrReviewProgress(canonicalUrl, headSha);
      const reviews = store.listEngineReviews({ canonicalUrl }).map(({ path, result }) => ({ path, result }));
      const syntheses = store.listSyntheses({ canonicalUrl }).map(({ path, result }) => ({ path, result }));
      const riskEvents = events.filter(event => event.type === "risk_progress");
      const errors = events.filter(event => event.type === "engine_error" || event.type === "synthesis_error");
      return {
        ...metadata, status: failure ? "error" : progress?.riskReview && progress.status === "completed" ? "completed" : "incomplete",
        ...(failure ? { error: failure } : {}),
        elapsedMs: Date.now() - startedAt, engineId, model: engine.model, diffSha256: hash,
        files: files.map(({ path, plus, minus }) => ({ path, plus, minus })),
        progress, reviews, syntheses, riskEvents, errors,
      };
    } finally {
      store.close();
    }
  } catch (error) {
    return { ...metadata, status: "error", elapsedMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error),
      errors: events.filter(event => event.type === "engine_error" || event.type === "synthesis_error") };
  } finally {
    if (home) await rm(home, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    options: {
      "list-engines": { type: "boolean" }, "list-cases": { type: "boolean" },
      smoke: { type: "boolean" }, engine: { type: "string" }, case: { type: "string", multiple: true },
      out: { type: "string" }, input: { type: "string" },
    },
  });
  const cases = await loadCases(values.input);
  if (values["list-cases"]) {
    for (const item of cases) console.log(item.id);
    return;
  }
  const setup = values.smoke ? smokeSetup() : { config: loadConfig(process.cwd()), secrets: loadMrSecrets(), engineId: values.engine };
  if (values["list-engines"]) {
    const { byId } = resolveTargetReviewEngines(setup.config, setup.secrets);
    for (const engine of byId.values()) if (engine.kind === "api-key") {
      console.log(engine.id, engine.model, engine.available ? "available" : engine.unavailableReason);
    }
    return;
  }
  if (!setup.engineId) throw new Error("Use --engine provider:<id> or --smoke; see --list-engines");
  if (!values.out) throw new Error("Specify --out <directory> for per-case results");
  if (values.case?.some(id => !cases.some(item => item.id === id))) throw new Error("Unknown benchmark case");
  const selected = values.case ? cases.filter(item => values.case!.includes(item.id)) : cases;
  await mkdir(values.out, { recursive: true });
  for (const item of selected) {
    const file = join(values.out, item.id + ".json");
    if (await access(file).then(() => true, () => false)) throw new Error("Result already exists: " + file);
  }
  let failures = 0;
  for (const item of selected) {
    const result = await runCase(item, setup.config, setup.secrets, setup.engineId, values.smoke);
    await writeFile(join(values.out, item.id + ".json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    console.log(item.id, result.status);
    if (result.status === "error" || result.status === "incomplete") failures++;
  }
  if (failures) process.exitCode = 1;
}

if (import.meta.main) await main();
