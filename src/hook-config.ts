import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { CliError } from "./errors.js";

export type HookAgent = "codex" | "claude" | "cursor" | "hermes" | "topchester" | "antigravity";

export interface HookAgentDefinition {
  readonly agent: HookAgent;
  readonly configPath: (homeDirectory: string) => string;
  readonly defaultTimeoutSeconds: number;
  readonly statusMessage: string;
}

export interface InstallHookOptions {
  readonly model?: string | undefined;
}

export interface HookConfigFileOptions extends InstallHookOptions {
  readonly configPath?: string | undefined;
  readonly dryRun?: boolean | undefined;
  readonly homeDirectory?: string | undefined;
}

export interface HookTransformPlan {
  readonly action: "install" | "already-installed" | "uninstall" | "not-installed";
  readonly agent: HookAgent;
  readonly changed: boolean;
  readonly command?: string | undefined;
  readonly config: HookConfigObject;
  readonly summary: string;
}

export interface HookConfigFilePlan extends HookTransformPlan {
  readonly dryRun: boolean;
  readonly targetPath: string;
  readonly willWrite: boolean;
}

export interface HookStatus {
  readonly agent: HookAgent;
  readonly command?: string | undefined;
  readonly installed: boolean;
  readonly commandMatchesExpected: boolean;
}

export type HookConfigObject = Record<string, unknown>;

interface StopHookLocation {
  readonly eventKey: "Stop" | "SessionStart" | "stop" | "post_llm_call";
  readonly format: "grouped" | "direct" | "hermes";
  readonly groupIndex: number;
  readonly hookIndex: number;
  readonly hook: HookConfigObject;
}

const ANTIGRAVITY_HOOK_NAME = "clankerlog";

export const HOOK_AGENT_DEFINITIONS: Record<HookAgent, HookAgentDefinition> = {
  antigravity: {
    agent: "antigravity",
    configPath: (homeDirectory: string) =>
      path.join(homeDirectory, ".gemini", "config", "hooks.json"),
    defaultTimeoutSeconds: 10,
    statusMessage: "Sending ClankerLog clank",
  },
  claude: {
    agent: "claude",
    configPath: (homeDirectory: string) => path.join(homeDirectory, ".claude", "settings.json"),
    defaultTimeoutSeconds: 10,
    statusMessage: "Sending ClankerLog clank",
  },
  codex: {
    agent: "codex",
    configPath: (homeDirectory: string) => path.join(homeDirectory, ".codex", "hooks.json"),
    defaultTimeoutSeconds: 10,
    statusMessage: "Sending ClankerLog clank",
  },
  cursor: {
    agent: "cursor",
    configPath: (homeDirectory: string) => path.join(homeDirectory, ".cursor", "hooks.json"),
    defaultTimeoutSeconds: 10,
    statusMessage: "Sending ClankerLog clank",
  },
  hermes: {
    agent: "hermes",
    configPath: (homeDirectory: string) => path.join(homeDirectory, ".hermes", "config.yaml"),
    defaultTimeoutSeconds: 10,
    statusMessage: "Sending ClankerLog clank",
  },
  topchester: {
    agent: "topchester",
    configPath: (homeDirectory: string) =>
      path.join(homeDirectory, ".config", "topchester", "config.jsonc"),
    defaultTimeoutSeconds: 10,
    statusMessage: "Sending ClankerLog clank",
  },
};

