import { z } from 'zod';
import { DataProfileSchema } from '@sentry/warden-service-api';
import { RuntimeNameSchema, type RuntimeName } from '../sdk/runtimes/types.js';
import { SeverityThresholdSchema, ConfidenceThresholdSchema } from '../types/index.js';

// Tool names that can be allowed/denied
export const ToolNameSchema = z.enum([
  'Read',
  'Write',
  'Edit',
  'Bash',
  'Glob',
  'Grep',
  'WebFetch',
  'WebSearch',
]);
export type ToolName = z.infer<typeof ToolNameSchema>;

// Tool configuration for skills
export const ToolConfigSchema = z.object({
  allowed: z.array(ToolNameSchema).optional(),
  denied: z.array(ToolNameSchema).optional(),
});
export type ToolConfig = z.infer<typeof ToolConfigSchema>;

// Skill definition
/** A skill reference that Warden puts in the prompt when the reviewed file matches `files`. */
export const InlineReferenceSchema = z.object({
  /** Path relative to the skill directory, under references/ */
  path: z.string().min(1),
  /** Globs matched against the reviewed file path */
  files: z.array(z.string().min(1)).min(1),
  content: z.string(),
});
export type InlineReference = z.infer<typeof InlineReferenceSchema>;

export const SkillDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  prompt: z.string(),
  tools: ToolConfigSchema.optional(),
  /** Directory where the skill was loaded from, for resolving resources (scripts/, references/, assets/) */
  rootDir: z.string().optional(),
  /** References from the `inline-references` frontmatter, loaded with their content */
  inlineReferences: z.array(InlineReferenceSchema).optional(),
});
export type SkillDefinition = z.infer<typeof SkillDefinitionSchema>;

// Schedule-specific configuration
export const ScheduleConfigSchema = z.object({
  /** Title for the tracking issue (default: "Warden: {skillName}") */
  issueTitle: z.string().optional(),
});
export type ScheduleConfig = z.infer<typeof ScheduleConfigSchema>;

// Trigger type: where the trigger runs
export const TriggerTypeSchema = z.enum(['pull_request', 'local', 'schedule']);
export type TriggerType = z.infer<typeof TriggerTypeSchema>;

export { RuntimeNameSchema };
export type { RuntimeName };

export const EffortSchema = z.enum(['off', 'low', 'medium', 'high', 'xhigh', 'max']);
export type Effort = z.infer<typeof EffortSchema>;

export const AgentRuntimeConfigSchema = z.object({
  /** Model for repo-aware skill execution. Overrides legacy defaults.model. */
  model: z.string().optional(),
  /** Maximum agentic turns for repo-aware skill execution. Overrides legacy defaults.maxTurns. */
  maxTurns: z.number().int().positive().optional(),
  /** Effort level to use for repo-aware skill execution. Uses runtime default when omitted. */
  effort: EffortSchema.optional(),
  /** Output token cap for each model turn of repo-aware skill execution (Pi runtime). Default: 32000 */
  maxOutputTokens: z.number().int().positive().optional(),
  /** Deadline for each model turn of repo-aware skill execution, in ms (Pi runtime). Default: 300000 */
  turnTimeoutMs: z.number().int().positive().optional(),
}).strict();
export type AgentRuntimeConfig = z.infer<typeof AgentRuntimeConfigSchema>;

export const AuxiliaryRuntimeConfigSchema = z.object({
  /** Model for auxiliary structured model calls. Uses runtime default if omitted. */
  model: z.string().optional(),
  /** Reasoning effort for auxiliary structured model calls. Uses runtime default when omitted. */
  effort: EffortSchema.optional(),
  /** Max retries for auxiliary structured model calls. Overrides legacy auxiliaryMaxRetries. */
  maxRetries: z.number().int().positive().optional(),
}).strict();
export type AuxiliaryRuntimeConfig = z.infer<typeof AuxiliaryRuntimeConfigSchema>;

export const SynthesisRuntimeConfigSchema = z.object({
  /** Model for post-analysis synthesis/consolidation. Falls back to auxiliary.model if omitted. */
  model: z.string().optional(),
}).strict();
export type SynthesisRuntimeConfig = z.infer<typeof SynthesisRuntimeConfigSchema>;

