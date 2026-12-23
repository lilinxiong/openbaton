import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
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
import { emptyMetrics, reviewMetrics, type ReviewStrategy } from "./review-metrics.js";

const defaultInput = resolve(import.meta.dirname, "../benchmarks/code-review-benchmark/benchmark.jsonl");
// Only the pinned public corpus gets a synthetic review host. Custom input
// never inherits this permission, even if it copies a public case ID.
const publicInputSha256 = "2fae5a707373162ffed18289837492f18bb8ca9d9fc1124dc14ddd9bc5e0e913";
const publicCases = new WeakSet<BenchmarkCase>();
export interface BenchmarkCase {
  id: string;
  language: string;
  diff: { format: "unified_diff"; unified_diff: string };
  context: { required_scope: "diff" | "spec_or_runtime"; domain_notes?: string };
}

export async function loadCases(input = defaultInput): Promise<BenchmarkCase[]> {
  const source = await readFile(input, "utf8");
  if (input === defaultInput && createHash("sha256").update(source).digest("hex") !== publicInputSha256) {
    throw new Error("Bundled benchmark checksum mismatch");
  }
  const lines = source.split(/\r?\n/);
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
  if (input === defaultInput) for (const item of cases) {
    Object.freeze(item.diff);
    Object.freeze(item.context);
    publicCases.add(Object.freeze(item));
  }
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
  } else if (request.files?.[0]?.annotatedDiff !== undefined) {
    const lines: string[] = [];
    for (const { path, annotatedDiff, engineFindings } of request.files) {
      const anchor = /^\[H(\d+)\] ([+-])(\d+) \| (.+)$/m.exec(annotatedDiff);
      const source = engineFindings?.[0]?.items?.[0];
      if (anchor) {
        lines.push(JSON.stringify({
          type: "finding", path, hunk: Number(anchor[1]), risk: "medium", codeSnippet: anchor[4],
          ...(anchor[2] === "+" ? { side: "new", newLine: Number(anchor[3]) } : { side: "old", oldLine: Number(anchor[3]) }),
          title: "Offline fixture", reason: "Offline fixture evidence", suggestion: "Offline fixture suggestion",
          ...(source ? { verdict: "adopted", originalRisk: "medium", sourceFindingIds: [source.findingId],
            sourceEngines: [engineFindings[0].engineName] } : {}),
        }));
      }
      lines.push(JSON.stringify({ type: "file_reviewed", path, risk: anchor ? "medium" : "none", summary: "Offline fixture" }));
    }
    lines.push(JSON.stringify({ type: "summary", summary: "Offline fixture" }));
    response = lines.join("\n") + "\n";
  } else {
    response = { files: request.files.map((file: { id: string; annotatedPatch: string }) => {
      const anchor = /^([+-])(\d+)\|(.+)$/m.exec(file.annotatedPatch);
      return anchor ? {
        id: file.id, p: "medium", s: "Offline fixture",
        q: ["Offline fixture question"],
      } : { id: file.id, p: "ok", s: "Offline fixture" };
    }) };
  }
  const content = typeof response === "string" ? response : JSON.stringify(response);
  return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } });
};

export interface BenchmarkReplay {
  repoDir: string;
  headSha: string;
  baseSha: string;
  kind: "repository" | "synthetic";
}

function validateReplay(replay: BenchmarkReplay) {
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], {
    cwd: replay.repoDir, encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"],
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_NO_LAZY_FETCH: "1" },
  }).trim();
  if (git("rev-parse", "--show-prefix") || git("remote") ||
    git("rev-parse", "--verify", "refs/heads/replay-head^{commit}") !== replay.headSha ||
    git("rev-parse", "--verify", "refs/heads/replay-base^{commit}") !== replay.baseSha ||
    [replay.headSha, replay.baseSha].some(sha => git("ls-tree", sha, "--", "benchmarks/code-review-benchmark/golden.jsonl"))) {
    throw new Error("Expected an isolated benchmark replay repository with pinned revisions");
  }
}

