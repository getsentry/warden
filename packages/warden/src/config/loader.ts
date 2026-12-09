import { readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, normalize } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { Sentry } from '../sentry.js';
import { isBuiltinSkillName } from '../skills/loader.js';
import {
  WardenConfigSchema,
  pluginPackageName,
  type WardenConfig,
  type PluginConfig,
  type SkillConfig,
  type SkillTrigger,
  type ScheduleConfig,
  type TriggerType,
  type Defaults,
  type SlicingConfig,
  type CoalesceConfig,
  type IgnoreConfig,
  type ScanConfig,
  type RunnerConfig,
  type LogsConfig,
  type ServiceConfig,
  type RuntimeName,
  type AgentRuntimeConfig,
  type AuxiliaryRuntimeConfig,
} from './schema.js';
import type { SeverityThreshold, ConfidenceThreshold } from '../types/index.js';

export class ConfigLoadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ConfigLoadError';
  }
}

/** Called with a message about a config the loader accepted but wants changed. */
type ConfigWarningHandler = (message: string) => void;

const SLICING_DOCS_URL = 'https://warden.sentry.dev/config/slicing/';

function warnStderr(message: string): void {
  console.warn(`warden: WARN: ${message}`);
}

/**
 * Return `table` with a deprecated key moved to its new name, and warn. Zod
 * strips unknown keys from `[defaults]`, so without this a repo that still
 * sets an old key would lose its settings unnoticed. Setting both names is an
 * error, because there is no safe way to pick one.
 */
function renameDeprecatedKey(
  table: Record<string, unknown>,
  oldKey: string,
  newKey: string,
  label: { old: string; new: string },
  onWarning: ConfigWarningHandler,
): Record<string, unknown> {
  if (!(oldKey in table)) return table;
  if (newKey in table) {
    throw new ConfigLoadError(
      `Both ${label.old} and ${label.new} are set. ${label.old} is the old name; remove it. See ${SLICING_DOCS_URL}`
    );
  }
  onWarning(
    `${label.old} is deprecated and will stop working in a future release. Rename it to ${label.new}. See ${SLICING_DOCS_URL}`
  );
  const { [oldKey]: value, ...rest } = table;
  return { ...rest, [newKey]: value };
}

/**
 * Accept the config keys renamed from "chunk" to "slice" (`[defaults.chunking]`
 * and `coalesce.maxChunkSize`) and warn, so configs written for older releases
 * keep working while repos migrate.
 */
