import { withProviderSlot } from "./concurrency.js";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runAgent, type AgentRunner } from "../agent/index.js";
import { startReviewMcp } from "../agent/mcp.js";
import type { ApiProviderConfig, Config } from "../config.js";
import { resolveProviderEffectiveProxy } from "../proxy.js";

export async function probeAgent(provider: ApiProviderConfig, apiKey: string, model: string,
  config?: Config, runner?: AgentRunner, opts: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {}) {
  return withProviderSlot({
    providerId: provider.id, limit: provider.max_concurrency, env: opts.env, signal: opts.signal,
  }, () => probeAgentUnlocked(provider, apiKey, model, config, runner, opts.signal, opts.env));
}

async function probeAgentUnlocked(provider: ApiProviderConfig, apiKey: string, model: string,
  config?: Config, runner?: AgentRunner, externalSignal?: AbortSignal, env?: NodeJS.ProcessEnv) {
  const start = Date.now();
  const fail = (error: string) => ({ ok: false, error, message: error, latencyMs: Date.now() - start });
  const runtime = provider.agent_runtime;
  if (!runtime || !model || !apiKey || !provider.base_url) return fail("Select a runtime, model, endpoint and API key.");
  const proxy = resolveProviderEffectiveProxy(config?.proxy, provider.proxy);
  if (proxy && proxy.source !== "direct") return fail("Agent runtimes require a direct provider connection.");
  const timeout = AbortSignal.timeout(60_000);
  const signal = externalSignal ? AbortSignal.any([timeout, externalSignal]) : timeout;
  const repoDir = await mkdtemp(join(tmpdir(), "baton-agent-probe-"));
  const git = async (...args: string[]) => (await promisify(execFile)("git", args, {
    cwd: repoDir, signal, env: { PATH: process.env.PATH, HOME: repoDir, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  try {
    const nonce = randomBytes(16).toString("hex");
    await git("init", "-q");
    await writeFile(join(repoDir, "probe.txt"), nonce);
    await git("add", "probe.txt");
    await git("-c", "user.email=probe@example.invalid", "-c", "user.name=Probe", "commit", "-qm", "probe");
    const headSha = await git("rev-parse", "HEAD");
    const server = await startReviewMcp({ repoDir, headSha, baseSha: headSha, signal, allowedTools: ["read_file"] });
    try {
      const invoke: AgentRunner = runner ?? (request => runAgent(runtime, request));
      const answer = await invoke({
        apiKey, baseUrl: provider.base_url, model, signal, maxTurns: 4,
        traceEnv: env, onTraceStart: server.setTrace,
        traceContext: { stage: "probe", engineId: "provider:" + provider.id, timeoutMs: 60_000 },
        authMode: runtime === "claude" ? provider.anthropic_auth : undefined,
        mcp: { url: server.url, token: server.token, tools: server.tools },
        system: "Test the read_file tool. Return only the file contents.",
        prompt: "Use read_file to read probe.txt and return the exact contents.",
      });
      if (answer.trim() !== nonce) return fail("The agent did not return the expected read_file result.");
      return { ok: true, latencyMs: Date.now() - start, message: "Agent read_file verified." };
    } finally {
      await server.close();
    }
  } catch {
    return fail(signal.aborted ? "Agent test timed out." : "Agent test failed. Check the SDK, model, endpoint and authentication.");
  } finally {
    await rm(repoDir, { recursive: true, force: true });
  }
}
