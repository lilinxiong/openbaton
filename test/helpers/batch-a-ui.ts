import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach } from "bun:test";
import type { CliModelCatalog } from "../../src/adapters/contract.js";
import type { UiServer } from "../../src/commands/ui.js";
import { fixtureAdapterEnv } from "../home.js";

export const PROXY_ENV_KEYS = [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "ALL_PROXY",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

export const tempDirs: string[] = [];
export const openServers: UiServer[] = [];

export function registerUiTestCleanup(): void {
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
}

export function isolated(withFixtures = true) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-home-"));
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "baton-ui-cwd-"));
  tempDirs.push(home, cwd);
  const baseEnv: NodeJS.ProcessEnv = withFixtures
    ? fixtureAdapterEnv({ HOME: home })
    : { ...process.env, HOME: home };
  delete baseEnv.BATON_ADAPTER_PATHS;
  if (withFixtures) {
    const fixtureEnv = fixtureAdapterEnv({ HOME: home });
    baseEnv.BATON_ADAPTER_PATHS = fixtureEnv.BATON_ADAPTER_PATHS;
  }
  delete baseEnv.BATON_HOST;
  delete baseEnv.ALPHA_HOST;
  delete baseEnv.BETA_HOST;
  delete baseEnv.BATON_UI_BROWSER;
  for (const key of PROXY_ENV_KEYS) {
    delete baseEnv[key];
  }
  return { home, cwd, env: baseEnv };
}

export function makeCatalog(cli: string, version = "1.0.0"): CliModelCatalog {
  return {
    cli,
    adapter_id: cli,
    version,
    models: [
      {
        id: `${cli}-fast`,
        model: `${cli}-fast`,
        display_name: `${cli} Fast`,
        description: "Fast model",
        hidden: false,
        reasoning_efforts: [],
        default_reasoning_effort: null,
        input_modalities: [],
        additional_speed_tiers: [],
        service_tiers: [],
        default_service_tier: null,
        is_default: true,
      },
      {
        id: `${cli}-pro`,
        model: `${cli}-pro`,
        display_name: `${cli} Pro`,
        description: "Pro model",
        hidden: false,
        reasoning_efforts: [],
        default_reasoning_effort: null,
        input_modalities: [],
        additional_speed_tiers: [],
        service_tiers: [],
        default_service_tier: null,
        is_default: false,
      },
    ],
  };
}

export function rawHttpRequest(options: {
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
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

export interface SseEvent {
  event: string;
  data: unknown;
}

export class SseReader {
  private readonly events: SseEvent[] = [];
  private readonly waiters: Array<() => void> = [];
  private buffer = "";
  private closed = false;
  private req: http.ClientRequest | null = null;

  constructor(url: string) {
    this.req = http.get(url, (res) => {
      if (res.statusCode !== 200) {
        this.closed = true;
        this.notify();
        return;
      }
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        this.buffer += chunk;
        this.flushFrames();
      });
      res.on("end", () => {
        this.closed = true;
        this.notify();
      });
    });
    this.req.on("error", () => {
      this.closed = true;
      this.notify();
    });
  }

  private notify(): void {
    while (this.waiters.length) {
      this.waiters.shift()!();
    }
  }

  private flushFrames(): void {
    while (true) {
      const idx = this.buffer.indexOf("\n\n");
      if (idx === -1) break;
      const frame = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice("event:".length).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice("data:".length).trim());
      }
      if (dataLines.length) {
        const rawData = dataLines.join("\n");
        let parsed: unknown = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          // keep raw string
        }
        this.events.push({ event, data: parsed });
        this.notify();
      }
    }
  }

  async waitFor(
    predicate: (ev: SseEvent) => boolean,
    timeoutMs = 3000,
  ): Promise<SseEvent> {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const found = this.events.find(predicate);
      if (found) return found;
      if (this.closed) {
        throw new Error(`SSE stream closed before matching event; seen=${JSON.stringify(this.events)}`);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for SSE event; seen=${JSON.stringify(this.events)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close(): void {
    this.closed = true;
    this.req?.destroy();
    this.notify();
  }
}