export const VerificationConfigSchema = z.object({
  /** Verify candidate findings in a second read-only pass. Defaults to true. */
  enabled: z.boolean().optional(),
}).strict();
export type VerificationConfig = z.infer<typeof VerificationConfigSchema>;

// Skill trigger definition (nested under [[skills.triggers]])
export const SkillTriggerSchema = z.object({
  /** Trigger type: pull_request (GitHub), local (CLI), or schedule (cron) */
  type: TriggerTypeSchema,
  /** Actions to trigger on (only for pull_request type) */
  actions: z.array(z.string()).min(1).optional(),
  /** Match pull_request triggers by draft state. Set false to run only on non-draft PRs. */
  draft: z.boolean().optional(),
  /** Match pull_request triggers when any listed label is present. */
  labels: z.array(z.string()).min(1).optional(),
  // Per-trigger overrides (flattened output fields)
  failOn: SeverityThresholdSchema.optional(),
  reportOn: SeverityThresholdSchema.optional(),
  maxFindings: z.number().int().positive().optional(),
  reportOnSuccess: z.boolean().optional(),
  /** Use REQUEST_CHANGES review event when findings exceed failOn */
  requestChanges: z.boolean().optional(),
  /** Fail the check run when findings exceed failOn */
  failCheck: z.boolean().optional(),
  /** Skip hunks an earlier clean run on this PR already reviewed. Overrides skill/defaults. */
  incremental: z.boolean().optional(),
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  /** Candidate finding verification. Overrides skill/defaults verification. */
  verification: VerificationConfigSchema.optional(),
  /** Minimum confidence level for findings. Findings below this are filtered from output. */
  minConfidence: ConfidenceThresholdSchema.optional(),
  /** Schedule-specific configuration. Only used when type is 'schedule'. */
  schedule: ScheduleConfigSchema.optional(),
}).superRefine((data, ctx) => {
  if (data.type === 'pull_request' && (!data.actions || data.actions.length === 0)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "actions is required for pull_request triggers",
      path: ["actions"],
    });
  }

  if (data.type !== 'pull_request' && data.labels) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "labels is only supported for pull_request triggers",
      path: ["labels"],
    });
  }
});
export type SkillTrigger = z.infer<typeof SkillTriggerSchema>;

// Skill configuration (top-level [[skills]])
export const SkillConfigSchema = z.object({
  name: z.string().min(1),
  /** Path patterns to include */
  paths: z.array(z.string()).optional(),
  /** Path patterns to exclude */
  ignorePaths: z.array(z.string()).optional(),
  /** Remote repository reference for the skill (e.g., "owner/repo" or "owner/repo@sha") */
  remote: z.string().optional(),
  // Flattened output fields (skill-level defaults)
  failOn: SeverityThresholdSchema.optional(),
  reportOn: SeverityThresholdSchema.optional(),
  maxFindings: z.number().int().positive().optional(),
  reportOnSuccess: z.boolean().optional(),
  /** Use REQUEST_CHANGES review event when findings exceed failOn */
  requestChanges: z.boolean().optional(),
  /** Fail the check run when findings exceed failOn */
  failCheck: z.boolean().optional(),
  /** Skip hunks an earlier clean run on this PR already reviewed. Overrides defaults.incremental. */
  incremental: z.boolean().optional(),
  /** Model to use for this skill (e.g., 'openai/gpt-5.5'). Uses SDK default if not specified. */
  model: z.string().optional(),
  /** Maximum agentic turns (API round-trips) per hunk analysis. Overrides defaults.maxTurns. */
  maxTurns: z.number().int().positive().optional(),
  /** Candidate finding verification. Overrides defaults.verification. */
  verification: VerificationConfigSchema.optional(),
  /** Minimum confidence level for findings. Findings below this are filtered from output. */
  minConfidence: ConfidenceThresholdSchema.optional(),
  /** Triggers defining when/where this skill runs. Omit to run everywhere (wildcard). */
  triggers: z.array(SkillTriggerSchema).optional(),
});
export type SkillConfig = z.infer<typeof SkillConfigSchema>;

/** Plugin names are lowercase ids, the same rule `defineWardenPlugin` checks. */
export const PLUGIN_NAME_PATTERN = /^[a-z][a-z0-9-]*$/;

