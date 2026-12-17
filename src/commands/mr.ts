import { parseArgs } from "node:util";
import { parseMrUrl } from "../lib/mr/url.js";
import { runUi, type UiCommandOptions } from "./ui.js";

export interface ParsedMrArgs {
  url?: string;
  uiArgs: string[];
}

export function parseMrArgs(args: readonly string[]): ParsedMrArgs {
  const { tokens } = parseArgs({
    args: [...args],
    options: {
      browser: { type: "string", multiple: true },
      port: { type: "string", multiple: true },
      foreground: { type: "boolean", multiple: true },
      "server-only": { type: "boolean", multiple: true },
      "auto-shutdown": { type: "boolean", multiple: true },
    },
    strict: false,
    tokens: true,
  });

  let url: string | undefined;
  const uiArgs: string[] = [];

  for (const token of tokens) {
    if (token.kind === "positional") {
      if (url !== undefined) {
        throw new Error(`unknown argument: ${token.value}`);
      }
      const trimmed = token.value.trim();
      if (!trimmed) {
        throw new Error("MR/PR URL must not be empty");
      }
      parseMrUrl(trimmed);
      url = trimmed;
      continue;
    }

    if (token.kind === "option-terminator") {
      throw new Error("unknown option: --");
    }

    if (!token.rawName.startsWith("--")) {
      throw new Error(`unknown argument: ${args[token.index]}`);
    }

    if (
      token.name !== "browser" &&
      token.name !== "port" &&
      token.name !== "foreground" &&
      token.name !== "server-only" &&
      token.name !== "auto-shutdown"
    ) {
      throw new Error(`unknown option: ${token.rawName}`);
    }

    if (token.name === "foreground" || token.name === "server-only" || token.name === "auto-shutdown") {
      if (token.inlineValue) {
        throw new Error(`${token.rawName} does not take a value`);
      }
      uiArgs.push(token.rawName);
      continue;
    }

    if (token.value === undefined || (!token.inlineValue && token.value.startsWith("--"))) {
      throw new Error(`${token.rawName} requires a value`);
    }
    uiArgs.push(token.rawName, token.value);
  }

  return {
    ...(url !== undefined ? { url } : {}),
    uiArgs,
  };
}

/** Handles `baton mr [url]` by launching OpenBaton UI focused on the MR Code Review tab. */
export async function runMr(args: string[], options: UiCommandOptions = {}): Promise<number> {
  const parsed = parseMrArgs(args);
  return await runUi(parsed.uiArgs, {
    ...options,
    initialTab: "__mr__",
    ...(parsed.url !== undefined ? { initialMrUrl: parsed.url } : {}),
  });
}