export function planInstallHook(
  config: unknown,
  agent: HookAgent,
  options: InstallHookOptions = {},
): HookTransformPlan {
  const source = validateHookConfig(config, agent);
  const command = buildHookCommand(agent, options);
  const status = getHookStatus(source, agent);

  if (agent === "antigravity") {
    return planInstallAntigravityHook(source, command, status);
  }

  if (agent === "claude") {
    return planInstallClaudeHook(source, command);
  }

  if (status.installed) {
    return {
      action: "already-installed",
      agent,
      changed: false,
      command: status.command ?? command,
      config: source,
      summary: `ClankerLog ${agent} Stop hook is already installed.`,
    };
  }

  const nextConfig = cloneHookConfig(source);
  const hooks = ensureObjectProperty(nextConfig, "hooks");

  if (isDirectStopAgent(agent)) {
    const stop = ensureDirectStopHooks(hooks, directStopKey(agent));
    stop.push(buildHookObject(agent, command));

    return {
      action: "install",
      agent,
      changed: true,
      command,
      config: nextConfig,
      summary: `Install ClankerLog ${agent} Stop hook.`,
    };
  }

  const stop = ensureStopGroups(hooks);
  const group = stop[0] ?? { hooks: [] };
  const groupHooks = getGroupHooks(group);

  if (!stop[0]) {
    stop.push(group);
  }

  groupHooks.push(buildHookObject(agent, command));

  return {
    action: "install",
    agent,
    changed: true,
    command,
    config: nextConfig,
    summary: `Install ClankerLog ${agent} Stop hook.`,
  };
}

export async function installHookConfig(
  agent: HookAgent,
  options: HookConfigFileOptions = {},
): Promise<HookConfigFilePlan> {
  const targetPath = resolveHookConfigPath(agent, options);
  const config = await loadHookConfigFile(targetPath, agent);
  const plan = planInstallHook(config, agent, options);
  return applyHookConfigFilePlan(targetPath, plan, options.dryRun ?? false);
}

export function planUninstallHook(config: unknown, agent: HookAgent): HookTransformPlan {
  const source = validateHookConfig(config, agent);
  if (agent === "antigravity") {
    return planUninstallAntigravityHook(source);
  }

  const locations = findClankerLogHooks(source, agent);

  if (locations.length === 0) {
    return {
      action: "not-installed",
      agent,
      changed: false,
      config: source,
      summary: `ClankerLog ${agent} Stop hook is not installed.`,
    };
  }

  const nextConfig = cloneHookConfig(source);
  const hooks = nextConfig.hooks as HookConfigObject;

  for (const location of locations.toReversed()) {
    if (location.format === "direct" || location.format === "hermes") {
      const stop = hooks[directStopKey(agent)] as HookConfigObject[];
      stop.splice(location.hookIndex, 1);
    } else {
      const stop = hooks[location.eventKey] as HookConfigObject[];
      const group = stop[location.groupIndex] as HookConfigObject;
      const groupHooks = group.hooks as HookConfigObject[];
      groupHooks.splice(location.hookIndex, 1);
    }
  }

  return {
    action: "uninstall",
    agent,
    changed: true,
    command: getHookCommand(locations[0]?.hook),
    config: nextConfig,
    summary: `Remove ClankerLog ${agent} Stop hook.`,
  };
}

export async function uninstallHookConfig(
  agent: HookAgent,
  options: HookConfigFileOptions = {},
): Promise<HookConfigFilePlan> {
  const targetPath = resolveHookConfigPath(agent, options);
  const config = await loadHookConfigFile(targetPath, agent);
  const plan = planUninstallHook(config, agent);
  return applyHookConfigFilePlan(targetPath, plan, options.dryRun ?? false);
}

export function getHookStatus(config: unknown, agent: HookAgent): HookStatus {
  const source = validateHookConfig(config, agent);
  const hook =
    agent === "antigravity"
      ? findAntigravityHooks(source)[0]?.hook
      : findClankerLogHooks(source, agent)[0]?.hook;
  const command = getHookCommand(hook);

  return {
    agent,
    command,
    commandMatchesExpected: hook ? isExpectedClankerLogHook(hook, agent) : false,
    installed: Boolean(hook),
  };
}

export async function getHookConfigStatus(
  agent: HookAgent,
  options: HookConfigFileOptions = {},
): Promise<HookStatus & { readonly targetPath: string }> {
  const targetPath = resolveHookConfigPath(agent, options);
  const config = await loadHookConfigFile(targetPath, agent);

  return {
    ...getHookStatus(config, agent),
    targetPath,
  };
}

export function resolveHookConfigPath(
  agent: HookAgent,
  options: Pick<HookConfigFileOptions, "configPath" | "homeDirectory"> = {},
): string {
  if (options.configPath) {
    return path.resolve(options.configPath);
  }

  return HOOK_AGENT_DEFINITIONS[agent].configPath(options.homeDirectory ?? homedir());
}