/** An exact npm version such as `1.4.2` or `2.0.0-beta.1`. Ranges are rejected. */
const EXACT_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Plugin configuration ([plugins.<name>]). The section turns the plugin on.
export const PluginConfigSchema = SkillConfigSchema.omit({ name: true, remote: true }).extend({
  /** npm package that ships the plugin. Defaults to `@sentry/warden-plugin-<name>`. */
  package: z.string().min(1).optional(),
  /** Exact package version. Required for plugins that are not bundled with Warden. */
  version: z.string().regex(EXACT_VERSION_PATTERN, 'version must be an exact version, such as 1.4.2').optional(),
  /** Model settings for the reviewer's agent. Fall back to `model`/`maxTurns`, then `[defaults]`. */
  agent: AgentRuntimeConfigSchema.optional(),
  /** Model settings for `warden.ask` and other one-off calls. Fall back to `[defaults.auxiliary]`. */
  auxiliary: AuxiliaryRuntimeConfigSchema.omit({ maxRetries: true }).optional(),
  /** The plugin's own settings, checked by its `options` schema when the config loads. */
  options: z.record(z.string(), z.unknown()).optional(),
});
export type PluginConfig = z.infer<typeof PluginConfigSchema>;

/** Plugin packages bundled with Warden. Their version is the Warden version. */
export const BUNDLED_PLUGIN_PACKAGES: readonly string[] = ['@sentry/warden-plugin-security-review', '@sentry/warden-plugin-code-review'];

/** The monorepo directory of a bundled plugin package, such as `warden-plugin-security-review`. */
export function bundledPluginDir(packageName: string): string {
  return packageName.slice(packageName.indexOf('/') + 1);
}

/** The npm package a `[plugins.<name>]` section loads. */
export function pluginPackageName(name: string, plugin: Pick<PluginConfig, 'package'>): string {
  return plugin.package ?? `@sentry/warden-plugin-${name}`;
}

// Runner configuration
export const RunnerConfigSchema = z.object({
  /** Max concurrent hunk analyses across all skills (default: 4) */
  concurrency: z.number().int().positive().optional(),
});
export type RunnerConfig = z.infer<typeof RunnerConfigSchema>;

// File pattern for slicing configuration
export const FilePatternSchema = z.object({
  /** Glob pattern to match files (e.g., "**\/pnpm-lock.yaml") */
  pattern: z.string(),
  /** How to handle matching files: 'per-hunk' (default), 'whole-file', or 'skip' */
  mode: z.enum(['per-hunk', 'whole-file', 'skip']).default('skip'),
});
export type FilePattern = z.infer<typeof FilePatternSchema>;

// Coalescing configuration for merging nearby hunks
export const CoalesceConfigSchema = z.object({
  /** Enable hunk coalescing (default: true) */
  enabled: z.boolean().default(true),
  /** Max lines gap between hunks to merge (default: 30) */
  maxGapLines: z.number().int().nonnegative().default(30),
  /** Target max size per slice in characters (default: 8000) */
  maxSliceSize: z.number().int().positive().default(8000),
});
export type CoalesceConfig = z.infer<typeof CoalesceConfigSchema>;

// Slicing configuration for controlling how files are processed
export const SlicingConfigSchema = z.object({
  /** Patterns to control file processing mode */
  filePatterns: z.array(FilePatternSchema).optional(),
  /** Coalescing options for merging nearby hunks */
  coalesce: CoalesceConfigSchema.optional(),
  /** Max number of "other files" to list in hunk prompts for PR context. 0 disables the section entirely. Default: 50 */
  maxContextFiles: z.number().int().nonnegative().default(50),
});
export type SlicingConfig = z.infer<typeof SlicingConfigSchema>;

export const IgnoreConfigSchema = z.object({
  /** Gitignore-style path patterns to ignore. Prefix with ! to re-include. */
  paths: z.array(z.string()).optional(),
}).strict();
export type IgnoreConfig = z.infer<typeof IgnoreConfigSchema>;

