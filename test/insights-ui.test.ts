import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, it, mock } from "bun:test";
import type { BuildInsightsOptions, InsightsReport } from "../src/lib/insights-types.js";
import { renderUiPage } from "../src/ui/page.js";
import { fixtureAdapterEnv } from "./home.js";

const insightsTsPath = path.resolve(import.meta.dir, "../src/lib/insights.ts");
const insightsJsPath = path.resolve(import.meta.dir, "../src/lib/insights.js");
if (!fs.existsSync(insightsTsPath)) {
  const fallbackReport = (opts: BuildInsightsOptions = {}): InsightsReport => makeSampleReport(opts);
  mock.module(insightsJsPath, () => ({ buildInsightsReport: fallbackReport }));
  mock.module("../src/lib/insights.js", () => ({ buildInsightsReport: fallbackReport }));
}

const { startUiServer } = await import("../src/commands/ui.js");
type UiServer = Awaited<ReturnType<typeof startUiServer>>;

const tempDirs: string[] = [];
const openServers: UiServer[] = [];

afterEach(async () => {
  while (openServers.length) {
    const server = openServers.pop()!;
    await server.close();
  }
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isolated() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-insights-ui-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-insights-ui-cwd-"));
  tempDirs.push(home, cwd);
  const env = fixtureAdapterEnv({ HOME: home });
  return { home, cwd, env };
}

function makeSampleReport(overrides: Partial<InsightsReport> & BuildInsightsOptions = {}): InsightsReport {
  const range = overrides.range || "7d";
  const host = overrides.host || "all";
  const usageAvailable = overrides.usage_available ?? true;
  return {
    generated_at: "2026-12-07T08:30:00.000Z",
    range,
    host,
    usage_available: usageAvailable,
    hosts_with_usage: usageAvailable ? ["codex", "agy"] : [],
    kpis: overrides.kpis || {
      total_dispatches: 18,
      offload_pct: 78,
      avg_brief_chars: 420,
      total_tokens: usageAvailable ? 245000 : null,
      worker_tokens: usageAvailable ? 192000 : null,
      cached_tokens: usageAvailable ? 96000 : null,
      cache_hit_pct: usageAvailable ? 62 : null,
      accepted_rate_pct: 89,
      est_saved_pct: usageAvailable ? 71 : null,
      est_saved_usd: usageAvailable ? 4.82 : null,
    },
    tuning_hint:
      overrides.tuning_hint !== undefined
        ? overrides.tuning_hint
        : {
            host: "codex",
            work_mode: "implementation",
            retry_rate_pct: 33,
            sample_count: 6,
          },
    distribution: overrides.distribution || {
      by_tier: [
        { key: "light", runs: 12, tokens: usageAvailable ? 98000 : 0, pct: 67 },
        { key: "balanced", runs: 4, tokens: usageAvailable ? 64000 : 0, pct: 22 },
        { key: "flagship", runs: 2, tokens: usageAvailable ? 30000 : 0, pct: 11 },
      ],
      by_mode: [
        { key: "execution", runs: 9, tokens: usageAvailable ? 70000 : 0, pct: 50 },
        { key: "implementation", runs: 5, tokens: usageAvailable ? 82000 : 0, pct: 28 },
        { key: "investigation", runs: 3, tokens: usageAvailable ? 28000 : 0, pct: 17 },
        { key: "review", runs: 1, tokens: usageAvailable ? 12000 : 0, pct: 5 },
      ],
      by_model: [
        { key: "gpt-5.4-mini", runs: 12, tokens: usageAvailable ? 110000 : 0, pct: 57 },
        { key: "gemini-3-flash", runs: 4, tokens: usageAvailable ? 52000 : 0, pct: 27 },
        { key: "gpt-5.4", runs: 2, tokens: usageAvailable ? 30000 : 0, pct: 16 },
      ],
    },
    trend: overrides.trend || [
      {
        day: "2026-12-06",
        light_runs: 5,
        heavy_runs: 2,
        light_tokens: usageAvailable ? 42000 : 0,
        heavy_tokens: usageAvailable ? 35000 : 0,
      },
      {
        day: "2026-12-07",
        light_runs: 7,
        heavy_runs: 4,
        light_tokens: usageAvailable ? 56000 : 0,
        heavy_tokens: usageAvailable ? 59000 : 0,
      },
    ],
    runs: overrides.runs || [
      {
        id: "run-1",
        timestamp: "2026-12-07T08:15:00.000Z",
        host: "codex",
        cwd: "/tmp/project",
        title: "Refactor UI state normalization",
        source: "baton+host",
        work_mode: "implementation",
        root_model: "gpt-5.4",
        worker_model: "gpt-5.4-mini",
        worker_tier: "light",
        effort: "medium",
        brief_chars: 380,
        accepted: true,
        retries: 0,
        elapsed_ms: 4200,
        usage: usageAvailable
          ? {
              input_tokens: 30000,
              cached_input_tokens: 21000,
              output_tokens: 4500,
              total_tokens: 34500,
            }
          : null,
        worker_usage: usageAvailable
          ? {
              input_tokens: 24000,
              cached_input_tokens: 18000,
              output_tokens: 3200,
              total_tokens: 27200,
            }
          : null,
        saving: {
          actual_usd: usageAvailable ? 0.04 : null,
          baseline_usd: usageAvailable ? 0.22 : null,
          saved_usd: usageAvailable ? 0.18 : null,
          saved_pct: usageAvailable ? 82 : null,
          baseline_model: usageAvailable ? "gpt-5.4" : null,
        },
        tasks: [
          {
            id: "task-root-1",
            role: "root",
            model: "gpt-5.4",
            tier: "flagship",
            effort: "high",
            status: "completed",
            note: "Planned task split",
            usage: usageAvailable
              ? {
                  input_tokens: 6000,
                  cached_input_tokens: 3000,
                  output_tokens: 1300,
                  total_tokens: 7300,
                }
              : null,
          },
          {
            id: "task-worker-1",
            role: "worker",
            model: "gpt-5.4-mini",
            tier: "light",
            effort: "medium",
            status: "completed",
            note: "Implemented module",
            usage: usageAvailable
              ? {
                  input_tokens: 24000,
                  cached_input_tokens: 18000,
                  output_tokens: 3200,
                  total_tokens: 27200,
                }
              : null,
          },
        ],
      },
    ],
  };
}

function rawHttpRequest(options: {
  port: number;
  path: string;
  method?: string;
  headers?: Record<string, string>;
}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: options.path,
        method: options.method || "GET",
        headers: {
          Host: `127.0.0.1:${options.port}`,
          ...(options.headers || {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

type FakeElement = {
  id: string;
  value: string;
  disabled: boolean;
  checked: boolean;
  innerHTML: string;
  textContent: string;
  scrollTop: number;
  style: Record<string, string>;
  attributes: Map<string, string>;
  listeners: Map<string, Array<(e?: unknown) => void>>;
  classList: {
    add: (...c: string[]) => void;
    remove: (...c: string[]) => void;
    toggle: (c: string, force?: boolean) => void;
    contains: (c: string) => boolean;
  };
  onclick: ((e?: unknown) => void) | null;
  onchange: ((e?: unknown) => void) | null;
  oninput: ((e?: unknown) => void) | null;
  click: () => void;
  addEventListener: (ev: string, fn: (e?: unknown) => void) => void;
  getAttribute: (name: string) => string | null;
  setAttribute: (name: string, val: string) => void;
  querySelectorAll: (selector: string) => FakeElement[];
  querySelector: (selector: string) => FakeElement | null;
  closest: () => null;
  contains: () => boolean;
  appendChild: () => void;
  remove: () => void;
};

async function mountInsightsUi(options: {
  initialLang: "zh-CN" | "en";
  insightsReports: Record<string, InsightsReport>;
}) {
  const html = renderUiPage({ token: "tok", version: "2.2.0", initialLang: options.initialLang });
  const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
  assert.ok(scriptMatch, "Expected embedded <script> in rendered HTML");

  const byId = new Map<string, FakeElement>();
  const queryNodes = new Map<string, FakeElement>();
  const requestedUrls: string[] = [];

  function makeEl(id = ""): FakeElement {
    const classes = new Set<string>();
    const el: FakeElement = {
      id,
      value: "",
      disabled: false,
      checked: false,
      innerHTML: "",
      textContent: "",
      scrollTop: 0,
      style: {},
      attributes: new Map<string, string>(),
      listeners: new Map<string, Array<(e?: unknown) => void>>(),
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        toggle: (c, f) => {
          if (f === undefined) classes.has(c) ? classes.delete(c) : classes.add(c);
          else if (f) classes.add(c);
          else classes.delete(c);
        },
        contains: (c) => classes.has(c),
      },
      onclick: null,
      onchange: null,
      oninput: null,
      click() {
        el.onclick?.({ target: el });
        for (const fn of el.listeners.get("click") || []) {
          fn({ target: el, stopPropagation() {} });
        }
      },
      addEventListener(ev, fn) {
        const list = el.listeners.get(ev) || [];
        list.push(fn);
        el.listeners.set(ev, list);
      },
      getAttribute(name) {
        return el.attributes.get(name) ?? null;
      },
      setAttribute(name, val) {
        el.attributes.set(name, String(val));
      },
      querySelectorAll(selector) {
        return queryAllInHtml(appEl.innerHTML, selector);
      },
      querySelector() {
        return null;
      },
      closest: () => null,
      contains: () => false,
      appendChild: () => {},
      remove: () => {},
    };
    return el;
  }

  function ensureEl(id: string): FakeElement {
    let el = byId.get(id);
    if (!el) {
      el = makeEl(id);
      byId.set(id, el);
    }
    return el;
  }

  function ensureQueryNode(key: string): FakeElement {
    let el = queryNodes.get(key);
    if (!el) {
      el = makeEl("");
      queryNodes.set(key, el);
    }
    return el;
  }

  function queryAllInHtml(sourceHtml: string, selector: string): FakeElement[] {
    const attrMatch = /^\[([a-z0-9-]+)\]$/i.exec(selector);
    if (!attrMatch) return [];
    const attrName = attrMatch[1];
    const out: FakeElement[] = [];
    const re = new RegExp(`<button[^>]*${attrName}="([^"]+)"[^>]*>`, "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(sourceHtml)) !== null) {
      const val = m[1];
      const node = ensureQueryNode(`${attrName}:${val}`);
      node.attributes.set(attrName, val);
      node.disabled = /\bdisabled\b/i.test(m[0]);
      out.push(node);
    }
    return out;
  }

  const appEl = ensureEl("app");
  let _innerHtml = "";
  Object.defineProperty(appEl, "innerHTML", {
    get: () => _innerHtml,
    set: (val: string) => {
      _innerHtml = String(val);
      queryNodes.clear();
      const tagRe = /<([a-z0-9-]+)\b([^>]*)>/gi;
      let m: RegExpExecArray | null;
      while ((m = tagRe.exec(_innerHtml)) !== null) {
        const idMatch = /id="([^"]*)"/i.exec(m[2]);
        if (!idMatch) continue;
        const el = ensureEl(idMatch[1]);
        el.disabled = /\bdisabled\b/i.test(m[2]);
      }
    },
  });

  const documentObj = {
    documentElement: { lang: options.initialLang },
    title: "",
    getElementById(id: string) {
      if (id === "app") return appEl;
      if (_innerHtml && !new RegExp(`id="${id}"`).test(_innerHtml)) return null;
      return ensureEl(id);
    },
    querySelector: () => null,
    createElement: () => makeEl(),
  };

  class FakeEventSource {
    onopen: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onmessage: ((e: unknown) => void) | null = null;
    addEventListener() {}
    close() {}
  }

  const context: Record<string, unknown> = {
    window: {
      localStorage: { getItem: () => null, setItem: () => {} },
      addEventListener: () => {},
    },
    document: documentObj,
    navigator: { language: options.initialLang },
    Headers,
    EventSource: FakeEventSource,
    URL,
    setTimeout,
    clearTimeout,
    fetch: async (url: string) => {
      requestedUrls.push(url);
      if (url === "/api/state") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              initialized: true,
              version: "2.2.0",
              homeDir: "/tmp/.baton",
              configPath: "/tmp/.baton/config.toml",
              adapters: [
                { id: "codex", display_name: "Codex", supports_subagent_test: false },
                { id: "agy", display_name: "Antigravity", supports_subagent_test: false },
              ],
              uiPrefs: { lang: options.initialLang },
              modelCatalogCache: {
                codex: {
                  version: "1.0.0",
                  models: [{ id: "gpt-5.4-mini", display_name: "GPT-5.4 Mini" }],
                  fetchedAt: "2026-12-07T08:00:00.000Z",
                },
                agy: {
                  version: "1.0.0",
                  models: [{ id: "gemini-2.5-flash", display_name: "Gemini 2.5 Flash" }],
                  fetchedAt: "2026-12-07T08:00:00.000Z",
                },
              },
              config: {
                schema_version: 4,
                proxy: { enabled: false },
                cli: {
                  codex: { enabled: true },
                  agy: { enabled: true },
                },
              },
            }),
        };
      }
      if (url.startsWith("/api/insights")) {
        const parsed = new URL(url, "http://127.0.0.1");
        const key = `${parsed.searchParams.get("range") || "7d"}|${parsed.searchParams.get("host") || "all"}`;
        const payload = options.insightsReports[key] || Object.values(options.insightsReports)[0];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(payload),
        };
      }
      return { ok: true, status: 200, text: async () => "{}" };
    },
  };
  (context.window as Record<string, unknown>).document = documentObj;

  vm.runInNewContext(scriptMatch[1], context, { filename: "baton-insights-ui.js" });
  await new Promise((r) => setTimeout(r, 15));

  return {
    html,
    appEl,
    requestedUrls,
    getById: (id: string) => documentObj.getElementById(id),
    queryAll: (sel: string) => queryAllInHtml(appEl.innerHTML, sel),
  };
}