export async function loadHookConfigFile(
  configPath: string,
  agent: HookAgent = "codex",
): Promise<HookConfigObject> {
  if (!(await fileExists(configPath))) {
    return {};
  }

  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    throw new CliError(`Could not read hook config at ${configPath}: ${formatCause(error)}.`);
  }

  let parsed: unknown;
  try {
    parsed = raw.trim() ? parseHookConfigContent(raw, agent) : {};
  } catch {
    throw new CliError(`Hook config at ${configPath} is not valid ${configFormat(agent)}.`);
  }

  try {
    return validateHookConfig(parsed, agent);
  } catch (error) {
    throw new CliError(`Hook config at ${configPath} is unsupported: ${formatCause(error)}.`);
  }
}

export async function writeHookConfigFileAtomic(
  configPath: string,
  config: HookConfigObject,
  agent: HookAgent = "codex",
): Promise<void> {
  await mkdir(path.dirname(configPath), { mode: 0o700, recursive: true });

  const tempPath = path.join(
    path.dirname(configPath),
    `.${path.basename(configPath)}.${randomUUID()}.tmp`,
  );

  try {
    await writeFile(tempPath, serializeHookConfigContent(config, agent), { mode: 0o600 });
    await rename(tempPath, configPath);
  } catch (error) {
    await rm(tempPath, { force: true });
    throw new CliError(`Could not write hook config at ${configPath}: ${formatCause(error)}.`);
  }
}

export function buildHookCommand(agent: HookAgent, options: InstallHookOptions = {}): string {
  if (agent === "codex") {
    return "clankerlog hook codex stop";
  }

  if (agent === "cursor") {
    const modelPrefix = options.model?.trim()
      ? `CLANKERLOG_MODEL=${shellQuote(options.model.trim())} `
      : "";
    return `${modelPrefix}clankerlog hook cursor stop`;
  }

  if (agent === "hermes") {
    return "clankerlog hook hermes stop";
  }

  if (agent === "topchester") {
    return "clankerlog hook topchester stop";
  }

  if (agent === "antigravity") {
    return "clankerlog hook antigravity stop";
  }

  const model = options.model?.trim();
  const modelPrefix = model ? `CLANKERLOG_MODEL=${shellQuote(model)} ` : "";
  return `${modelPrefix}clankerlog hook claude stop`;
}

function buildClaudeSessionStartCommand(): string {
  return "clankerlog hook claude session-start";
}

async function applyHookConfigFilePlan(
  targetPath: string,
  plan: HookTransformPlan,
  dryRun: boolean,
): Promise<HookConfigFilePlan> {
  if (plan.changed && !dryRun) {
    await writeHookConfigFileAtomic(targetPath, plan.config, plan.agent);
  }

  return {
    ...plan,
    dryRun,
    targetPath,
    willWrite: plan.changed,
  };
}

export function validateHookConfig(config: unknown, agent?: HookAgent): HookConfigObject {
  if (!isPlainObject(config)) {
    throw new CliError("Hook config must be a JSON object.");
  }

  if (agent === "antigravity") {
    return validateAntigravityHookConfig(config);
  }

  const hooks = config.hooks;
  if (hooks === undefined) {
    return config;
  }

  if (!isPlainObject(hooks)) {
    throw new CliError("Hook config `hooks` must be a JSON object.");
  }

  const stop = hooks.Stop;
  if (stop !== undefined) {
    validateGroupedHookEntries(stop, "Stop");
  }

  const sessionStart = hooks.SessionStart;
  if (sessionStart !== undefined) {
    validateGroupedHookEntries(sessionStart, "SessionStart");
  }

  for (const key of ["stop", "post_llm_call"]) {
    const directStop = hooks[key];
    if (directStop === undefined) {
      continue;
    }

    if (!Array.isArray(directStop)) {
      throw new CliError(`Hook config \`hooks.${key}\` must be an array.`);
    }

    for (const [hookIndex, hook] of directStop.entries()) {
      if (!isPlainObject(hook)) {
        throw new CliError(`Hook config \`hooks.${key}[${hookIndex}]\` must be an object.`);
      }
    }
  }

  return config;
}