export const ScanConfigSchema = z.object({
  /** Max files to analyze after ignores are applied. Default: 150 */
  maxFiles: z.number().int().positive().optional(),
  /** Max changed lines to analyze after ignores are applied. Default: 10000 */
  maxChangedLines: z.number().int().positive().optional(),
  /** Max file size in bytes for files whose contents may be read. Default: 1048576 */
  maxFileBytes: z.number().int().positive().optional(),
  /** Max file length in lines for files whose contents may be read. Default: 3000 */
  maxFileLines: z.number().int().positive().optional(),
}).strict();
export type ScanConfig = z.infer<typeof ScanConfigSchema>;

export const DEFAULT_SCAN_LIMITS: Required<ScanConfig> = {
  maxFiles: 150,
  maxChangedLines: 10_000,
  maxFileBytes: 1_048_576,
  maxFileLines: 3_000,
};

// Default configuration that skills inherit from
export const DefaultsSchema = z.object({
  /** Fail the build when findings meet this severity */
  failOn: SeverityThresholdSchema.optional(),
  /** Only report findings at or above this severity */
  reportOn: SeverityThresholdSchema.optional(),
  maxFindings: z.number().int().positive().optional(),
  /** Report even when there are no findings (default: false) */
  reportOnSuccess: z.boolean().optional(),
  /** Use REQUEST_CHANGES review event when findings exceed failOn. Default: false */
  requestChanges: z.boolean().optional(),
  /** Fail the check run when findings exceed failOn. Default: false */
  failCheck: z.boolean().optional(),
  /**
   * Skip hunks an earlier clean run on this PR already reviewed with the same
   * skill config. Pull request runs in the GitHub Action only. Default: false
   */
  incremental: z.boolean().optional(),
  /**
   * Slug of the GitHub App that writes Warden's check runs. Only its checks
   * count as incremental baselines or as runs that covered the PR for a
   * push-scoped gate. Required for incremental review; without it,
   * `integrity-review` scopes each push to that push alone. `github-actions`
   * is ignored, since any workflow on the PR can write checks as it.
   */
  incrementalApp: z.string().min(1).optional(),
  /** Create/update GitHub Check runs (core + per-skill). Default: true */
  postChecks: z.boolean().optional(),
  /** Default model for all skills (e.g., 'openai/gpt-5.5') */
  model: z.string().optional(),
  /** Maximum agentic turns (API round-trips) per hunk analysis. Default: 50 */
  maxTurns: z.number().int().positive().optional(),
  /** Runtime backend for all model-backed execution. Default: pi */
  runtime: RuntimeNameSchema.optional(),
  /**
   * Block network access for remote skills and Pi model-catalog refresh.
   * Prefer this durable setting for both. CLI `--offline` and `WARDEN_OFFLINE`
   * enable the same for one run.
   */
  offline: z.boolean().optional(),
  /** Model defaults for repo-aware skill execution. */
  agent: AgentRuntimeConfigSchema.optional(),
  /** Model defaults for auxiliary structured model calls. */
  auxiliary: AuxiliaryRuntimeConfigSchema.optional(),
  /** Model defaults for post-analysis synthesis/consolidation. */
  synthesis: SynthesisRuntimeConfigSchema.optional(),
  /** Candidate finding verification. Enabled by default; set enabled=false to opt out. */
  verification: VerificationConfigSchema.optional(),
  /** Minimum confidence level for findings. Findings below this are filtered from output. Default: medium */
  minConfidence: ConfidenceThresholdSchema.optional(),
  /** Path patterns to exclude from all skills */
  ignorePaths: z.array(z.string()).optional(),
  /** Default branch for the repository (e.g., 'main', 'master', 'develop'). Auto-detected if not specified. */
  defaultBranch: z.string().optional(),
  /** Slicing configuration for controlling how files are processed */
  slicing: SlicingConfigSchema.optional(),
  /** Global file ignore policy applied before scan limits and slicing */
  ignore: IgnoreConfigSchema.optional(),
  /** Global scan limits applied after ignore filtering */
  scan: ScanConfigSchema.optional(),
  /** Delay applied before each analysis dispatched after the first concurrent wave. Default: 0 */
  batchDelayMs: z.number().int().nonnegative().optional(),
  /** Max retries for auxiliary structured model calls (extraction repair, merging, dedup, fix evaluation). Default: 5 */
  auxiliaryMaxRetries: z.number().int().positive().optional(),
});
export type Defaults = z.infer<typeof DefaultsSchema>;