function migrateRenamedSlicingKeys(rawConfig: unknown, onWarning: ConfigWarningHandler): unknown {
  if (!isRecord(rawConfig) || !isRecord(rawConfig['defaults'])) return rawConfig;
  const defaults = renameDeprecatedKey(
    rawConfig['defaults'],
    'chunking',
    'slicing',
    { old: '[defaults.chunking]', new: '[defaults.slicing]' },
    onWarning,
  );
  const slicing = defaults['slicing'];
  if (!isRecord(slicing) || !isRecord(slicing['coalesce'])) {
    return { ...rawConfig, defaults };
  }
  const coalesce = renameDeprecatedKey(
    slicing['coalesce'],
    'maxChunkSize',
    'maxSliceSize',
    { old: 'coalesce.maxChunkSize', new: 'coalesce.maxSliceSize' },
    onWarning,
  );
  return { ...rawConfig, defaults: { ...defaults, slicing: { ...slicing, coalesce } } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConfigContent(content: string, onWarning: ConfigWarningHandler): WardenConfig {
  let rawConfig: unknown;
  try {
    rawConfig = parseToml(content);
  } catch (error) {
    throw new ConfigLoadError('Failed to parse TOML configuration', { cause: error });
  }

  // Detect legacy [[triggers]] format and provide migration guidance
  if (rawConfig && typeof rawConfig === 'object' && 'triggers' in rawConfig) {
    throw new ConfigLoadError(
      'Legacy [[triggers]] format detected. Migrate to [[skills]] format:\n\n' +
      '  [[triggers]]               →  [[skills]]\n' +
      '  name = "my-skill"              name = "my-skill"\n' +
      '  event = "pull_request"     →  [[skills.triggers]]\n' +
      '  skill = "my-skill"              type = "pull_request"\n' +
      '  actions = [...]                 actions = [...]\n\n' +
      'See the migration guide for details.'
    );
  }

  const result = WardenConfigSchema.safeParse(migrateRenamedSlicingKeys(rawConfig, onWarning));
  if (!result.success) {
    const issues = result.error.issues.map(i => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new ConfigLoadError(`Invalid configuration:\n${issues}`);
  }

  return result.data;
}

export interface LoadConfigOptions {
  /** Receives deprecation warnings. Defaults to stderr. */
  onWarning?: ConfigWarningHandler;
}

/** Load and validate one `warden.toml` file. */
export function loadWardenConfigFile(configPath: string, options: LoadConfigOptions = {}): WardenConfig {
  const onWarning = options.onWarning ?? warnStderr;
  return Sentry.startSpan(
    { op: 'config.load', name: 'load config' },
    () => {
      if (!existsSync(configPath)) {
        throw new ConfigLoadError(`Configuration file not found: ${configPath}`);
      }

      let content: string;
      try {
        content = readFileSync(configPath, 'utf-8');
      } catch (error) {
        throw new ConfigLoadError(`Failed to read configuration file: ${configPath}`, { cause: error });
      }

      return parseConfigContent(content, (message) => onWarning(`${configPath}: ${message}`));
    },
  );
}

/** Load and validate `warden.toml` from a directory. */
export function loadWardenConfig(configDir: string, options: LoadConfigOptions = {}): WardenConfig {
  return loadWardenConfigFile(join(configDir, 'warden.toml'), options);
}

function mergeArray<T>(base?: T[], overlay?: T[]): T[] | undefined {
  const merged = [...(base ?? []), ...(overlay ?? [])];
  return merged.length > 0 ? merged : undefined;
}

function mergeCoalesceConfig(
  base?: CoalesceConfig,
  overlay?: CoalesceConfig
): CoalesceConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return { ...base, ...overlay };
}

function mergeSlicingConfig(
  base?: SlicingConfig,
  overlay?: SlicingConfig
): SlicingConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return {
    ...base,
    ...overlay,
    filePatterns: mergeArray(base.filePatterns, overlay.filePatterns),
    coalesce: mergeCoalesceConfig(base.coalesce, overlay.coalesce),
  };
}

function mergeIgnoreConfig(
  base?: IgnoreConfig,
  overlay?: IgnoreConfig
): IgnoreConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  // Preserve order: overlay negations must be able to re-include base ignores.
  const paths = mergeArray(base.paths, overlay.paths);
  return paths ? { paths } : undefined;
}

function mergeScanConfig(
  base?: ScanConfig,
  overlay?: ScanConfig
): ScanConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return { ...base, ...overlay };
}

function mergeNestedConfig<T extends object>(base?: T, overlay?: T): T | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return { ...base, ...overlay };
}

function mergeDefaults(base?: Defaults, overlay?: Defaults): Defaults | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return {
    ...base,
    ...overlay,
    agent: mergeNestedConfig(base.agent, overlay.agent),
    auxiliary: mergeNestedConfig(base.auxiliary, overlay.auxiliary),
    synthesis: mergeNestedConfig(base.synthesis, overlay.synthesis),
    verification: mergeNestedConfig(base.verification, overlay.verification),
    ignorePaths: mergeArray(base.ignorePaths, overlay.ignorePaths),
    slicing: mergeSlicingConfig(base.slicing, overlay.slicing),
    ignore: mergeIgnoreConfig(base.ignore, overlay.ignore),
    scan: mergeScanConfig(base.scan, overlay.scan),
  };
}

function mergeRunnerConfig(
  base?: RunnerConfig,
  overlay?: RunnerConfig
): RunnerConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return { ...base, ...overlay };
}

function mergeLogsConfig(
  base?: LogsConfig,
  overlay?: LogsConfig
): LogsConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  return { ...base, ...overlay };
}

function mergeServiceConfig(base?: ServiceConfig, overlay?: ServiceConfig): ServiceConfig | undefined {
  if (!base) return overlay;
  if (!overlay) return base;
  const merged = { ...base, ...overlay };
  if (overlay.data === 'metrics' && overlay.memory === undefined) {
    delete merged.memory;
  }
  return merged;
}

