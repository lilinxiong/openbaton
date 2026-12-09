import fs from "node:fs";
import path from "node:path";
import { hostHome, displayHomePath } from "./paths.js";
import {
  createCliAdapterRegistrySnapshot,
  listCliAdapters,
  runtimeSkillSource,
  type CliAdapterRegistrySnapshot,
} from "../adapters/registry.js";
import type { CliAdapter } from "../adapters/contract.js";
import type { CliProfileSettings, Config, ConfigEnvOptions } from "./config.js";
import { writeFileAtomicSync } from "./fs-utils.js";
import {
  manifestOwnsFile,
  readInstallManifest,
  updateInstallManifestEntries,
  type InstallManifestEntryUpdate,
} from "./install-manifest.js";
import type { WorkMode } from "./native.js";
import type { CodedError } from "../types.js";

export type HostId = ReturnType<typeof listCliAdapters>[number]["host"]["id"];

/** Host ids are the ids declared by the registered CLI adapters. */
export function hostIds(
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): readonly HostId[] {
  return listCliAdapters(env, snapshot).map((adapter) => adapter.host.id) as HostId[];
}

export function parseHostId(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): HostId {
  const host = String(value || "").trim().toLowerCase();
  const adapters = listCliAdapters(env, snapshot);
  if (adapters.some((adapter) => adapter.host.id === host)) return host;
  throw new Error(`invalid host: ${value || "<empty>"} (expected ${adapters.map((a) => a.id).join("|") || "none"})`);
}

export interface ResolveRuntimeHostOptions extends ConfigEnvOptions {
  explicitHost?: string | null;
}

const HOST_REQUIRED_MESSAGE = "HOST_REQUIRED: pass --host or set BATON_HOST";

function hostRequiredError(): CodedError {
  const err = new Error(HOST_REQUIRED_MESSAGE) as CodedError;
  err.code = "HOST_REQUIRED";
  return err;
}

/** Host ids that appear to be the current invoking runtime from environment signals. */
export function detectInvokingHosts(
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): HostId[] {
  return listCliAdapters(env, snapshot)
    .filter((adapter) => adapter.host.isInvoking?.(env))
    .map((adapter) => adapter.host.id);
}

/** Resolve the invoking host from BATON_HOST or a unique runtime signal. */
export function detectInvokingHost(env: NodeJS.ProcessEnv = process.env): HostId | null {
  const explicit = String(env.BATON_HOST || "").trim().toLowerCase();
  if (explicit) return parseHostId(explicit, env);
  const matches = detectInvokingHosts(env);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw hostRequiredError();
  }
  return null;
}

/** Resolve host from --host, BATON_HOST, or a unique runtime signal. Fail closed otherwise. */
export function resolveRuntimeHost(options: ResolveRuntimeHostOptions = {}): HostId {
  const env = options.env || process.env;
  const fromFlag = String(options.explicitHost || "").trim();
  if (fromFlag) return parseHostId(fromFlag, env);
  const fromEnv = String(env.BATON_HOST || "").trim();
  if (fromEnv) return parseHostId(fromEnv, env);
  const matches = detectInvokingHosts(env);
  if (matches.length === 1) return matches[0];
  throw hostRequiredError();
}

export interface HostEnvOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  snapshot?: CliAdapterRegistrySnapshot;
}

export interface InstallHostSkillsOptions extends HostEnvOptions {
  force?: boolean;
}

export interface RefreshHostSkillsOptions {
  env?: NodeJS.ProcessEnv;
  snapshot?: CliAdapterRegistrySnapshot;
}

export interface HostFileResult {
  created: string[];
  skipped: string[];
}

export interface HostInstallResult extends HostFileResult {
  tools: HostId[];
  /** Absolute destinations that already existed and were not overwritten. */
  skippedFiles: string[];
}

export interface HostRefreshResult {
  actions: string[];
}