// Log cleanup mode
export const LogCleanupModeSchema = z.enum(['ask', 'auto', 'never']);
export type LogCleanupMode = z.infer<typeof LogCleanupModeSchema>;

// Logs configuration
export const LogsConfigSchema = z.object({
  /** How to handle expired log files: 'ask' (default, prompt in TTY), 'auto' (silently delete), 'never' (keep all) */
  cleanup: LogCleanupModeSchema.default('ask'),
  /** Number of days to retain log files before considering them expired. Default: 30 */
  retentionDays: z.number().int().positive().default(30),
});
export type LogsConfig = z.infer<typeof LogsConfigSchema>;

const ServiceEndpointSchema = z.string().url().refine((value) => {
  let endpoint: URL;
  try {
    endpoint = new URL(value);
  } catch {
    return false;
  }
  if (endpoint.username || endpoint.password) return false;
  if (endpoint.protocol === 'https:') return true;
  return endpoint.protocol === 'http:'
    && ['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname);
}, 'Service URL must use HTTPS, except for local development');

export const ServiceConfigSchema = z.object({
  /** Optional endpoint. Environment credentials are never paired with a config-only URL. */
  url: ServiceEndpointSchema.optional(),
  /** Maximum class of run data sent to the service. Default: findings. */
  data: DataProfileSchema.default('findings'),
  /** Recall and learn repository memory. The final service resolver applies profile-aware defaults. */
  memory: z.boolean().optional(),
  /** Total deadline for each optional service operation. */
  timeoutMs: z.number().int().min(100).max(30_000).default(2_000),
}).superRefine((service, context) => {
  if (service.memory && service.data === 'metrics') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['memory'],
      message: 'service.memory requires service.data to be findings or code',
    });
  }
});
export type ServiceConfig = z.infer<typeof ServiceConfigSchema>;

// Main warden.toml configuration
export const WardenConfigSchema = z
  .object({
    version: z.literal(1),
    defaults: DefaultsSchema.optional(),
    skills: z.array(SkillConfigSchema).default([]),
    plugins: z.record(z.string(), PluginConfigSchema).optional(),
    runner: RunnerConfigSchema.optional(),
    logs: LogsConfigSchema.optional(),
    service: ServiceConfigSchema.optional(),
  })
  .superRefine((config, ctx) => {
    const names = config.skills.map((s) => s.name);
    const duplicates = names.filter((name, i) => names.indexOf(name) !== i);
    if (duplicates.length > 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate skill names: ${[...new Set(duplicates)].join(', ')}`,
        path: ['skills'],
      });
    }

    for (const [name, plugin] of Object.entries(config.plugins ?? {})) {
      if (!PLUGIN_NAME_PATTERN.test(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Plugin name "${name}" must be a lowercase id, such as "security-review"`,
          path: ['plugins', name],
        });
      }
      if (names.includes(name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `"${name}" is both a skill and a plugin. They share check run names, so rename one`,
          path: ['plugins', name],
        });
      }
      const bundled = BUNDLED_PLUGIN_PACKAGES.includes(pluginPackageName(name, plugin));
      if (!bundled && !plugin.version) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Plugin "${name}" needs an exact version, such as version = "1.4.2", because it is not bundled with Warden`,
          path: ['plugins', name, 'version'],
        });
      }
      if (bundled && plugin.version) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Plugin "${name}" is bundled with Warden, so its version is the Warden version. Remove version`,
          path: ['plugins', name, 'version'],
        });
      }
      // A schedule run reviews whole files, so it needs paths to say which ones, as for skills.
      if (plugin.triggers?.some((trigger) => trigger.type === 'schedule') && !plugin.paths?.length) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'paths is required for plugins with schedule triggers',
          path: ['plugins', name, 'paths'],
        });
      }
    }

    // Validate schedule skills have paths
    for (const [i, skill] of config.skills.entries()) {
      if (skill.triggers) {
        for (const trigger of skill.triggers) {
          if (trigger.type === 'schedule' && (!skill.paths || skill.paths.length === 0)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "paths is required for skills with schedule triggers",
              path: ['skills', i, 'paths'],
            });
          }
        }
      }
    }
  });
export type WardenConfig = z.infer<typeof WardenConfigSchema>;