function effectiveAgentDefaults(defaults?: Defaults): AgentRuntimeConfig | undefined {
  const model = emptyToUndefined(defaults?.agent?.model) ?? emptyToUndefined(defaults?.model);
  const maxTurns = defaults?.agent?.maxTurns ?? defaults?.maxTurns;
  const effort = defaults?.agent?.effort;
  const maxOutputTokens = defaults?.agent?.maxOutputTokens;
  const turnTimeoutMs = defaults?.agent?.turnTimeoutMs;
  const effective: AgentRuntimeConfig = {};

  if (model !== undefined) effective.model = model;
  if (maxTurns !== undefined) effective.maxTurns = maxTurns;
  if (effort !== undefined) effective.effort = effort;
  if (maxOutputTokens !== undefined) effective.maxOutputTokens = maxOutputTokens;
  if (turnTimeoutMs !== undefined) effective.turnTimeoutMs = turnTimeoutMs;

  return Object.keys(effective).length > 0 ? effective : undefined;
}

function effectiveAuxiliaryDefaults(defaults?: Defaults): AuxiliaryRuntimeConfig | undefined {
  const model = emptyToUndefined(defaults?.auxiliary?.model);
  const effort = defaults?.auxiliary?.effort;
  const maxRetries = defaults?.auxiliary?.maxRetries ?? defaults?.auxiliaryMaxRetries;
  const effective: AuxiliaryRuntimeConfig = {};

  if (model !== undefined) effective.model = model;
  if (effort !== undefined) effective.effort = effort;
  if (maxRetries !== undefined) effective.maxRetries = maxRetries;

  return Object.keys(effective).length > 0 ? effective : undefined;
}

function effectiveSynthesisDefaults(defaults?: Defaults): Defaults['synthesis'] {
  const model = emptyToUndefined(defaults?.synthesis?.model);
  return model === undefined ? undefined : { model };
}

function inheritRepoLayerDefaults(base?: Defaults, repo?: Defaults): Defaults | undefined {
  const inherited: Defaults = { ...(repo ?? {}) };

  // Normalize legacy and nested fields before merging so either repo syntax
  // overrides the corresponding base execution default.
  const agent = mergeNestedConfig(effectiveAgentDefaults(base), effectiveAgentDefaults(repo));
  if (agent) {
    inherited.agent = agent;
  }

  const auxiliary = mergeNestedConfig(
    effectiveAuxiliaryDefaults(base),
    effectiveAuxiliaryDefaults(repo)
  );
  if (auxiliary) {
    inherited.auxiliary = auxiliary;
  }

  const synthesis = mergeNestedConfig(
    effectiveSynthesisDefaults(base),
    effectiveSynthesisDefaults(repo)
  );
  if (synthesis) {
    inherited.synthesis = synthesis;
  }

  if (base?.runtime !== undefined && inherited.runtime === undefined) {
    inherited.runtime = base.runtime;
  }

  // The app that writes Warden's checks is a property of the workflow run, so
  // repo skills trust the same app as org skills unless the repo names one.
  if (base?.incrementalApp !== undefined && inherited.incrementalApp === undefined) {
    inherited.incrementalApp = base.incrementalApp;
  }

  // Repo skills follow the org's incremental default unless the repo sets its
  // own default, or a repo skill or trigger sets `incremental`.
  if (base?.incremental !== undefined && inherited.incremental === undefined) {
    inherited.incremental = base.incremental;
  }

  // Offline is sticky across layers: either layer can force offline for the run.
  if (base?.offline === true || repo?.offline === true) {
    inherited.offline = true;
  }

  const verification = mergeNestedConfig(base?.verification, repo?.verification);
  if (verification) {
    inherited.verification = verification;
  }

  return Object.keys(inherited).length > 0 ? inherited : undefined;
}

export interface MergeWardenConfigOptions {
  baseConfigPath?: string;
  repoConfigPath?: string;
  onWarning?: (message: string) => void;
}

/**
 * Drop repo skills that share a name with a base config skill or plugin. The
 * base config is the enforced baseline, so its reviewer wins, and a repo that
 * still lists a built-in skill keeps loading after the base config switches
 * that reviewer to a plugin of the same name.
 */