function planInstallClaudeHook(source: HookConfigObject, command: string): HookTransformPlan {
  const locations = findClankerLogHooks(source, "claude");
  const hasStop = locations.some((location) => location.eventKey === "Stop");
  const hasSessionStart = locations.some((location) => location.eventKey === "SessionStart");

  if (hasStop && hasSessionStart) {
    return {
      action: "already-installed",
      agent: "claude",
      changed: false,
      command,
      config: source,
      summary: "ClankerLog claude Stop hook is already installed.",
    };
  }

  const nextConfig = cloneHookConfig(source);
  const hooks = ensureObjectProperty(nextConfig, "hooks");

  if (!hasSessionStart) {
    appendGroupedHook(
      hooks,
      "SessionStart",
      buildHookObject("claude", buildClaudeSessionStartCommand()),
    );
  }

  if (!hasStop) {
    appendGroupedHook(hooks, "Stop", buildHookObject("claude", command));
  }

  return {
    action: "install",
    agent: "claude",
    changed: true,
    command,
    config: nextConfig,
    summary: "Install ClankerLog claude Stop hook.",
  };
}

function validateGroupedHookEntries(value: unknown, key: "Stop" | "SessionStart"): void {
  if (!Array.isArray(value)) {
    throw new CliError(`Hook config \`hooks.${key}\` must be an array.`);
  }

  for (const [entryIndex, entry] of value.entries()) {
    if (!isPlainObject(entry)) {
      throw new CliError(`Hook config \`hooks.${key}[${entryIndex}]\` must be an object.`);
    }

    if (typeof entry.command === "string") {
      continue;
    }

    if (!Array.isArray(entry.hooks)) {
      throw new CliError(`Hook config \`hooks.${key}[${entryIndex}].hooks\` must be an array.`);
    }

    for (const [hookIndex, hook] of entry.hooks.entries()) {
      if (!isPlainObject(hook)) {
        throw new CliError(
          `Hook config \`hooks.${key}[${entryIndex}].hooks[${hookIndex}]\` must be an object.`,
        );
      }
    }
  }
}

function buildHookObject(agent: HookAgent, command: string): HookConfigObject {
  if (agent === "antigravity") {
    return {
      type: "command",
      command,
      timeout: HOOK_AGENT_DEFINITIONS.antigravity.defaultTimeoutSeconds,
    };
  }

  if (agent === "cursor") {
    return {
      command,
    };
  }

  if (agent === "hermes") {
    return {
      command,
      timeout: HOOK_AGENT_DEFINITIONS.hermes.defaultTimeoutSeconds,
    };
  }

  if (agent === "topchester") {
    return {
      command,
      timeoutMs: HOOK_AGENT_DEFINITIONS.topchester.defaultTimeoutSeconds * 1000,
    };
  }

  const definition = HOOK_AGENT_DEFINITIONS[agent];

  return {
    type: "command",
    command,
    timeout: definition.defaultTimeoutSeconds,
    statusMessage: definition.statusMessage,
  };
}

function ensureObjectProperty(target: HookConfigObject, key: string): HookConfigObject {
  const value = target[key];
  if (isPlainObject(value)) {
    return value;
  }

  const next: HookConfigObject = {};
  target[key] = next;
  return next;
}

function ensureStopGroups(hooks: HookConfigObject): HookConfigObject[] {
  const stop = hooks.Stop;
  if (Array.isArray(stop)) {
    return stop;
  }

  const next: HookConfigObject[] = [];
  hooks.Stop = next;
  return next;
}

function appendGroupedHook(
  hooks: HookConfigObject,
  key: "Stop" | "SessionStart",
  hook: HookConfigObject,
): void {
  const groups = ensureGroupedHooks(hooks, key);
  const group = groups[0] ?? { hooks: [] };
  const groupHooks = getGroupHooks(group);

  if (!groups[0]) {
    groups.push(group);
  }

  groupHooks.push(hook);
}