describe("GET /api/insights endpoint", () => {
  it("requires valid X-Baton-Token auth and rejects non-GET methods", async () => {
    const { cwd, env } = isolated();
    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      autoShutdown: false,
      insightsProvider: (opts) => makeSampleReport(opts),
    });
    openServers.push(server);

    const unauth = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
    });
    assert.equal(unauth.status, 401);

    const wrongToken = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
      headers: { "X-Baton-Token": "wrong-token" },
    });
    assert.equal(wrongToken.status, 401);

    const badMethod = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
      method: "POST",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(badMethod.status, 405);
  });

  it("defaults range=7d and host=all, validates query params, and returns InsightsReport JSON", async () => {
    const { cwd, env } = isolated();
    const seenCalls: BuildInsightsOptions[] = [];
    const server = await startUiServer({
      cwd,
      env,
      port: 0,
      autoShutdown: false,
      insightsProvider: (opts) => {
        seenCalls.push({ range: opts.range, host: opts.host });
        return makeSampleReport(opts);
      },
    });
    openServers.push(server);

    const resDefault = await rawHttpRequest({
      port: server.port,
      path: "/api/insights",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resDefault.status, 200);
    const bodyDefault = JSON.parse(resDefault.body) as InsightsReport;
    assert.equal(bodyDefault.range, "7d");
    assert.equal(bodyDefault.host, "all");
    assert.equal(bodyDefault.kpis.total_dispatches, 18);
    assert.equal(bodyDefault.runs.length, 1);

    const resFiltered = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=30d&host=codex",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resFiltered.status, 200);
    const bodyFiltered = JSON.parse(resFiltered.body) as InsightsReport;
    assert.equal(bodyFiltered.range, "30d");
    assert.equal(bodyFiltered.host, "codex");

    const resAgyAll = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=all&host=agy",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(resAgyAll.status, 200);
    const bodyAgyAll = JSON.parse(resAgyAll.body) as InsightsReport;
    assert.equal(bodyAgyAll.range, "all");
    assert.equal(bodyAgyAll.host, "agy");

    const badRange = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?range=90d",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(badRange.status, 400);

    const badHost = await rawHttpRequest({
      port: server.port,
      path: "/api/insights?host=invalid_cli",
      headers: { "X-Baton-Token": server.token },
    });
    assert.equal(badHost.status, 400);

    assert.deepEqual(seenCalls, [
      { range: "7d", host: "all" },
      { range: "30d", host: "codex" },
      { range: "all", host: "agy" },
    ]);
  });
});