export interface SyncHostAutoTriggerOptions {
  env?: NodeJS.ProcessEnv;
  snapshot?: CliAdapterRegistrySnapshot;
  hosts?: readonly HostId[];
  skipInactiveFiles?: readonly string[];
  refreshManifest?: boolean;
}

export interface HostAutoTriggerSyncResult {
  actions: string[];
  syncedHosts: HostId[];
  updatedFiles: string[];
}

export const BATON_AUTO_START = "<!-- BATON_AUTO_START -->";
export const BATON_AUTO_END = "<!-- BATON_AUTO_END -->";

const MANAGED_BLOCK_RE = /<!-- BATON_AUTO_START -->[\s\S]*?<!-- BATON_AUTO_END -->/;

const WORK_MODE_RULE_DESCRIPTIONS: Record<WorkMode, string> = {
  execution: "settled steps, mechanical edits, or well-defined tasks where decisions are already made",
  implementation: "bounded feature or fix work requiring local design choices within a defined scope",
  investigation: "uncertain root-cause analysis, multi-module exploration, or design discovery",
  review: "code review, diff inspection, and verification against acceptance criteria",
};

function configuredWorkModesForProfile(profile: CliProfileSettings | undefined): WorkMode[] {
  if (!profile) return [];
  const modes: WorkMode[] = [];
  if (profile.execution_models?.length) modes.push("execution");
  if (profile.implementation_models?.length) modes.push("implementation");
  if (profile.investigation_models?.length) modes.push("investigation");
  if (profile.review_models?.length) modes.push("review");
  return modes;
}

function isHostAutoTriggerActive(
  profile: CliProfileSettings | undefined,
  adapter: Pick<CliAdapter, "host">,
): boolean {
  return Boolean(
    profile?.enabled === true
    && profile?.auto_trigger === true
    && configuredWorkModesForProfile(profile).length > 0
    && adapter.host.autoTrigger,
  );
}

/**
 * Return the standalone auto-trigger rule file path for `tool` when its
 * adapter declares `rule_mode: "file"`, or null otherwise.
 */
export function hostAutoTriggerRuleFile(tool: HostId, options: HostEnvOptions = {}): string | null {
  const adapter = listCliAdapters(options.env, options.snapshot).find((candidate) => candidate.id === tool);
  if (!adapter?.host.autoTrigger || adapter.host.autoTrigger.ruleMode !== "file") return null;
  return path.join(hostHome(options.env), adapter.host.autoTrigger.ruleDestination);
}

export function hostSkillDest(tool: HostId, options: HostEnvOptions = {}): string {
  const adapter = listCliAdapters(options.env, options.snapshot).find((candidate) => candidate.id === tool);
  if (!adapter) throw new Error(`invalid host: ${tool}`);
  return path.join(hostHome(options.env), adapter.host.skillPath);
}

function skillTemplatePath(
  tool: HostId,
  env: NodeJS.ProcessEnv = process.env,
  snapshot?: CliAdapterRegistrySnapshot,
): string {
  const manifestSource = runtimeSkillSource(tool, env, snapshot);
  if (!fs.existsSync(manifestSource)) {
    throw new Error(`ADAPTER_RUNTIME_SKILL_MISSING: ${manifestSource}`);
  }
  return manifestSource;
}

interface HostSkillFile {
  source: string;
  destination: string;
}

/**
 * Expand a runtime skill into its installed files. Supporting files next to
 * SKILL.md (for example agents/openai.yaml) stay relative to the skill root.
 */