function ensureGroupedHooks(
  hooks: HookConfigObject,
  key: "Stop" | "SessionStart",
): HookConfigObject[] {
  const value = hooks[key];
  if (Array.isArray(value)) {
    return value;
  }

  const next: HookConfigObject[] = [];
  hooks[key] = next;
  return next;
}

function ensureDirectStopHooks(hooks: HookConfigObject, key: string): HookConfigObject[] {
  const stop = hooks[key];
  if (Array.isArray(stop)) {
    return stop;
  }

  const next: HookConfigObject[] = [];
  hooks[key] = next;
  return next;
}

function getGroupHooks(group: HookConfigObject): HookConfigObject[] {
  if (Array.isArray(group.hooks)) {
    return group.hooks as HookConfigObject[];
  }

  const hooks: HookConfigObject[] = [];
  group.hooks = hooks;
  return hooks;
}

function findClankerLogHooks(config: HookConfigObject, agent: HookAgent): StopHookLocation[] {
  const hooks = config.hooks;
  if (!isPlainObject(hooks)) {
    return [];
  }

  const locations: StopHookLocation[] = [];

  if (isDirectStopAgent(agent) && Array.isArray(hooks[directStopKey(agent)])) {
    for (const [hookIndex, hook] of (hooks[directStopKey(agent)] as HookConfigObject[]).entries()) {
      if (isPlainObject(hook) && isClankerLogHook(hook, agent)) {
        locations.push({
          eventKey: directStopKey(agent),
          format: agent === "hermes" ? "hermes" : "direct",
          groupIndex: -1,
          hookIndex,
          hook,
        });
      }
    }

    return locations;
  }

  for (const eventKey of ["Stop", "SessionStart"] as const) {
    if (!Array.isArray(hooks[eventKey])) {
      continue;
    }

    for (const [groupIndex, group] of hooks[eventKey].entries()) {
      const groupHooks = (group as HookConfigObject).hooks;
      if (!Array.isArray(groupHooks)) {
        continue;
      }

      for (const [hookIndex, hook] of groupHooks.entries()) {
        if (isPlainObject(hook) && isClankerLogHook(hook, agent)) {
          locations.push({ eventKey, format: "grouped", groupIndex, hookIndex, hook });
        }
      }
    }
  }

  return locations;
}

function isClankerLogHook(hook: HookConfigObject, agent: HookAgent): boolean {
  const marker = hook.clankerlog;
  if (isPlainObject(marker) && marker.agent === agent && marker.version === 1) {
    return true;
  }

  return isExpectedClankerLogHook(hook, agent) || isLegacyClankerLogHook(hook, agent);
}

function isExpectedClankerLogHook(hook: HookConfigObject, agent: HookAgent): boolean {
  if (!isDirectStopAgent(agent) && hook.type !== "command") {
    return false;
  }

  if (
    !isDirectStopAgent(agent) &&
    hook.statusMessage !== HOOK_AGENT_DEFINITIONS[agent].statusMessage
  ) {
    return false;
  }

  const command = getHookCommand(hook);
  if (!command) {
    return false;
  }

  if (agent === "codex") {
    return command === buildHookCommand("codex");
  }

  if (agent === "cursor") {
    return (
      command === buildHookCommand("cursor") ||
      /^CLANKERLOG_MODEL=(?:'([^']|'\\'')+'|[^ ]+) clankerlog hook cursor stop$/.test(command)
    );
  }

  if (agent === "hermes") {
    return command === buildHookCommand("hermes");
  }

  if (agent === "topchester") {
    return command === buildHookCommand("topchester");
  }

  if (agent === "antigravity") {
    return command === buildHookCommand("antigravity");
  }

  return (
    command === buildHookCommand("claude") ||
    command === buildClaudeSessionStartCommand() ||
    /^CLANKERLOG_MODEL=(?:'([^']|'\\'')+'|[^ ]+) clankerlog hook claude stop$/.test(command)
  );
}