export async function runCase(item: BenchmarkCase, config: Config, secrets: MrSecretsData, engineId: string,
  offline = false, strategy: ReviewStrategy = "risk", replay?: BenchmarkReplay) {
  const startedAt = Date.now();
  const metadata = { id: item.id, language: item.language, requiredScope: item.context.required_scope, offline, strategy,
    ...(replay && { replay: { kind: replay.kind, headSha: replay.headSha, baseSha: replay.baseSha } }) };
  const events: ReviewStreamEvent[] = [];
  let home: string | undefined;
  let metrics = emptyMetrics();
  try {
    const files = adaptDiff(item);
    const hash = createHash("sha256").update(JSON.stringify(files)).digest("hex");
    const baseSha = replay?.baseSha ?? "0".repeat(40);
    const headSha = replay?.headSha ?? hash.slice(0, 40);
    const canonicalUrl = `https://benchmark.local/openbaton-benchmark/case-${randomUUID()}/pull/1`;
    // Use a copy of the user's provider settings, but never their review state
    // or personal custom prompts. The latter could change evaluation conditions.
    const engine = resolveTargetReviewEngines(config, secrets, [engineId]).targetEngines[0];
    if (!engine?.available || !engine.enabled || engine.kind !== "api-key" || !engine.providerId) {
      throw new Error("Select an available API-key provider engine");
    }
    const provider = config.providers![engine.providerId];
    // SDKs bypass fetchOverride. Never launch one during an offline smoke test.
    const agent_runtime = replay && !offline ? provider.agent_runtime : undefined;
    if (replay) {
      if (strategy !== "risk") throw new Error("Repository replay requires risk review");
      if (!offline && !agent_runtime) throw new Error("Repository replay requires an agent runtime");
      validateReplay(replay);
    }
    const allowed_hosts = publicCases.has(item) ? [...provider.allowed_hosts, "benchmark.local"] : provider.allowed_hosts;
    const runConfig = {
      ...config,
      providers: { ...config.providers, [engine.providerId]: { ...provider, allowed_hosts, agent_runtime } },
      mr: { ...defaultMrConfig(), enabled: true, mode: "cross_review" as const,
        synthesizer_enabled: true, synthesizer_engine_id: engineId,
        ...(item.context.domain_notes ? { custom_prompt: DEFAULT_MR_CUSTOM_PROMPT + "\n\nCaller contract supplied by the benchmark: " + item.context.domain_notes } : {}) },
    };
    assertProviderHostAllowed({ provider: runConfig.providers![engine.providerId], canonicalUrl, config: runConfig });
    home = await mkdtemp(join(tmpdir(), "openbaton-benchmark-"));
    const env = { ...process.env, HOME: home, USERPROFILE: home, BATON_TRACE: "1" };
    const store = await openMrStore({ env });
    try {
      store.saveFileIndex({ canonicalUrl, files, baseSha, headSha });
      let failure: string | undefined;
      try {
        await reviewMr({
          riskReview: strategy === "risk", canonicalUrl, baseSha, headSha, repoDir: replay?.repoDir, files, config: runConfig,
          secrets: { engineApiKeys: { [engineId]: secrets.engineApiKeys[engineId] }, hostCookies: {}, hostTokens: {} },
          env, store, engineIds: [engineId], onEvent: event => { events.push(event); },
          ...(offline ? { fetchOverride: smokeFetch } : {}),
        });
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      metrics = await reviewMetrics(env, strategy, events);
      const progress = store.getMrReviewProgress(canonicalUrl, headSha);
      const reviews = store.listEngineReviews({ canonicalUrl }).map(({ path, result }) => ({ path, result }));
      const syntheses = store.listSyntheses({ canonicalUrl }).map(({ path, result }) => ({ path, result }));
      const riskEvents = events.filter(event => event.type === "risk_progress");
      const errors = events.filter(event => event.type === "engine_error" || event.type === "synthesis_error");
      return {
        ...metadata, agentRuntime: agent_runtime, metrics, status: failure ? "error" : progress?.status === "completed" && !!progress.riskReview === (strategy === "risk") ? "completed" : "incomplete",
        ...(failure ? { error: failure } : {}),
        elapsedMs: Date.now() - startedAt, engineId, model: engine.model, diffSha256: hash,
        files: files.map(({ path, plus, minus }) => ({ path, plus, minus })),
        progress, reviews, syntheses, riskEvents, errors,
      };
    } finally {
      store.close();
    }
  } catch (error) {
    return { ...metadata, metrics, status: "error", elapsedMs: Date.now() - startedAt, error: error instanceof Error ? error.message : String(error),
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
      suite: { type: "string" }, replay: { type: "boolean" }, strategy: { type: "string" },
      "report-only": { type: "boolean" }, baseline: { type: "string" },
      adjudications: { type: "string" }, prices: { type: "string" },
    },
  });
  if (values.suite !== undefined && values.suite !== "quick20") throw new Error("Unknown suite. Use --suite quick20");
  if (values.suite && (values.input !== undefined || values.case)) throw new Error("quick20 uses a fixed input and case list");
  if (!values.suite && (values["report-only"] || values.baseline || values.adjudications || values.prices)) {
    throw new Error("Report options require --suite quick20");
  }
  const strategy = values.strategy ?? "risk";
  if (strategy !== "classic" && strategy !== "risk") throw new Error("Use --strategy classic or risk");
  if (values.replay && (!values.suite || strategy !== "risk" || values["report-only"])) {
    throw new Error("--replay requires --suite quick20 and risk review. Omit --replay for report-only.");
  }
  const cases = await loadCases(values.input);
  if (values.case?.some(id => !cases.some(item => item.id === id))) throw new Error("Unknown benchmark case");
  const selected = values.suite ? (await import("./review-quick20.js")).selectQuick20(cases)
    : values.case ? cases.filter(item => values.case!.includes(item.id)) : cases;
  if (values["list-cases"]) {
    for (const item of selected) console.log(item.id);
    return;
  }
  if (values["report-only"]) {
    if (!values.out || values.engine || values.smoke || values.strategy) throw new Error("Use --report-only --out <existing run> without engine, smoke or strategy");
    const { generateReport } = await import("./review-suite.js");
    await generateReport(values.out, selected, values);
    return;
  }
  if (values.smoke && values.engine) throw new Error("Choose either --smoke or --engine");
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
  await mkdir(values.out, { recursive: true, mode: 0o700 });
  for (const item of selected) {
    const file = join(values.out, item.id + ".json");
    if (await access(file).then(() => true, () => false)) throw new Error("Result already exists: " + file);
  }
  const replay = values.replay ? await (await import("./review-replay.js")).openReplay(selected) : undefined;
  let failures = 0;
  try {
    if (values.suite) {
      const { beginRun } = await import("./review-suite.js");
      await beginRun(values.out, selected, strategy, setup.engineId, !!values.smoke, !!replay);
    }
    for (const item of selected) {
      const snapshot = replay?.snapshots.get(item.id);
      if (replay && !snapshot) throw new Error("Missing replay snapshot for " + item.id);
      const result = await runCase(item, setup.config, setup.secrets, setup.engineId, values.smoke, strategy, snapshot);
      await writeFile(join(values.out, item.id + ".json"), JSON.stringify(result, null, 2) + "\n", { mode: 0o600, flag: "wx" });
      console.log(item.id, result.status, result.elapsedMs + "ms", result.error ?? "");
      if (result.status !== "completed") failures++;
    }
  } finally {
    await replay?.close();
  }
  if (values.suite) {
    const { generateReport } = await import("./review-suite.js");
    await generateReport(values.out, selected, values);
  }
  if (failures) process.exitCode = 1;
}

if (import.meta.main) await main();