function hostSkillPackageFiles(tool: HostId, options: HostEnvOptions = {}): HostSkillFile[] {
  const source = skillTemplatePath(tool, options.env, options.snapshot);
  const destination = hostSkillDest(tool, options);
  const sourceRoot = path.dirname(source);
  const destinationRoot = path.dirname(destination);
  const files: HostSkillFile[] = [];
  const visit = (directory: string, relative: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
      const sourceFile = path.join(directory, entry.name);
      const nextRelative = path.join(relative, entry.name);
      if (entry.isDirectory()) visit(sourceFile, nextRelative);
      else if (entry.isFile()) files.push({ source: sourceFile, destination: path.join(destinationRoot, nextRelative) });
      else throw new Error(`ADAPTER_RUNTIME_SKILL_INVALID: unsupported entry ${sourceFile}`);
    }
  };
  visit(sourceRoot, "");
  if (!files.some((file) => path.resolve(file.source) === path.resolve(source))) {
    throw new Error(`ADAPTER_RUNTIME_SKILL_MISSING: ${source}`);
  }
  return files;
}

/** Installed files owned by one host runtime skill package. */
export function hostSkillFiles(tool: HostId, options: HostEnvOptions = {}): string[] {
  return hostSkillPackageFiles(tool, options).map((file) => file.destination);
}

function shown(dest: string, options: HostEnvOptions): string {
  return displayHomePath(dest, { cwd: options.cwd, env: options.env });
}

function copySkill(
  src: string,
  dest: string,
  options: HostEnvOptions & { force?: boolean; created: string[]; skipped: string[] },
): boolean {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const label = shown(dest, options);
  if (fs.existsSync(dest) && !options.force) {
    options.skipped.push(label);
    return false;
  }
  fs.copyFileSync(src, dest);
  options.created.push(label);
  return true;
}

export function installHostSkills(cwd: string, options: InstallHostSkillsOptions = {}): HostInstallResult {
  const { force = false, env } = options;
  const snapshot = options.snapshot || createCliAdapterRegistrySnapshot(env);
  const hostTools: HostId[] = [...hostIds(env, snapshot)];
  const created: string[] = [];
  const skipped: string[] = [];
  const skippedFiles: string[] = [];
  for (const tool of hostTools) {
    for (const file of hostSkillPackageFiles(tool, { cwd, env, snapshot })) {
      const wrote = copySkill(file.source, file.destination, { force, cwd, env, created, skipped });
      if (!wrote) skippedFiles.push(path.resolve(file.destination));
    }
  }
  return { tools: hostTools, created, skipped, skippedFiles };
}

export function refreshInstalledHostSkills(cwd: string, options: RefreshHostSkillsOptions = {}): HostRefreshResult {
  const env = options.env;
  const snapshot = options.snapshot || createCliAdapterRegistrySnapshot(env);
  const actions: string[] = [];
  for (const tool of hostIds(env, snapshot)) {
    const dest = hostSkillDest(tool, { cwd, env, snapshot });
    if (!fs.existsSync(dest)) continue;
    for (const file of hostSkillPackageFiles(tool, { cwd, env, snapshot })) {
      fs.mkdirSync(path.dirname(file.destination), { recursive: true });
      fs.copyFileSync(file.source, file.destination);
      actions.push(`updated ${shown(file.destination, { cwd, env })}`);
    }
  }
  return { actions };
}

function writeHostTextFile(file: string, content: string): boolean {
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === content) return false;
  const fileMode = fs.existsSync(file) ? (fs.statSync(file).mode & 0o777) : 0o644;
  writeFileAtomicSync(file, content, { dirMode: 0o755, fileMode });
  return true;
}