function withoutBaseDuplicateSkills(
  base: WardenConfig,
  repo: WardenConfig,
  options: MergeWardenConfigOptions = {}
): WardenConfig {
  const baseSkillNames = new Set(base.skills.map((skill) => skill.name));
  const basePluginNames = new Set(Object.keys(base.plugins ?? {}));
  const skipped = new Set<string>();
  const skills = repo.skills.filter((skill) => {
    if (!baseSkillNames.has(skill.name) && !basePluginNames.has(skill.name)) {
      return true;
    }

    skipped.add(skill.name);
    return false;
  });

  for (const skillName of skipped) {
    const basePath = options.baseConfigPath ?? 'base config';
    const repoPath = options.repoConfigPath ?? 'repo config';
    const baseKind = baseSkillNames.has(skillName) ? 'skill' : 'plugin';
    options.onWarning?.(
      `Skill "${skillName}" is defined in both ${basePath} and ${repoPath}. ` +
      `Using the base config ${baseKind} and ignoring the repo config duplicate.`
    );
  }

  return skipped.size > 0 ? { ...repo, skills } : repo;
}

/**
 * Drop `[plugins.*]` sections from a repo config layered on a base config.
 * The repo config comes from the pull request head, and plugins run code, so
 * only plugins the base config names may run, with the base config's options.
 */
function withoutRepoPlugins(repo: WardenConfig, options: MergeWardenConfigOptions = {}): WardenConfig {
  if (!repo.plugins) return repo;
  const repoPath = options.repoConfigPath ?? 'repo config';
  for (const name of Object.keys(repo.plugins)) {
    options.onWarning?.(
      `Plugin "${name}" in ${repoPath} is ignored because a base config is in use. ` +
      'Only plugins named in the base config run.'
    );
  }
  const { plugins: _plugins, ...rest } = repo;
  return rest;
}

