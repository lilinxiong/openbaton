import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BATON_DIR = ".baton";
export const CONFIG_NAME = "config.toml";
export const SKILL_NAME = "SKILL.md";
export const MR_SECRETS_NAME = "mr-secrets.json";
export const MR_DB_NAME = "mr-review.sqlite";
export const MR_REVIEWS_DIR_NAME = "mr-reviews";

export function hostHome(env?: NodeJS.ProcessEnv): string {
  const source = env || process.env;
  return source.HOME || source.USERPROFILE || os.homedir();
}
export function batonHomeDir(env?: NodeJS.ProcessEnv): string {
  return path.join(hostHome(env), BATON_DIR);
}
export function configPath(
  _cwd: string,
  { env }: { env?: NodeJS.ProcessEnv } = {},
): string {
  return path.join(batonHomeDir(env), CONFIG_NAME);
}
export function skillPath(
  _cwd: string,
  { env }: { env?: NodeJS.ProcessEnv } = {},
): string {
  return path.join(batonHomeDir(env), SKILL_NAME);
}
export function mrSecretsPath(
  homeDirOrOptions?: string | { env?: NodeJS.ProcessEnv },
  options?: { env?: NodeJS.ProcessEnv },
): string {
  if (typeof homeDirOrOptions === "string") {
    return path.join(homeDirOrOptions, BATON_DIR, MR_SECRETS_NAME);
  }
  const env = homeDirOrOptions?.env ?? options?.env;
  return path.join(batonHomeDir(env), MR_SECRETS_NAME);
}
export function mrDbPath(
  homeDirOrOptions?: string | { env?: NodeJS.ProcessEnv },
  options?: { env?: NodeJS.ProcessEnv },
): string {
  if (typeof homeDirOrOptions === "string") {
    return path.join(homeDirOrOptions, BATON_DIR, MR_DB_NAME);
  }
  const env = homeDirOrOptions?.env ?? options?.env;
  return path.join(batonHomeDir(env), MR_DB_NAME);
}
export function mrReviewsDir(
  homeDirOrOptions?: string | { env?: NodeJS.ProcessEnv },
  options?: { env?: NodeJS.ProcessEnv },
): string {
  if (typeof homeDirOrOptions === "string") {
    return path.join(homeDirOrOptions, BATON_DIR, MR_REVIEWS_DIR_NAME);
  }
  const env = homeDirOrOptions?.env ?? options?.env;
  return path.join(batonHomeDir(env), MR_REVIEWS_DIR_NAME);
}
export function packageRoot(): string {
  const candidate = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../..",
  );
  if (path.basename(candidate) === "dist") {
    const parent = path.dirname(candidate);
    if (fs.existsSync(path.join(parent, "package.json"))) return parent;
  }
  return candidate;
}
export function displayHomePath(
  destination: string,
  { cwd, env }: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): string {
  const relative = path.relative(hostHome(env), destination);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative))
    return `~/${relative.replaceAll("\\\\", "/")}`;
  return cwd ? path.relative(cwd, destination) || destination : destination;
}