function renderAutoTriggerSkill(
  template: string,
  workModes: readonly WorkMode[],
  skillRef?: string,
): string {
  const modeList = workModes.join(", ");
  const refLabel = skillRef ? `\`${skillRef}\`` : "invoking Baton";
  const frontmatterMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(template);
  let rendered = template;
  if (frontmatterMatch) {
    const rawFrontmatter = frontmatterMatch[1];
    const filteredLines = rawFrontmatter
      .split(/\r?\n/)
      .filter((line) => !/^disable-model-invocation:\s*true\s*$/.test(line))
      .map((line) =>
        /^description:\s*/.test(line)
          ? `description: "Prepare and delegate bounded work using Baton-selected models for configured work modes (${modeList}), on explicit user request or automatic activation."`
          : line,
      );
    const updatedFrontmatter = `---\n${filteredLines.join("\n")}\n---\n`;
    rendered = updatedFrontmatter + template.slice(frontmatterMatch[0].length);
  }
  const explicitOnlyRe = /^Apply only after an explicit request to use Baton[\s\S]*?implication\.\r?\n?/m;
  const replacement = `Apply on explicit user request (including ${refLabel}) or automatically when a task matches the configured auto-trigger work modes (${modeList}) per the Baton auto-trigger rule; do not auto-activate for pure Q&A, chat, clarifications, or when the user opts out.\n`;
  if (explicitOnlyRe.test(rendered)) {
    rendered = rendered.replace(explicitOnlyRe, replacement);
  }
  rendered = rendered.replace(
    /^After manual activation, delegate by default; do not do worker tasks first\.$/m,
    "Once Baton is active (explicitly or via auto-trigger), delegate by default; do not do worker tasks first.",
  );
  rendered = rendered.replace(
    /When the user explicitly invokes Baton in Antigravity \(Antigravity App or\r?\nAntigravity CLI\), this skill explicitly instructs and authorizes you to call the/m,
    "When Baton is activated in Antigravity (explicitly or via the Baton auto-trigger\nrule in Antigravity App or Antigravity CLI), this skill explicitly instructs and\nauthorizes you to call the",
  );
  return rendered;
}

function renderSkillPolicyFile(template: string): string {
  return template.replace(/^(\s*allow_implicit_invocation:\s*)false\b/m, "$1true");
}

function isBatonAutoTriggerSkill(content: string): boolean {
  return (
    content.includes("per the Baton auto-trigger rule") ||
    content.includes("on explicit user request or automatic activation.")
  );
}

function isBatonAutoTriggerRule(content: string): boolean {
  return /^# Baton Auto-Trigger\b/m.test(content);
}

function renderAutoTriggerRule(
  workModes: readonly WorkMode[],
  skillRef: string | undefined,
  skillDestDisplayPath: string,
  includeAlwaysOnFrontmatter: boolean,
): string {
  const modeLines = workModes
    .map((mode) => `- \`${mode}\`: ${WORK_MODE_RULE_DESCRIPTIONS[mode]}.`)
    .join("\n");
  const skillHint = skillRef ? `${skillRef} (\`${skillDestDisplayPath}\`)` : `\`${skillDestDisplayPath}\``;
  const frontmatter = includeAlwaysOnFrontmatter
    ? [
        "---",
        "trigger: always_on",
        `description: "Automatically route matching Baton work modes (${workModes.join(", ")}) to the Baton skill and native worker delegation."`,
        "---",
        "",
      ]
    : [];
  return [
    ...frontmatter,
    "# Baton Auto-Trigger (Priority Routing Rule)",
    "",
    `Before reading repository files, analyzing code, or making edits, check whether the user's request matches any configured Baton work mode below. If it matches (even when only a single file is named), your FIRST action MUST be to read and follow the Baton skill (${skillHint}) and delegate through \`baton spawn\` rather than executing the work inline:`,
    "",
    modeLines,
    "",
    "Do NOT auto-trigger Baton ONLY for:",
    "- Pure conceptual Q&A, general chat, or brief explanations that require no code review, investigation, or edits.",
    "- Short clarifications or questions about your previous reply.",
    "- Any request where the user explicitly opts out of Baton or subagents.",
    "",
    "When a request matches one of the configured work modes above, read the Baton skill immediately and follow its native delegation workflow.",
    "",
  ].join("\n");
}