describe("Efficiency & Usage Insights UI in page.ts", () => {
  it("contains zero external scripts/CSS, valid JS syntax, and full bilingual zh-CN/en labels", () => {
    const html = renderUiPage({ token: "test-token", version: "2.2.0", initialLang: "zh-CN" });
    assert.doesNotMatch(html, /<script[^>]+src=/i);
    assert.doesNotMatch(html, /<link[^>]+rel=["']stylesheet["']/i);

    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch);
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

    // Bilingual sidebar & 4-block hooks
    assert.ok(html.includes('data-nav="__insights__"'));
    assert.ok(html.includes("概览"));
    assert.ok(html.includes("Overview"));
    assert.ok(html.includes("效率概览"));
    assert.ok(html.includes("Efficiency & Usage Insights"));
    assert.ok(html.includes("卸载调度次数"));
    assert.ok(html.includes("Offloaded Dispatches"));
    assert.ok(html.includes("主上下文隔离"));
    assert.ok(html.includes("Main Context Isolation"));
    assert.ok(html.includes("Worker 实际用量"));
    assert.ok(html.includes("Worker Actual Tokens"));
    assert.ok(html.includes("等效旗舰节省"));
    assert.ok(html.includes("Equivalent Flagship Saving"));
  });

  it("renders all 4 Insights blocks, handles toggles, tuning navigation, run tree expansion, and usage_available=false fallback", async () => {
    const report7dAll = makeSampleReport({ range: "7d", host: "all", usage_available: true });
    const report30dCodexNoUsage = makeSampleReport({
      range: "30d",
      host: "codex",
      usage_available: false,
      tuning_hint: null,
    });

    const ui = await mountInsightsUi({
      initialLang: "en",
      insightsReports: {
        "7d|all": report7dAll,
        "30d|codex": report30dCodexNoUsage,
      },
    });

    // Overview nav item is present at the top of sidebar
    const navButtons = ui.queryAll("[data-nav]");
    assert.equal(navButtons[0]?.getAttribute("data-nav"), "__insights__");

    // Click Insights nav item
    navButtons[0].click();
    await new Promise((r) => setTimeout(r, 15));

    assert.ok(ui.requestedUrls.includes("/api/insights?range=7d&host=all"));
    assert.ok(ui.appEl.innerHTML.includes('id="insights-view"'));
    // 1) Header bar
    assert.ok(ui.getById("btn-insights-refresh"));
    // 2) 4 KPI cards & honest badges
    assert.ok(ui.appEl.innerHTML.includes("Offloaded Dispatches"));
    assert.ok(ui.appEl.innerHTML.includes("Main Context Isolation"));
    assert.ok(ui.appEl.innerHTML.includes("Worker Actual Tokens"));
    assert.ok(ui.appEl.innerHTML.includes("Equivalent Flagship Saving"));
    assert.ok(ui.appEl.innerHTML.includes("Observed"));
    assert.ok(ui.appEl.innerHTML.includes("Estimated"));
    assert.ok(ui.appEl.innerHTML.includes("192K"));
    assert.ok(ui.appEl.innerHTML.includes("71%"));

    // 3) Tuning hint banner
    assert.ok(ui.getById("insights-tuning-banner"));
    assert.ok(ui.appEl.innerHTML.includes("Configure codex"));

    // 4) Model Usage Ranking Card (single clean view without redundant tier/mode toggles)
    assert.ok(ui.appEl.innerHTML.includes("insights-dist-bar"));
    assert.ok(ui.appEl.innerHTML.includes("gpt-5.4-mini"));
    assert.ok(ui.appEl.innerHTML.includes("gemini-3-flash"));
    assert.equal(ui.queryAll("[data-insights-dist]").length, 0);

    // 4b) Native SVG trend chart & metric toggle (Dispatches -> Tokens)
    assert.ok(ui.appEl.innerHTML.includes("<svg class=\"insights-chart-svg\""));
    const tokensMetricBtn = ui
      .queryAll("[data-insights-metric]")
      .find((b) => b.getAttribute("data-insights-metric") === "tokens");
    assert.ok(tokensMetricBtn);
    assert.equal(tokensMetricBtn.disabled, false);
    tokensMetricBtn.click();

    // 4c) Expand recent run -> root -> worker tree
    const runToggle = ui
      .queryAll("[data-insights-toggle-run]")
      .find((b) => b.getAttribute("data-insights-toggle-run") === "run-1");
    assert.ok(runToggle);
    runToggle.click();
    assert.ok(ui.appEl.innerHTML.includes("insights-task-tree"));
    assert.ok(ui.appEl.innerHTML.includes("Planned task split"));
    assert.ok(ui.appEl.innerHTML.includes("Implemented module"));
    assert.ok(ui.appEl.innerHTML.includes("Cache 75%"));

    // Switch host=codex & range=30d -> usage_available=false triggers dimmed KPI fallback & Dispatches auto-fallback
    const hostCodexBtn = ui
      .queryAll("[data-insights-host]")
      .find((b) => b.getAttribute("data-insights-host") === "codex");
    assert.ok(hostCodexBtn);
    hostCodexBtn.click();
    await new Promise((r) => setTimeout(r, 15));

    const range30dBtn = ui
      .queryAll("[data-insights-range]")
      .find((b) => b.getAttribute("data-insights-range") === "30d");
    assert.ok(range30dBtn);
    range30dBtn.click();
    await new Promise((r) => setTimeout(r, 15));

    assert.ok(ui.requestedUrls.includes("/api/insights?range=30d&host=codex"));
    assert.ok(ui.appEl.innerHTML.includes("kpi-card dimmed"));
    assert.ok(ui.appEl.innerHTML.includes("Route-only"));
    const disabledTokensBtn = ui
      .queryAll("[data-insights-metric]")
      .find((b) => b.getAttribute("data-insights-metric") === "tokens");
    assert.equal(disabledTokensBtn?.disabled, true);
    const activeDispatchesBtn = ui
      .queryAll("[data-insights-metric]")
      .find((b) => b.getAttribute("data-insights-metric") === "dispatches");
    assert.ok(activeDispatchesBtn);

    // Switch back to 7d|all and test tuning hint navigation to codex CLI view
    const hostAllBtn = ui
      .queryAll("[data-insights-host]")
      .find((b) => b.getAttribute("data-insights-host") === "all");
    hostAllBtn?.click();
    await new Promise((r) => setTimeout(r, 15));
    const range7dBtn = ui
      .queryAll("[data-insights-range]")
      .find((b) => b.getAttribute("data-insights-range") === "7d");
    range7dBtn?.click();
    await new Promise((r) => setTimeout(r, 15));

    const gotoHostBtn = ui.queryAll("[data-insights-goto-host]")[0];
    assert.ok(gotoHostBtn);
    gotoHostBtn.click();
    await new Promise((r) => setTimeout(r, 15));
    assert.ok(ui.appEl.innerHTML.includes("Work Mode Model Pools"));
    assert.ok(ui.appEl.innerHTML.includes("gpt-5.4-mini"));
  });
});
