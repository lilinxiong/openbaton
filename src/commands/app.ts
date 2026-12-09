import path from "node:path";
import { one, parseFlags } from "../lib/args.js";
import {
  installMacOsAppBundle,
  openMacOsAppBundle,
  uninstallMacOsAppBundle,
  type OpenMacOsAppOptions,
} from "../lib/macos-app.js";
import type { WritableLike } from "../types.js";

export interface AppCommandOptions {
  cwd?: string;
  stdout?: WritableLike;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  version?: string;
  logoPath?: string;
  openImpl?: OpenMacOsAppOptions["openImpl"];
}

function resolveOptionalDir(cwd: string, rawDir: string | undefined): string | undefined {
  if (rawDir === undefined) return undefined;
  const trimmed = rawDir.trim();
  if (!trimmed) {
    throw new Error("--dir must not be empty");
  }
  return path.resolve(cwd, trimmed);
}

const APP_USAGE = "usage: baton app <install|uninstall|open> [--dir <path>] [--open] [--json]";

/** Handles `baton app <install|uninstall|open>` commands for the standalone macOS app. */
export async function runApp(args: string[], options: AppCommandOptions = {}): Promise<number> {
  const cwd = options.cwd || process.cwd();
  const stdout = options.stdout || process.stdout;
  const env = options.env || process.env;
  const platform = options.platform || process.platform;
  const sub = args[0];

  if (sub !== "install" && sub !== "uninstall" && sub !== "open") {
    throw new Error(APP_USAGE);
  }

  const boolFlags = sub === "install" ? ["open", "json"] : ["json"];
  const flags = parseFlags(args.slice(1), ["dir"], boolFlags, {
    argumentLabel: `unknown app ${sub} argument`,
  });
  const dir = resolveOptionalDir(cwd, one(flags, "dir"));
  const json = Boolean(flags.json);

  let payload: unknown;
  let text: string;

  if (sub === "install") {
    const shouldOpen = Boolean(flags.open);
    const installed = installMacOsAppBundle({
      dir,
      env,
      platform,
      logoPath: options.logoPath,
      version: options.version,
    });
    if (shouldOpen) {
      openMacOsAppBundle({
        dir,
        env,
        platform,
        openImpl: options.openImpl,
      });
    }
    payload = { ...installed, opened: shouldOpen };
    text =
      `${installed.rebuilt ? "Installed" : "Updated"} ${installed.appDir}\n` +
      `  executable: ${installed.executable}\n` +
      `  launcher:   ${installed.launcherPath}\n` +
      (shouldOpen ? "  opened:     yes\n" : "");
  } else if (sub === "uninstall") {
    const result = uninstallMacOsAppBundle({ dir, env, platform });
    payload = result;
    text = result.removed
      ? `Removed ${result.appDir}\n`
      : `OpenBaton.app is not installed at ${result.appDir}\n`;
  } else {
    const result = openMacOsAppBundle({
      dir,
      env,
      platform,
      openImpl: options.openImpl,
    });
    payload = result;
    text = `Opened ${result.appDir}\n`;
  }

  stdout.write(json ? `${JSON.stringify(payload, null, 2)}\n` : text);
  return 0;
}