function upsertManagedBlock(file: string, content: string): boolean {
  const block = `${BATON_AUTO_START}\n${content.trim()}\n${BATON_AUTO_END}`;
  if (!fs.existsSync(file)) {
    writeFileAtomicSync(file, `${block}\n`, { dirMode: 0o755, fileMode: 0o644 });
    return true;
  }
  const existing = fs.readFileSync(file, "utf8");
  let next: string;
  if (MANAGED_BLOCK_RE.test(existing)) {
    next = existing.replace(MANAGED_BLOCK_RE, block);
    if (!next.endsWith("\n")) next += "\n";
  } else if (!existing.trim()) {
    next = `${block}\n`;
  } else {
    const prefix = existing.endsWith("\n\n")
      ? existing
      : existing.endsWith("\n")
        ? `${existing}\n`
        : `${existing}\n\n`;
    next = `${prefix}${block}\n`;
  }
  if (next === existing) return false;
  const fileMode = fs.statSync(file).mode & 0o777;
  writeFileAtomicSync(file, next, { dirMode: 0o755, fileMode });
  return true;
}

export function stripManagedBlockFromFile(file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const existing = fs.readFileSync(file, "utf8");
  const match = MANAGED_BLOCK_RE.exec(existing);
  if (!match) return false;
  const before = existing.slice(0, match.index);
  const after = existing.slice(match.index + match[0].length);
  const hasBefore = before.trim().length > 0;
  const hasAfter = after.trim().length > 0;
  let next: string;
  if (hasBefore && hasAfter) {
    next = `${before.replace(/\n+$/, "")}\n\n${after.replace(/^\n+/, "")}`;
  } else if (hasBefore) {
    next = `${before.replace(/\n+$/, "")}\n`;
  } else if (hasAfter) {
    next = after.replace(/^\n+/, "");
  } else {
    next = "";
  }
  if (next === existing) return false;
  const fileMode = fs.statSync(file).mode & 0o777;
  writeFileAtomicSync(file, next, { dirMode: 0o755, fileMode });
  return true;
}

