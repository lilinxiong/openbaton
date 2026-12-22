import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactProxyCredentials } from "../../proxy.js";
import { stripAdditionalPropertiesForGemini } from "./api-fetch.js";
import { createCliJsonStreamCollector, defaultCliRunner } from "./cli-runner.js";
import {
  resolveAgyBinary,
  resolveCodexBinary,
  resolveGeminiApiBinary,
  resolveLocalCliCommand,
} from "./binaries.js";
import { buildCliReviewEnv, buildLocalCliEnv, isAbortError, makeAbortError } from "./env-proxy.js";
import {
  extractCodexNdjsonOutput,
  extractGeminiApiCliOutput,
  unwrapAgyOutput,
  unwrapCustomCliOutput,
} from "./extractors.js";
import {
  isRetryableModelOrCapacityError,
  parseJsonResponseText,
} from "./parser.js";
import {
  DEFAULT_ENGINE_TIMEOUT_MS,
  LOCAL_CLI_PRESETS,
  type InvokeReviewEngineOptions,
  type InvokeReviewEngineResult,
} from "./types.js";

/** Execute a review via Codex CLI with candidate model fallback. */
export async function invokeCodexCli(
  options: InvokeReviewEngineOptions,
  candidates: string[],
): Promise<InvokeReviewEngineResult> {
  const baseEnv = options.env ?? process.env;
  const childEnv = buildCliReviewEnv(options.config, "codex", baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command: string | null = null;
  if (!options.cliRunnerOverride) {
    command = resolveCodexBinary(baseEnv);
    if (!command) {
      throw new Error(
        "CODEX_CLI_NOT_AVAILABLE: install Codex or set BATON_CODEX_PATH",
      );
    }
  } else {
    command = resolveCodexBinary(baseEnv) ?? "codex";
  }

  const combinedPrompt = `${options.systemPrompt}\n\n---\n\n${options.userPrompt}`;
  const timeoutMs =
    options.timeoutMs ??
    (options.config.mr?.timeout_sec
      ? options.config.mr.timeout_sec * 1000
      : DEFAULT_ENGINE_TIMEOUT_MS);
  const isNdjson = options.outputMode === "ndjson";

  let lastError: Error | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const model = candidates[i];
    options.onAttemptStart?.();
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "baton-mr-codex-"));
    try {
      if (process.platform !== "win32") {
        fs.chmodSync(tmpDir, 0o700);
      }
      const schemaFile = path.join(tmpDir, "schema.json");
      const outputFile = path.join(tmpDir, "output.json");
      fs.writeFileSync(schemaFile, JSON.stringify(options.jsonSchema), {
        encoding: "utf8",
        mode: 0o600,
      });

      const workDir = options.cwd && fs.existsSync(options.cwd) ? options.cwd : undefined;
      const args = [
        "exec",
        "--ephemeral",
        "--json",
        "--skip-git-repo-check",
        "-s",
        "read-only",
        "-c",
        'approval_policy="never"',
        ...(workDir ? ["-C", workDir] : []),
        ...(options.repoDir && fs.existsSync(options.repoDir) ? ["--add-dir", options.repoDir] : []),
        "-m",
        model,
        ...(!isNdjson ? ["--output-schema", schemaFile] : []),
        "-o",
        outputFile,
        "-",
      ];

      const streamCollector = createCliJsonStreamCollector(options.onTextChunk);
      const runResult = await runCli({
        cli: "codex",
        command,
        args,
        stdin: combinedPrompt,
        env: childEnv,
        timeoutMs,
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        onActivity: options.onActivity,
        disableTimeouts: options.disableTimeouts,
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        ...(workDir ? { cwd: workDir } : {}),
        ...(options.onTextChunk ? { onStdoutChunk: (chunk) => streamCollector.push(chunk) } : {}),
        signal: options.signal,
        outputFile,
        ...(!isNdjson ? { schemaFile } : {}),
        model,
      });
      streamCollector.flush();
      const streamedText = streamCollector.getStreamedText();

      const fileText =
        runResult.outputFileText?.trim() ||
        (fs.existsSync(outputFile)
          ? fs.readFileSync(outputFile, "utf8").trim()
          : "");
      const { agentText, ndjsonError } = extractCodexNdjsonOutput(runResult.stdout);

      if (runResult.exitCode !== 0) {
        const detail = redactProxyCredentials(
          ndjsonError || runResult.stderr.trim() || runResult.stdout.trim(),
        );
        const err = new Error(
          `Codex CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
        );
        if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
          lastError = err;
          continue;
        }
        throw err;
      }

      const rawText = fileText || agentText || streamedText || runResult.stdout.trim();
      if (!rawText) {
        const detail = ndjsonError ? `: ${redactProxyCredentials(ndjsonError)}` : "";
        const err = new Error(`Codex CLI returned no review output${detail}`);
        if (
          ndjsonError &&
          i + 1 < candidates.length &&
          isRetryableModelOrCapacityError(ndjsonError)
        ) {
          lastError = err;
          continue;
        }
        throw err;
      }

      if (isNdjson) {
        if (!streamedText && rawText) {
          options.onTextChunk?.(rawText);
        }
        return { model, rawText, parsed: { rawText } };
      }

      const parsed = parseJsonResponseText(rawText);
      return { model, rawText, parsed };
    } catch (error) {
      if (isAbortError(error)) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
        lastError = err;
        continue;
      }
      throw err;
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  throw lastError ?? new Error("Codex CLI review failed for all candidate models");
}

/** Execute a review via Antigravity (`agy`) CLI with candidate model fallback. */
export async function invokeAgyCli(
  options: InvokeReviewEngineOptions,
  candidates: string[],
): Promise<InvokeReviewEngineResult> {
  const baseEnv = options.env ?? process.env;
  const childEnv = buildCliReviewEnv(options.config, "agy", baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command: string | null = null;
  if (!options.cliRunnerOverride) {
    command = resolveAgyBinary(baseEnv);
    if (!command) {
      throw new Error(
        "AGY_CLI_NOT_AVAILABLE: install Antigravity CLI (agy) or set BATON_AGY_PATH",
      );
    }
  } else {
    command = resolveAgyBinary(baseEnv) ?? "agy";
  }

  const agySystemPrompt =
    `${options.systemPrompt}\n\n` +
    "IMPORTANT: Perform this review directly in-process in read-only mode. Do NOT call baton, baton spawn, modify files, or delegate to any Baton subagents.";
  const combinedPrompt = `${agySystemPrompt}\n\n---\n\n${options.userPrompt}`;
  const schemaJson = JSON.stringify(options.jsonSchema);
  const timeoutMs =
    options.timeoutMs ??
    (options.config.mr?.timeout_sec
      ? options.config.mr.timeout_sec * 1000
      : DEFAULT_ENGINE_TIMEOUT_MS);
  const isNdjson = options.outputMode === "ndjson";

  let lastError: Error | null = null;
  for (let i = 0; i < candidates.length; i += 1) {
    const model = candidates[i];
    options.onAttemptStart?.();
    if (options.signal?.aborted) {
      throw makeAbortError(options.signal.reason);
    }

    const workDir = options.cwd && fs.existsSync(options.cwd) ? options.cwd : undefined;
    const args = [
      "--output-format",
      isNdjson ? "stream-json" : "json",
      ...(!isNdjson ? ["--json-schema", schemaJson] : []),
      ...(workDir ? ["--add-dir", workDir] : []),
      ...(options.repoDir && fs.existsSync(options.repoDir) ? ["--add-dir", options.repoDir] : []),
      "--model",
      model,
      "--disable-slash-commands",
      "--sandbox",
      "--print",
      combinedPrompt,
    ];

    try {
      const streamCollector = createCliJsonStreamCollector(options.onTextChunk);
      const runResult = await runCli({
        cli: "agy",
        command,
        args,
        stdin: "",
        env: childEnv,
        timeoutMs,
        ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
        onActivity: options.onActivity,
        disableTimeouts: options.disableTimeouts,
        ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
        ...(workDir ? { cwd: workDir } : {}),
        ...(options.onTextChunk ? { onStdoutChunk: (chunk) => streamCollector.push(chunk) } : {}),
        signal: options.signal,
        model,
      });
      streamCollector.flush();
      const streamedText = streamCollector.getStreamedText();

      if (runResult.exitCode !== 0) {
        const detail = redactProxyCredentials(
          runResult.stderr.trim() || runResult.stdout.trim(),
        );
        const err = new Error(
          `Agy CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
        );
        if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
          lastError = err;
          continue;
        }
        throw err;
      }

      if (isNdjson) {
        const rawText = streamedText || unwrapAgyOutput(runResult.stdout);
        if (!streamedText && rawText) {
          options.onTextChunk?.(rawText);
        }
        return { model, rawText, parsed: { rawText } };
      }

      const rawText = unwrapAgyOutput(runResult.stdout);
      const parsed = parseJsonResponseText(rawText);
      return { model, rawText, parsed };
    } catch (error) {
      if (isAbortError(error)) throw error;
      const err = error instanceof Error ? error : new Error(String(error));
      if (i + 1 < candidates.length && isRetryableModelOrCapacityError(err.message)) {
        lastError = err;
        continue;
      }
      throw err;
    }
  }

  throw lastError ?? new Error("Agy CLI review failed for all candidate models");
}