function isLegacyClankerLogHook(hook: HookConfigObject, agent: HookAgent): boolean {
  const command = getHookCommand(hook);
  if (!command) {
    return false;
  }

  if (agent === "codex") {
    return command === "CLANKERLOG_AGENT=codex clankerlog hook codex stop";
  }

  if (agent === "cursor") {
    return (
      command === "CLANKERLOG_AGENT=cursor clankerlog hook cursor stop" ||
      /^CLANKERLOG_AGENT=cursor CLANKERLOG_MODEL=(?:'([^']|'\\'')+'|[^ ]+) clankerlog hook cursor stop$/.test(
        command,
      )
    );
  }

  if (agent === "claude") {
    return /^CLANKERLOG_AGENT=claude CLANKERLOG_MODEL=(?:'([^']|'\\'')+'|[^ ]+) clankerlog hook claude stop$/.test(
      command,
    );
  }

  if (agent === "hermes") {
    return /^CLANKERLOG_AGENT=hermes(?: CLANKERLOG_MODEL=(?:'([^']|'\\'')+'|[^ ]+))? (?:\/Users\/kodi\/\.local\/bin\/clankerlog-dev|clankerlog) hook hermes stop$/.test(
      command,
    );
  }

  if (agent === "topchester") {
    return /^CLANKERLOG_AGENT=topchester(?: CLANKERLOG_MODEL=(?:'([^']|'\\'')+'|[^ ]+))? (?:\/Users\/kodi\/\.local\/bin\/clankerlog-dev|clankerlog) hook topchester stop$/.test(
      command,
    );
  }

  return false;
}

function getHookCommand(hook: HookConfigObject | undefined): string | undefined {
  return typeof hook?.command === "string" ? hook.command : undefined;
}

function cloneHookConfig(config: HookConfigObject): HookConfigObject {
  return structuredClone(config) as HookConfigObject;
}

function isPlainObject(value: unknown): value is HookConfigObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function directStopKey(agent: HookAgent): "stop" | "post_llm_call" | "Stop" {
  if (agent === "hermes") {
    return "post_llm_call";
  }

  if (agent === "topchester") {
    return "Stop";
  }

  return "stop";
}

function parseHookConfigContent(raw: string, agent: HookAgent): unknown {
  if (agent === "hermes") {
    return parseYaml(raw);
  }

  if (agent === "topchester") {
    return JSON.parse(stripJsonc(raw));
  }

  return JSON.parse(raw);
}

function serializeHookConfigContent(config: HookConfigObject, agent: HookAgent): string {
  if (agent === "hermes") {
    return stringifyYaml(config, { lineWidth: 0 });
  }

  return `${JSON.stringify(config, null, 2)}\n`;
}

function configFormat(agent: HookAgent): "JSON" | "YAML" {
  return agent === "hermes" ? "YAML" : "JSON";
}

function isDirectStopAgent(agent: HookAgent): boolean {
  if (agent === "antigravity") {
    return true;
  }

  return agent === "cursor" || agent === "hermes" || agent === "topchester";
}

function stripJsonc(raw: string): string {
  let result = "";
  let inString = false;
  let quote: '"' | "'" | undefined;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index] as string;
    const next = raw[index + 1];

    if (inLineComment) {
      if (char === "\n" || char === "\r") {
        inLineComment = false;
        result += char;
      }
      continue;
    }

    if (inBlockComment) {
      if (char === "*" && next === "/") {
        inBlockComment = false;
        index += 1;
      }
      continue;
    }

    if (inString) {
      result += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === quote) {
        inString = false;
        quote = undefined;
      }
      continue;
    }

    if ((char === '"' || char === "'") && !inString) {
      inString = true;
      quote = char;
      result += char;
      continue;
    }

    if (char === "/" && next === "/") {
      inLineComment = true;
      index += 1;
      continue;
    }

    if (char === "/" && next === "*") {
      inBlockComment = true;
      index += 1;
      continue;
    }

    result += char;
  }

  return result.replaceAll(/,\s*([}\]])/g, "$1");
}

interface AntigravityHookLocation {
  readonly hookName: string;
  readonly hookIndex: number;
  readonly hook: HookConfigObject;
}