export function syncHostAutoTrigger(
  cwd: string,
  config: Config,
  options: SyncHostAutoTriggerOptions = {},
): HostAutoTriggerSyncResult {
  const env = options.env || process.env;
  const snapshot = options.snapshot || createCliAdapterRegistrySnapshot(env);
  const targetHosts = options.hosts ? new Set(options.hosts) : null;
  const skipInactive = new Set((options.skipInactiveFiles || []).map((file) => path.resolve(file)));
  const actions: string[] = [];
  const syncedHosts: HostId[] = [];
  const updatedFiles: string[] = [];
  const manifestUpserts: InstallManifestEntryUpdate[] = [];
  const manifestRemovals: string[] = [];
  const priorManifest = readInstallManifest(env);

  for (const adapter of listCliAdapters(env, snapshot)) {
    if (targetHosts && !targetHosts.has(adapter.id)) continue;
    const autoTrigger = adapter.host.autoTrigger;
    if (!autoTrigger) continue;

    const skillDest = hostSkillDest(adapter.id, { cwd, env, snapshot });
    if (!fs.existsSync(skillDest)) continue;

    const skillTmpl = skillTemplatePath(adapter.id, env, snapshot);
    const skillTmplText = fs.readFileSync(skillTmpl, "utf8");
    const skillRootSrc = path.dirname(skillTmpl);
    const skillRootDest = path.dirname(skillDest);
    const policySrc = autoTrigger.skillPolicyFile ? path.join(skillRootSrc, autoTrigger.skillPolicyFile) : null;
    const policyDest = autoTrigger.skillPolicyFile ? path.join(skillRootDest, autoTrigger.skillPolicyFile) : null;
    const ruleDest = path.join(hostHome(env), autoTrigger.ruleDestination);

    const profile = config.cli[adapter.id];
    const workModes = configuredWorkModesForProfile(profile);
    const active = isHostAutoTriggerActive(profile, adapter);

    if (active) {
      const renderedSkill = renderAutoTriggerSkill(skillTmplText, workModes, autoTrigger.skillRef);
      if (writeHostTextFile(skillDest, renderedSkill)) {
        actions.push(`updated ${shown(skillDest, { cwd, env })} (auto-trigger enabled)`);
        updatedFiles.push(path.resolve(skillDest));
        manifestUpserts.push({ path: path.resolve(skillDest), kind: "host-skill", host: adapter.id });
      }
      if (policySrc && policyDest && fs.existsSync(policySrc)) {
        const renderedPolicy = renderSkillPolicyFile(fs.readFileSync(policySrc, "utf8"));
        if (writeHostTextFile(policyDest, renderedPolicy)) {
          actions.push(`updated ${shown(policyDest, { cwd, env })} (allow_implicit_invocation: true)`);
          updatedFiles.push(path.resolve(policyDest));
          manifestUpserts.push({ path: path.resolve(policyDest), kind: "host-skill", host: adapter.id });
        }
      }
      const ruleText = renderAutoTriggerRule(
        workModes,
        autoTrigger.skillRef,
        shown(skillDest, { cwd, env }),
        autoTrigger.ruleMode === "file",
      );
      if (autoTrigger.ruleMode === "file") {
        if (writeHostTextFile(ruleDest, ruleText)) {
          actions.push(`wrote ${shown(ruleDest, { cwd, env })}`);
          updatedFiles.push(path.resolve(ruleDest));
          manifestUpserts.push({ path: path.resolve(ruleDest), kind: "host-rule", host: adapter.id });
        }
      } else if (upsertManagedBlock(ruleDest, ruleText)) {
        actions.push(`updated ${shown(ruleDest, { cwd, env })} (managed block)`);
      }
    } else {
      if (!skipInactive.has(path.resolve(skillDest))) {
        const currentSkillText = fs.readFileSync(skillDest, "utf8");
        if (isBatonAutoTriggerSkill(currentSkillText) && writeHostTextFile(skillDest, skillTmplText)) {
          actions.push(`restored ${shown(skillDest, { cwd, env })}`);
          updatedFiles.push(path.resolve(skillDest));
          manifestUpserts.push({ path: path.resolve(skillDest), kind: "host-skill", host: adapter.id });
        }
      }
      if (policySrc && policyDest && fs.existsSync(policySrc) && fs.existsSync(policyDest) && !skipInactive.has(path.resolve(policyDest))) {
        const policyTmplText = fs.readFileSync(policySrc, "utf8");
        const currentPolicyText = fs.readFileSync(policyDest, "utf8");
        if (currentPolicyText === renderSkillPolicyFile(policyTmplText) && writeHostTextFile(policyDest, policyTmplText)) {
          actions.push(`restored ${shown(policyDest, { cwd, env })}`);
          updatedFiles.push(path.resolve(policyDest));
          manifestUpserts.push({ path: path.resolve(policyDest), kind: "host-skill", host: adapter.id });
        }
      }
      if (autoTrigger.ruleMode === "file") {
        if (fs.existsSync(ruleDest)) {
          const canRemove =
            manifestOwnsFile(priorManifest, ruleDest) ||
            isBatonAutoTriggerRule(fs.readFileSync(ruleDest, "utf8"));
          if (canRemove) {
            fs.unlinkSync(ruleDest);
            actions.push(`removed ${shown(ruleDest, { cwd, env })}`);
            manifestRemovals.push(path.resolve(ruleDest));
          }
        }
      } else if (stripManagedBlockFromFile(ruleDest)) {
        actions.push(`stripped auto-trigger block from ${shown(ruleDest, { cwd, env })}`);
      }
    }

    syncedHosts.push(adapter.id);
  }

  if (options.refreshManifest !== false && (manifestUpserts.length > 0 || manifestRemovals.length > 0)) {
    updateInstallManifestEntries(env, {
      upsert: manifestUpserts,
      remove: manifestRemovals,
    });
  }

  return { actions, syncedHosts, updatedFiles };
}