/** Execute a review via the `gemini-api` local CLI preset. */
export async function invokeGeminiApiCli(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;
  const baseEnv = options.env ?? process.env;
  const childEnv = buildLocalCliEnv(engine, config, baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command = resolveGeminiApiBinary(baseEnv, engine.command);
  if (!options.cliRunnerOverride && !command) {
    throw new Error(
      "GEMINI_API_CLI_NOT_AVAILABLE: install gemini-api or set BATON_GEMINI_API_PATH",
    );
  }
  if (!command) {
    command = engine.command?.trim() || "gemini-api";
  }

  const model =
    (engine.model ?? LOCAL_CLI_PRESETS["gemini-api"].defaultModel).trim() ||
    "gemini-4-hydrogen";
  const timeoutMs =
    options.timeoutMs ??
    (config.mr?.timeout_sec ? config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);
  const isNdjson = options.outputMode === "ndjson";
  const wantsStream = isNdjson || Boolean(options.onTextChunk || options.onActivity);

  const jsonBody = JSON.stringify({
    store: false,
    ...(!isNdjson
      ? {
          response_format: {
            type: "text",
            mime_type: "application/json",
            schema: stripAdditionalPropertiesForGemini(options.jsonSchema),
          },
        }
      : {}),
  });

  const args = [
    "generate",
    "--stdin",
    wantsStream ? "--stream" : "--stream=false",
    "-o",
    "json",
    "--no-interactive",
    "--model",
    model,
    "--system",
    options.systemPrompt,
    "--body",
    jsonBody,
  ];

  const streamCollector = createCliJsonStreamCollector(options.onTextChunk);
  const runResult = await runCli({
    cli: engine.id,
    command,
    args,
    stdin: options.userPrompt,
    env: childEnv,
    timeoutMs,
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    onActivity: options.onActivity,
    disableTimeouts: options.disableTimeouts,
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.cwd && fs.existsSync(options.cwd) ? { cwd: options.cwd } : {}),
    ...(wantsStream ? { onStdoutChunk: (chunk) => streamCollector.push(chunk) } : {}),
    signal: options.signal,
    model,
  });
  streamCollector.flush();
  const streamedText = streamCollector.getStreamedText();

  if (runResult.exitCode !== 0) {
    const detail = redactProxyCredentials(
      runResult.stderr.trim() || runResult.stdout.trim(),
    );
    throw new Error(
      `gemini-api CLI exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
  }

  if (isNdjson) {
    let rawText = streamedText;
    if (!rawText) {
      try {
        rawText = extractGeminiApiCliOutput(runResult.stdout);
      } catch {
        rawText = runResult.stdout.trim();
      }
      if (rawText) {
        options.onTextChunk?.(rawText);
      }
    }
    return { model, rawText, parsed: { rawText } };
  }

  const rawText = extractGeminiApiCliOutput(runResult.stdout);
  const parsed = parseJsonResponseText(rawText);
  return { model, rawText, parsed };
}

/** Execute a review via a custom local CLI binary. */
export async function invokeCustomLocalCli(
  options: InvokeReviewEngineOptions,
): Promise<InvokeReviewEngineResult> {
  const { engine, config } = options;
  const rawCommand = (engine.command ?? "").trim();
  if (!rawCommand) {
    throw new Error(`Missing command for local CLI engine "${engine.id}"`);
  }

  const baseEnv = options.env ?? process.env;
  const childEnv = buildLocalCliEnv(engine, config, baseEnv);
  const runCli = options.cliRunnerOverride ?? defaultCliRunner;

  let command = resolveLocalCliCommand(rawCommand, baseEnv);
  if (!options.cliRunnerOverride && !command) {
    throw new Error(
      `LOCAL_CLI_NOT_AVAILABLE: command "${rawCommand}" not found for engine "${engine.id}"`,
    );
  }
  if (!command) {
    command = rawCommand;
  }

  const model = (engine.model ?? "").trim();
  const args = (engine.args ?? []).map((arg) => arg.replaceAll("{{model}}", model));
  const combinedPrompt = `${options.systemPrompt}\n\n---\n\n${options.userPrompt}`;
  const timeoutMs =
    options.timeoutMs ??
    (config.mr?.timeout_sec ? config.mr.timeout_sec * 1000 : DEFAULT_ENGINE_TIMEOUT_MS);

  const isNdjson = options.outputMode === "ndjson";
  let streamedText = "";
  const runResult = await runCli({
    cli: engine.id,
    command,
    args,
    stdin: combinedPrompt,
    env: childEnv,
    timeoutMs,
    ...(options.idleTimeoutMs !== undefined ? { idleTimeoutMs: options.idleTimeoutMs } : {}),
    onActivity: options.onActivity,
    disableTimeouts: options.disableTimeouts,
    ...(options.totalTimeoutMs !== undefined ? { totalTimeoutMs: options.totalTimeoutMs } : {}),
    ...(options.cwd && fs.existsSync(options.cwd) ? { cwd: options.cwd } : {}),
    ...(options.onTextChunk
      ? {
          onStdoutChunk: (chunk) => {
            streamedText += chunk;
            options.onTextChunk?.(chunk);
          },
        }
      : {}),
    signal: options.signal,
    model,
  });

  if (runResult.exitCode !== 0) {
    const detail = redactProxyCredentials(
      runResult.stderr.trim() || runResult.stdout.trim(),
    );
    throw new Error(
      `Local CLI "${engine.name || engine.id}" exited with code ${runResult.exitCode ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
  }

  const rawText = unwrapCustomCliOutput(runResult.stdout);
  if (isNdjson) {
    if (!streamedText && rawText) {
      options.onTextChunk?.(rawText);
    }
    return { model, rawText, parsed: { rawText } };
  }
  const parsed = parseJsonResponseText(rawText);
  return { model, rawText, parsed };
}