// Antigravity `hooks.json` maps top-level hook names to event configs, with
// flat handler lists for `Stop`: `{ "<name>": { "Stop": [{ "command": ... }] } }`.
function validateAntigravityHookConfig(config: HookConfigObject): HookConfigObject {
  for (const [hookName, spec] of Object.entries(config)) {
    if (hookName === "$schema") {
      continue;
    }

    if (!isPlainObject(spec)) {
      throw new CliError(`Hook config \`${hookName}\` must be a JSON object.`);
    }

    const stop = spec.Stop;
    if (stop === undefined) {
      continue;
    }

    if (!Array.isArray(stop)) {
      throw new CliError(`Hook config \`${hookName}.Stop\` must be an array.`);
    }

    for (const [hookIndex, hook] of stop.entries()) {
      if (!isPlainObject(hook)) {
        throw new CliError(`Hook config \`${hookName}.Stop[${hookIndex}]\` must be an object.`);
      }
    }
  }

  return config;
}

function findAntigravityHooks(config: HookConfigObject): AntigravityHookLocation[] {
  const locations: AntigravityHookLocation[] = [];

  for (const [hookName, spec] of Object.entries(config)) {
    if (!isPlainObject(spec) || !Array.isArray(spec.Stop)) {
      continue;
    }

    for (const [hookIndex, hook] of (spec.Stop as unknown[]).entries()) {
      if (isPlainObject(hook) && isAntigravityClankerLogHook(hook, hookName)) {
        locations.push({ hookName, hookIndex, hook });
      }
    }
  }

  return locations;
}

function isAntigravityClankerLogHook(hook: HookConfigObject, hookName: string): boolean {
  if (
    hookName === ANTIGRAVITY_HOOK_NAME &&
    getHookCommand(hook)?.includes("hook antigravity stop")
  ) {
    return true;
  }

  return isExpectedClankerLogHook(hook, "antigravity");
}

function planInstallAntigravityHook(
  source: HookConfigObject,
  command: string,
  status: HookStatus,
): HookTransformPlan {
  const spec = source[ANTIGRAVITY_HOOK_NAME];
  const enabled = !isPlainObject(spec) || spec.enabled !== false;

  if (status.installed && enabled) {
    return {
      action: "already-installed",
      agent: "antigravity",
      changed: false,
      command: status.command ?? command,
      config: source,
      summary: "ClankerLog antigravity Stop hook is already installed.",
    };
  }

  const nextConfig = cloneHookConfig(planUninstallAntigravityHook(source).config);
  const nextSpec = isPlainObject(nextConfig[ANTIGRAVITY_HOOK_NAME])
    ? (nextConfig[ANTIGRAVITY_HOOK_NAME] as HookConfigObject)
    : {};
  delete nextSpec.enabled;
  const stop = ensureDirectStopHooks(nextSpec, "Stop");
  stop.push(buildHookObject("antigravity", command));
  nextConfig[ANTIGRAVITY_HOOK_NAME] = nextSpec;

  return {
    action: "install",
    agent: "antigravity",
    changed: true,
    command,
    config: nextConfig,
    summary: "Install ClankerLog antigravity Stop hook.",
  };
}

function planUninstallAntigravityHook(source: HookConfigObject): HookTransformPlan {
  const locations = findAntigravityHooks(source);

  if (locations.length === 0) {
    return {
      action: "not-installed",
      agent: "antigravity",
      changed: false,
      config: source,
      summary: "ClankerLog antigravity Stop hook is not installed.",
    };
  }

  const nextConfig = cloneHookConfig(source);

  for (const location of locations.toReversed()) {
    const spec = nextConfig[location.hookName] as HookConfigObject;
    const stop = spec.Stop as HookConfigObject[];
    stop.splice(location.hookIndex, 1);

    if (stop.length === 0) {
      delete spec.Stop;
    }

    const remainingKeys = Object.keys(spec).filter((key) => key !== "enabled");
    if (location.hookName === ANTIGRAVITY_HOOK_NAME && remainingKeys.length === 0) {
      delete nextConfig[location.hookName];
    }
  }

  return {
    action: "uninstall",
    agent: "antigravity",
    changed: true,
    command: getHookCommand(locations[0]?.hook),
    config: nextConfig,
    summary: "Remove ClankerLog antigravity Stop hook.",
  };
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

function formatCause(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