export function mergeWardenConfigs(
  base: WardenConfig,
  overlay: WardenConfig,
  options: MergeWardenConfigOptions = {}
): WardenConfig {
  const effectiveOverlay = withoutBaseDuplicateSkills(base, overlay, options);
  const mergedConfig = {
    version: 1 as const,
    defaults: mergeDefaults(base.defaults, effectiveOverlay.defaults),
    skills: [...base.skills, ...effectiveOverlay.skills],
    // Plugins run code, so only the base config can turn them on. See withoutRepoPlugins.
    ...(base.plugins && { plugins: base.plugins }),
    runner: mergeRunnerConfig(base.runner, effectiveOverlay.runner),
    logs: mergeLogsConfig(base.logs, effectiveOverlay.logs),
    service: mergeServiceConfig(base.service, effectiveOverlay.service),
  };

  const result = WardenConfigSchema.safeParse(mergedConfig);
  if (!result.success) {
    const issues = result.error.issues.map(i => `  - ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new ConfigLoadError(`Invalid merged configuration:\n${issues}`);
  }

  return result.data;
}

export interface LayeredConfigOptions {
  baseConfigPath?: string;
  configPath?: string;
  onWarning?: (message: string) => void;
}

export interface LoadedLayeredConfig {
  config: WardenConfig;
  baseConfig?: WardenConfig;
  repoConfig?: WardenConfig;
}

export interface LayeredSkillRootsByName {
  base?: Record<string, string | undefined>;
  repo?: Record<string, string | undefined>;
}

export function buildSkillRootsByName(
  repoPath: string,
  layered: LoadedLayeredConfig,
  baseSkillRoot?: string
): LayeredSkillRootsByName | undefined {
  const baseRoots: Record<string, string | undefined> = {};
  const repoRoots: Record<string, string | undefined> = {};

  if (layered.baseConfig) {
    const localBaseSkills = layered.baseConfig.skills.filter((skill) => !skill.remote);
    const localBaseSkillsRequiringRoot = localBaseSkills.filter(
      (skill) => !isBuiltinSkillName(skill.name)
    );
    if (localBaseSkillsRequiringRoot.length > 0 && !baseSkillRoot) {
      throw new ConfigLoadError(
        'base-skill-root is required when the base config defines local skills'
      );
    }

    if (baseSkillRoot) {
      const resolvedBaseSkillRoot = join(repoPath, baseSkillRoot);
      if (!existsSync(resolvedBaseSkillRoot)) {
        throw new ConfigLoadError(`Skill root not found: ${resolvedBaseSkillRoot}`);
      }
      for (const skill of localBaseSkills) {
        baseRoots[skill.name] = resolvedBaseSkillRoot;
      }
    } else {
      for (const skill of localBaseSkills) {
        if (isBuiltinSkillName(skill.name)) {
          baseRoots[skill.name] = undefined;
        }
      }
    }
  }

  if (layered.repoConfig) {
    for (const skill of layered.repoConfig.skills) {
      if (!skill.remote) {
        repoRoots[skill.name] = repoPath;
      }
    }
  }

  const result: LayeredSkillRootsByName = {};
  if (Object.keys(baseRoots).length > 0) {
    result.base = baseRoots;
  }
  if (Object.keys(repoRoots).length > 0) {
    result.repo = repoRoots;
  }
  return result.base || result.repo ? result : undefined;
}

export function loadLayeredWardenConfig(
  repoPath: string,
  options: LayeredConfigOptions = {}
): LoadedLayeredConfig {
  const repoConfigPath = join(repoPath, options.configPath ?? 'warden.toml');
  const baseConfigPath = options.baseConfigPath
    ? join(repoPath, options.baseConfigPath)
    : undefined;

  if (baseConfigPath && !existsSync(baseConfigPath)) {
    throw new ConfigLoadError(`Configuration file not found: ${baseConfigPath}`);
  }

  const loadOptions: LoadConfigOptions = { onWarning: options.onWarning };
  if (!baseConfigPath) {
    const repoConfig = loadWardenConfigFile(repoConfigPath, loadOptions);
    return { config: repoConfig, repoConfig };
  }

  if (normalize(baseConfigPath) === normalize(repoConfigPath)) {
    throw new ConfigLoadError('base-config-path and config-path must point to different files');
  }

  const baseConfig = loadWardenConfigFile(baseConfigPath, loadOptions);
  if (!existsSync(repoConfigPath)) {
    return { config: baseConfig, baseConfig };
  }

  const mergeOptions = {
    baseConfigPath: options.baseConfigPath,
    repoConfigPath: options.configPath ?? 'warden.toml',
    onWarning: options.onWarning,
  };
  const repoConfig = withoutRepoPlugins(
    withoutBaseDuplicateSkills(baseConfig, loadWardenConfigFile(repoConfigPath, loadOptions), mergeOptions),
    mergeOptions,
  );
  return {
    config: mergeWardenConfigs(baseConfig, repoConfig),
    baseConfig,
    repoConfig,
  };
}

/**
 * Resolved trigger configuration with defaults applied.
 * Each skill x trigger combination produces one ResolvedTrigger.
 * Skills with no triggers produce a wildcard entry (type: '*').
 */
export interface ResolvedTrigger {
  /** Stable replay identity derived from the skill and trigger configuration */
  id: string;
  /** Short, stable join key for this skill×trigger execution, derived from `id`. */
  skillExecutionId: string;
  /** Skill name (used for display and deduplication) */
  name: string;
  /** Skill reference (same as name, for downstream compatibility) */
  skill: string;
  /** Trigger type, or '*' for wildcard (runs everywhere) */
  type: TriggerType | '*';
  /** Actions for pull_request triggers */
  actions?: string[];
  /** Draft state for pull_request triggers. false means non-draft only. */
  draft?: boolean;
  /** Pull request labels that can match this trigger. */
  labels?: string[];
  /** Remote repository reference */
  remote?: string;
  /** Repository root to use when resolving local skill names or paths */
  skillRoot?: string;
  /** Resolve from package built-ins instead of repo-local skill directories */
  useBuiltinSkill?: boolean;
  /** Path filters */
  filters: { paths?: string[]; ignorePaths?: string[] };
  // Flattened output fields (merged: trigger > skill > defaults)
  failOn?: SeverityThreshold;
  reportOn?: SeverityThreshold;
  maxFindings?: number;
  reportOnSuccess?: boolean;
  /** Use REQUEST_CHANGES review event when findings exceed failOn */
  requestChanges?: boolean;
  /** Fail the check run when findings exceed failOn */
  failCheck?: boolean;
  /** Incremental PR review (merged: trigger > skill > defaults) */
  incremental?: boolean;
  /** GitHub App slug whose checks count as incremental baselines (defaults only) */
  incrementalApp?: string;
  /** Model (merged: trigger > skill > defaults > cli > env) */
  model?: string;
  /** Max agentic turns (merged: trigger > skill > defaults) */
  maxTurns?: number;
  /** Effort level for repo-aware skill execution. */
  effort?: AgentRuntimeConfig['effort'];
  /** Output token cap for each model turn of repo-aware skill execution. */
  maxOutputTokens?: number;
  /** Deadline in ms for each model turn of repo-aware skill execution. */
  turnTimeoutMs?: number;
  /** Runtime backend for all model-backed execution. */
  runtime?: RuntimeName;
  /** Model for auxiliary structured model calls. */
  auxiliaryModel?: string;
  /** Effort level for auxiliary structured model calls. */
  auxiliaryEffort?: AuxiliaryRuntimeConfig['effort'];
  /** Model for post-analysis synthesis/consolidation. */
  synthesisModel?: string;
  /** Max retries for auxiliary structured model calls. */
  auxiliaryMaxRetries?: number;
  /** Whether candidate findings should be verified in a second pass. */
  verifyFindings?: boolean;
  /** Minimum confidence for findings (merged: trigger > skill > defaults) */
  minConfidence?: ConfidenceThreshold;
  /** Batch delay to use for this trigger's skill execution */
  batchDelayMs?: number;
  /** Max number of context files to include in prompts for this trigger */
  maxContextFiles?: number;
  /** Global file ignore policy applied before scan limits and slicing */
  ignore?: IgnoreConfig;
  /** Global scan limits applied after ignore filtering */
  scan?: ScanConfig;
  /** Slicing configuration for eligible files */
  slicing?: SlicingConfig;
  /** Schedule-specific configuration */
  schedule?: ScheduleConfig;
  /** Set when a `[plugins.<name>]` section produced this entry. `name` and `skill` are the plugin name. */
  plugin?: ResolvedPlugin;
}

/** The plugin a resolved trigger runs. */
export interface ResolvedPlugin {
  /** npm package that ships the plugin. */
  package: string;
  /** Exact version, for plugins not bundled with Warden. */
  version?: string;
  /** Raw `[plugins.<name>.options]`, checked by the plugin's schema when it loads. */
  options?: Record<string, unknown>;
}

/** `id` is a verbose JSON blob, too unwieldy for a repeated cross-artifact join key. */
function deriveSkillExecutionId(identity: string): string {
  return createHash('sha256').update(identity).digest('hex').slice(0, 12);
}

function triggerIdentity(skill: SkillConfig, trigger: SkillTrigger | undefined, plugin?: ResolvedPlugin): string {
  return JSON.stringify({
    ...(plugin && { plugin }),
    skill: skill.name,
    remote: skill.remote,
    paths: skill.paths,
    ignorePaths: skill.ignorePaths,
    failOn: trigger?.failOn ?? skill.failOn,
    reportOn: trigger?.reportOn ?? skill.reportOn,
    maxFindings: trigger?.maxFindings ?? skill.maxFindings,
    reportOnSuccess: trigger?.reportOnSuccess ?? skill.reportOnSuccess,
    requestChanges: trigger?.requestChanges ?? skill.requestChanges,
    failCheck: trigger?.failCheck ?? skill.failCheck,
    model: trigger?.model ?? skill.model,
    maxTurns: trigger?.maxTurns ?? skill.maxTurns,
    verification: trigger?.verification?.enabled ?? skill.verification?.enabled,
    minConfidence: trigger?.minConfidence ?? skill.minConfidence,
    type: trigger?.type ?? '*',
    actions: trigger?.actions,
    draft: trigger?.draft,
    labels: trigger?.labels,
    schedule: trigger?.schedule,
  });
}

function resolveVerifyFindings(
  defaults: Defaults | undefined,
  skill: SkillConfig,
  trigger?: SkillTrigger
): boolean {
  return trigger?.verification?.enabled
    ?? skill.verification?.enabled
    ?? defaults?.verification?.enabled
    ?? true;
}

function resolveSkillSource(
  skill: SkillConfig,
  skillRootsByName?: Record<string, string | undefined>
): Pick<ResolvedTrigger, 'skillRoot' | 'useBuiltinSkill'> {
  if (!skillRootsByName || !Object.hasOwn(skillRootsByName, skill.name)) {
    return {};
  }

  const skillRoot = skillRootsByName[skill.name];
  return {
    skillRoot,
    useBuiltinSkill: !skill.remote && skillRoot === undefined,
  };
}

/**
 * Read a `[plugins.<name>]` section as a skill entry, so plugins share the
 * skill fallbacks. `[plugins.<name>.agent]` wins over the flat `model` and
 * `maxTurns` keys, which are the names skills use.
 */
function pluginAsSkill(name: string, section: PluginConfig): SkillConfig {
  const { package: _package, version: _version, agent, auxiliary: _auxiliary, options: _options, ...shared } = section;
  return {
    ...shared,
    name,
    model: emptyToUndefined(agent?.model) ?? shared.model,
    maxTurns: agent?.maxTurns ?? shared.maxTurns,
  };
}

/**
 * Convert empty strings to undefined.
 * GitHub Actions substitutes unconfigured secrets with empty strings,
 * so we need to treat '' as "not set" for optional config values.
 */
export function emptyToUndefined(value: string | undefined): string | undefined {
  return value === '' ? undefined : value;
}

/**
 * Resolve all skills in a config into a flat array of ResolvedTriggers.
 * Each skill x trigger combination produces one entry.
 * Skills with no triggers produce one wildcard entry (type: '*').
 *
 * Model precedence (highest to lowest):
 * 1. trigger-level model
 * 2. skill-level model
 * 3. defaults.agent.model
 * 4. defaults.model (legacy warden.toml [defaults])
 * 5. cliModel (--model flag)
 * 6. WARDEN_MODEL env var
 * 7. SDK default (not set here)
 */
export function resolveSkillConfigs(
  config: WardenConfig,
  cliModel?: string,
  skillRootsByName?: Record<string, string | undefined>
): ResolvedTrigger[] {
  const defaults = config.defaults;
  const envModel = emptyToUndefined(process.env['WARDEN_MODEL']);
  const result: ResolvedTrigger[] = [];
  const runtime = defaults?.runtime ?? 'pi';
  const auxiliaryModel = emptyToUndefined(defaults?.auxiliary?.model);
  const auxiliaryEffort = defaults?.auxiliary?.effort;
  const synthesisModel =
    emptyToUndefined(defaults?.synthesis?.model) ??
    auxiliaryModel;
  const auxiliaryMaxRetries =
    defaults?.auxiliary?.maxRetries ??
    defaults?.auxiliaryMaxRetries;

  const entries: { skill: SkillConfig; plugin?: ResolvedPlugin; section?: PluginConfig }[] = [
    ...config.skills.map((skill) => ({ skill })),
    ...Object.entries(config.plugins ?? {}).map(([name, section]) => ({
      skill: pluginAsSkill(name, section),
      plugin: {
        package: pluginPackageName(name, section),
        ...(section.version && { version: section.version }),
        ...(section.options && { options: section.options }),
      },
      section,
    })),
  ];

  for (const { skill, plugin, section } of entries) {
    const skillSource = plugin ? {} : resolveSkillSource(skill, skillRootsByName);
    const baseModel =
      emptyToUndefined(skill.model) ??
      emptyToUndefined(defaults?.agent?.model) ??
      emptyToUndefined(defaults?.model) ??
      emptyToUndefined(cliModel) ??
      envModel;
    const baseMaxTurns = skill.maxTurns ?? defaults?.agent?.maxTurns ?? defaults?.maxTurns;
    const effort = section?.agent?.effort ?? defaults?.agent?.effort;
    const lanes = {
      effort,
      maxOutputTokens: section?.agent?.maxOutputTokens ?? defaults?.agent?.maxOutputTokens,
      turnTimeoutMs: section?.agent?.turnTimeoutMs ?? defaults?.agent?.turnTimeoutMs,
      runtime,
      auxiliaryModel: emptyToUndefined(section?.auxiliary?.model) ?? auxiliaryModel,
      auxiliaryEffort: section?.auxiliary?.effort ?? auxiliaryEffort,
      synthesisModel,
      auxiliaryMaxRetries,
    };

    // Merge ignorePaths: skill-level + defaults (additive, not override)
    const mergedIgnorePaths = [
      ...(defaults?.ignorePaths ?? []),
      ...(skill.ignorePaths ?? []),
    ];

    const filters = {
      paths: skill.paths,
      ignorePaths: mergedIgnorePaths.length > 0 ? mergedIgnorePaths : undefined,
    };

    if (!skill.triggers || skill.triggers.length === 0) {
      // Wildcard: no triggers means run everywhere
      result.push({
        id: triggerIdentity(skill, undefined, plugin),
        skillExecutionId: deriveSkillExecutionId(triggerIdentity(skill, undefined, plugin)),
        name: skill.name,
        skill: skill.name,
        type: '*',
        remote: skill.remote,
        ...skillSource,
        filters,
        failOn: skill.failOn ?? defaults?.failOn,
        reportOn: skill.reportOn ?? defaults?.reportOn,
        maxFindings: skill.maxFindings ?? defaults?.maxFindings,
        reportOnSuccess: skill.reportOnSuccess ?? defaults?.reportOnSuccess,
        requestChanges: skill.requestChanges ?? defaults?.requestChanges,
        failCheck: skill.failCheck ?? defaults?.failCheck,
        incremental: skill.incremental ?? defaults?.incremental,
        incrementalApp: defaults?.incrementalApp,
        model: baseModel,
        maxTurns: baseMaxTurns,
        ...lanes,
        verifyFindings: resolveVerifyFindings(defaults, skill),
        minConfidence: skill.minConfidence ?? defaults?.minConfidence,
        batchDelayMs: defaults?.batchDelayMs,
        maxContextFiles: defaults?.slicing?.maxContextFiles,
        ignore: defaults?.ignore,
        scan: defaults?.scan,
        slicing: defaults?.slicing,
        ...(plugin && { plugin }),
      });
    } else {
      for (const trigger of skill.triggers) {
        result.push({
          id: triggerIdentity(skill, trigger, plugin),
          skillExecutionId: deriveSkillExecutionId(triggerIdentity(skill, trigger, plugin)),
          name: skill.name,
          skill: skill.name,
          type: trigger.type,
          actions: trigger.actions,
          draft: trigger.draft,
          labels: trigger.labels,
          remote: skill.remote,
          ...skillSource,
          filters,
          // 3-level merge: trigger > skill > defaults
          failOn: trigger.failOn ?? skill.failOn ?? defaults?.failOn,
          reportOn: trigger.reportOn ?? skill.reportOn ?? defaults?.reportOn,
          maxFindings: trigger.maxFindings ?? skill.maxFindings ?? defaults?.maxFindings,
          reportOnSuccess: trigger.reportOnSuccess ?? skill.reportOnSuccess ?? defaults?.reportOnSuccess,
          requestChanges: trigger.requestChanges ?? skill.requestChanges ?? defaults?.requestChanges,
          failCheck: trigger.failCheck ?? skill.failCheck ?? defaults?.failCheck,
          incremental: trigger.incremental ?? skill.incremental ?? defaults?.incremental,
          incrementalApp: defaults?.incrementalApp,
          model: emptyToUndefined(trigger.model) ?? baseModel,
          maxTurns: trigger.maxTurns ?? baseMaxTurns,
          ...lanes,
          verifyFindings: resolveVerifyFindings(defaults, skill, trigger),
          minConfidence: trigger.minConfidence ?? skill.minConfidence ?? defaults?.minConfidence,
          batchDelayMs: defaults?.batchDelayMs,
          maxContextFiles: defaults?.slicing?.maxContextFiles,
          ignore: defaults?.ignore,
          scan: defaults?.scan,
          slicing: defaults?.slicing,
          schedule: trigger.schedule,
          ...(plugin && { plugin }),
        });
      }
    }
  }

  return result;
}

export function resolveLayeredSkillConfigs(
  layered: LoadedLayeredConfig,
  cliModel?: string,
  skillRootsByName?: LayeredSkillRootsByName
): ResolvedTrigger[] {
  if (layered.baseConfig && layered.repoConfig) {
    const repoConfig = withoutBaseDuplicateSkills(layered.baseConfig, layered.repoConfig);
    const repoConfigWithInheritedDefaults: WardenConfig = {
      ...repoConfig,
      defaults: inheritRepoLayerDefaults(layered.baseConfig.defaults, repoConfig.defaults),
    };

    return [
      ...resolveSkillConfigs(layered.baseConfig, cliModel, skillRootsByName?.base),
      ...resolveSkillConfigs(repoConfigWithInheritedDefaults, cliModel, skillRootsByName?.repo),
    ];
  }

  if (layered.baseConfig) {
    return resolveSkillConfigs(layered.baseConfig, cliModel, skillRootsByName?.base);
  }

  if (layered.repoConfig) {
    return resolveSkillConfigs(layered.repoConfig, cliModel, skillRootsByName?.repo);
  }

  return resolveSkillConfigs(
    layered.config,
    cliModel,
    skillRootsByName?.repo ?? skillRootsByName?.base
  );
}
