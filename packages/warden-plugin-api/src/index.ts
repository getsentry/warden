/**
 * Contract between Warden and its plugins. A plugin is exactly one reviewer:
 * Warden hands its `review` hook the pull request and a toolkit, and the
 * reviewer returns findings. Every hook has a default, so a plugin sets only
 * the hooks it wants to change. Plugins depend on this package, never on
 * `@sentry/warden`, and this package depends on nothing.
 */

import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultHooks } from './review.js';

export { defaultHooks } from './review.js';

/** How bad a finding is. */
export type Severity = 'high' | 'medium' | 'low';

/** How sure the reviewer is about a finding. */
export type Confidence = 'high' | 'medium' | 'low';

/** Reasoning effort for a model call. Runtimes ignore levels they do not support. */
export type Effort = 'off' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

/** A line range in one file, on the new side of the diff. */
export interface FindingLocation {
  path: string;
  startLine: number;
  endLine?: number;
}

/** A problem a reviewer reports. The same shape skills produce. */
export interface ReviewFinding {
  /** Stable id within the run. Warden assigns one when it is missing. */
  id?: string;
  severity: Severity;
  confidence?: Confidence;
  title: string;
  description: string;
  /** Evidence from a verification pass, as short Markdown bullets. */
  verification?: string;
  location?: FindingLocation;
  additionalLocations?: FindingLocation[];
}

/** One diff hunk of a changed file. */
export interface ReviewHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** Function or class name from the `@@` line, when git found one. */
  header?: string;
  /** Unified diff lines, each with its ` `, `+`, or `-` prefix. */
  lines: readonly string[];
  /** True when an earlier run already reviewed this hunk with this reviewer. */
  reviewedBefore: boolean;
}

/** A changed file, as the reviewer sees it after Warden's filters. */
export interface ReviewFile {
  /** Repository-relative path on the new side. */
  path: string;
  status: 'added' | 'removed' | 'modified' | 'renamed';
  /** Language Warden detected for the file, such as `python` or `typescript`. */
  language: string;
  hunks: readonly ReviewHunk[];
  /**
   * The whole file before the change, at its old path for a rename. Undefined
   * for an added file. Throws when Warden cannot rebuild it.
   */
  before(): Promise<string | undefined>;
  /** The whole file after the change. Undefined for a removed file. Throws when Warden cannot read it. */
  after(): Promise<string | undefined>;
}

/**
 * What kind of file a changed file is, as `warden.classifyFiles` says:
 * `source` (code people write), `test`, `config` (including CI, infra, and
 * IaC), `generated`, `vendored`, `minified` (minified or bundled output),
 * `lockfile`, `docs` (prose), `data` (fixtures and data files), `binary`
 * (images, fonts, archives, and other assets), or `snapshot` (test snapshots).
 */
export const FILE_KINDS = ['source', 'test', 'config', 'generated', 'vendored', 'minified', 'lockfile', 'docs', 'data', 'binary', 'snapshot'] as const;

/** One of `FILE_KINDS`. */
export type FileKind = (typeof FILE_KINDS)[number];

/** One file's kind, from `warden.classifyFiles`. */
export interface FileClass {
  path: string;
  kind: FileKind;
  /** One sentence on why. */
  reason: string;
  /** `rule` when Warden's path and header rules decided, `model` when the auxiliary model did. */
  by: 'rule' | 'model';
}

/** A commit the pull request starts from or ends at. */
export interface ReviewCommit {
  ref: string;
  sha: string;
}

/**
 * The pull request, already filtered by triggers, ignore rules, and size
 * limits. A reviewer never sees a file the config excludes.
 */
export interface ReviewPullRequest {
  title: string;
  body: string | null;
  base: ReviewCommit;
  head: ReviewCommit;
  files: readonly ReviewFile[];
  /**
   * True on a schedule run. There is no diff: each file in scope is an added
   * file with one hunk that holds the whole file, and base and head are the
   * same commit.
   */
  scheduled: boolean;
}

/** What a reviewer has spent on models so far in this run. */
export interface ReviewSpend {
  inputTokens: number;
  outputTokens: number;
  costUSD: number;
}

/** One match from `warden.search`. */
export interface SearchMatch {
  path: string;
  line: number;
  text: string;
}

/** What `warden.search` found. */
export interface SearchResult {
  matches: SearchMatch[];
  /** True when there were more matches than Warden returns. Search for something narrower. */
  truncated: boolean;
}

/** Why `warden.readFile` returned no text. */
export type ReadFileSkipReason = 'not_found' | 'ignored' | 'outside_repo' | 'too_large';

/** What `warden.readFile` read: the text, or the reason there is none. */
export type ReadFileResult =
  | { ok: true; text: string }
  | { ok: false; reason: ReadFileSkipReason };

/**
 * What `warden.runSkill` did with one slice.
 * - `reviewed`: the skill's agent reviewed it and found `findings`, maybe none.
 * - `skipped`: the skill's own filter left it out before any model call, such
 *   as integrity-review reading only lockfiles.
 * - `failed`: the agent could not review it. `code` is Warden's error code,
 *   such as `max_turns`, `provider_unavailable`, or `aborted`. Warden records
 *   the slice as failed in the report.
 */
export type RunSkillResult =
  | { status: 'reviewed'; findings: ReviewFinding[] }
  | { status: 'skipped'; reason: 'not_relevant' }
  | { status: 'failed'; code: string; message: string };

/**
 * A piece of one file's diff that is reviewed in one go: one hunk, part of a
 * big hunk, or nearby hunks joined together.
 */
export interface ReviewSlice {
  path: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header?: string;
  /** Unified diff lines, each with its ` `, `+`, or `-` prefix. */
  lines: readonly string[];
}

/** Settings for `warden.ask`. Unset model fields use `warden.models.auxiliary`. */
export interface AskOptions<Answer = string> {
  model?: string;
  effort?: Effort;
  /**
   * Ask for a JSON answer and return what `schema.parse` returns, instead of
   * text. Warden shows the model a zod schema as JSON Schema. For any other
   * schema, describe the JSON shape in the question.
   */
  schema?: OptionsSchema<Answer>;
  /**
   * Returned instead of throwing when the model call fails or its answer does
   * not parse. `ask` still throws when the whole run must stop.
   */
  fallback?: Answer;
  /** Short name for the question in traces, such as `file_kind`. */
  kind?: string;
}

/** Model settings for `warden.runAgent`. Unset fields use `warden.models.agent`. */
export interface AgentOptions {
  /** System prompt. Warden adds its read-only tool rules. */
  system?: string;
  model?: string;
  /** Turns for this agent. Never more than the configured `maxTurns`; a higher value is lowered to it. */
  maxTurns?: number;
  effort?: Effort;
}

/** The model settings from `warden.toml` that apply to this reviewer. */
export interface ReviewerModels {
  /** The model that reads the repo and runs skills. */
  agent: { model?: string; maxTurns?: number; effort?: Effort };
  /** The cheaper model for one-off questions. */
  auxiliary: { model?: string; effort?: Effort };
}

/** The shared settings from `warden.toml` that apply to this reviewer. Warden enforces them. */
export interface ReviewerSettings {
  paths?: readonly string[];
  ignorePaths?: readonly string[];
  failOn?: Severity | 'off';
  reportOn?: Severity | 'off';
  minConfidence?: Confidence | 'off';
  maxFindings?: number;
  incremental?: boolean;
  verification: { enabled: boolean };
  /**
   * File kinds the default `include` leaves out. Set by the plugin's
   * `skipFileKinds`, and by `skipFileKinds` in its `warden.toml` section,
   * which wins. Empty means every file is reviewed.
   */
  skipFileKinds: readonly FileKind[];
}

/** The tools Warden gives a reviewer. */
export interface WardenToolkit<Options = undefined> {
  /**
   * Read a file at the head commit. Returns `{ ok: false, reason }` for a
   * file that is missing, ignored, outside the repo, or too large. Throws
   * when git fails.
   */
  readFile(path: string): Promise<ReadFileResult>;
  /** Find lines that contain `text` at the head commit, skipping ignored files. Throws when git fails. */
  search(text: string): Promise<SearchResult>;
  /**
   * Ask a model one question with no tools. Returns the answer as text, or,
   * with `schema`, the parsed answer. Throws when the call fails or the answer
   * does not parse, unless `fallback` is set. Always throws when the whole run
   * must stop, such as when the model login is wrong or the run was aborted.
   */
  ask(question: string, options?: Omit<AskOptions, 'schema'>): Promise<string>;
  ask<Answer>(question: string, options: AskOptions<Answer> & { schema: OptionsSchema<Answer> }): Promise<Answer>;
  /**
   * Say what kind of file each one is, in the order given. Warden decides from
   * the path and the file's first lines when it can, and asks the auxiliary
   * model about the rest in a few batched calls. A file the model gives no
   * clear answer for, or any file when the call fails, is `source`.
   */
  classifyFiles(files: readonly ReviewFile[]): Promise<FileClass[]>;
  /** Run a prompt as an agent that can read the repo, and get its final answer as text. */
  runAgent(prompt: string, options?: AgentOptions): Promise<string>;
  /**
   * Review one slice with a skill's agent, the way Warden reviews a SKILL.md
   * skill. `skill` is a skill the plugin ships in its `skills/` directory, a
   * built-in skill name, or a path to a skill. Says whether the slice was
   * reviewed, skipped, or failed. One failed slice does not stop the others.
   * Throws when the whole run must stop, such as when the model login is wrong.
   */
  runSkill(skill: string, slice: ReviewSlice): Promise<RunSkillResult>;
  /**
   * Split big hunks and join nearby small ones into slices, the way Warden
   * does for skills. `hunks` defaults to all of the file's hunks and must
   * come from `file.hunks`.
   */
  slice(file: ReviewFile, hunks?: readonly ReviewHunk[]): ReviewSlice[];
  /**
   * Warden's check of a reviewer's findings: merge duplicates, drop the ones
   * a second look does not confirm, and join one problem found in several
   * places. `skill` names the criteria to check against, as in `runSkill`,
   * and defaults to the plugin's `skill`. The second look is skipped when
   * `verification` is off. Returns the findings that are left.
   */
  verify(findings: readonly ReviewFinding[], skill?: string): Promise<ReviewFinding[]>;
  /** Add a line to the reviewer's trace. */
  log(...parts: unknown[]): void;
  /**
   * What this reviewer has spent on models so far, across `ask`, `runAgent`,
   * `runSkill`, and `verify`. A plugin with its own cost limit checks this
   * before its next model call.
   */
  spent(): ReviewSpend;
  /** The plugin's own settings from `warden.toml`, already checked by its `options` schema. */
  options: Options;
  models: ReviewerModels;
  settings: ReviewerSettings;
}

/** What a reviewer returns. */
export interface ReviewResult {
  findings: readonly ReviewFinding[];
  /**
   * The files and hunks the reviewer actually looked at, as files from
   * `pr.files` with fewer hunks. Defaults to every hunk. Hunks left out are
   * not recorded as reviewed, so the next push looks at them again.
   */
  covered?: readonly ReviewFile[];
}

/** Anything with a `parse` method, such as a zod schema. Checks plugin options and `warden.ask` answers. */
export interface OptionsSchema<Options> {
  parse(input: unknown): Options;
}

/**
 * The steps of a review. `review` is the main hook and runs once per run.
 * The default `review` is a short loop over the other four, so a plugin can
 * change one step and keep the rest. A plugin that writes its own `review`
 * can still call `this.include`, `this.select`, `this.slice`, and
 * `this.reviewSlice`. Write hooks as methods, not arrow functions, so `this`
 * is the plugin.
 */
export interface ReviewHooks<Options = unknown> {
  /**
   * Pick the files to review, from the files with hunks no earlier run
   * reviewed. Returns some of `files`. The default keeps every file, unless
   * `warden.settings.skipFileKinds` lists kinds: then it calls
   * `warden.classifyFiles` and leaves out the files of those kinds.
   */
  include(files: readonly ReviewFile[], warden: WardenToolkit<Options>): Promise<readonly ReviewFile[]>;
  /**
   * Keep or skip a hunk. The default keeps every hunk. The default `review`
   * skips hunks an earlier run already reviewed before it calls `select`.
   */
  select(hunk: ReviewHunk, file: ReviewFile): boolean;
  /** Group a file's kept hunks into slices. The default is `warden.slice(file, hunks)`. */
  slice(file: ReviewFile, hunks: readonly ReviewHunk[], warden: WardenToolkit<Options>): ReviewSlice[] | Promise<ReviewSlice[]>;
  /**
   * Review one slice. The default runs the plugin's `skill` with
   * `warden.runSkill` and returns its findings. Warden records a skipped or
   * failed slice in the report, so the default returns no findings for it.
   */
  reviewSlice(slice: ReviewSlice, warden: WardenToolkit<Options>): Promise<ReviewFinding[]>;
  /** Review the pull request and return findings. The default is the loop in `review.ts`. */
  review(pr: ReviewPullRequest, warden: WardenToolkit<Options>): Promise<ReviewResult>;
}

/** A validated plugin, as `defineWardenPlugin` returns it. Every hook is set, to the plugin's own or the default. */
export interface WardenPlugin<Options = unknown> extends ReviewHooks<Options> {
  /** Lowercase id, such as `security`. Also the reviewer's name in config, check runs, and findings. */
  name: string;
  /** Filesystem path of the plugin package, where its `skills/` directory lives. */
  root?: string;
  options?: OptionsSchema<Options>;
  /** The skill the default `reviewSlice` runs and `warden.verify` checks against. */
  skill?: string;
  /** File kinds the default `include` leaves out. None when unset. */
  skipFileKinds?: readonly FileKind[];
}

/** Input to `defineWardenPlugin`. Hooks left out use the defaults. */
export type WardenPluginInput<Options = undefined> = Partial<ReviewHooks<Options>> & ThisType<WardenPlugin<Options>> & {
  name: string;
  /**
   * Where the plugin package lives: pass `import.meta.url`, and Warden uses the
   * nearest directory above it with a package.json. A directory path also
   * works. Needed to run shipped skills.
   */
  root?: string | URL;
  /** Schema for `[plugins.<name>.options]`. Without one, the plugin takes no options. */
  options?: OptionsSchema<Options>;
  /** The skill the default `reviewSlice` runs, such as one in the plugin's `skills/` directory. */
  skill?: string;
  /**
   * File kinds the default `include` leaves out, such as `['generated',
   * 'lockfile']`. None by default. A repo can change the list, or turn it off
   * with `skipFileKinds = []`, in the plugin's `warden.toml` section.
   */
  skipFileKinds?: readonly FileKind[];
};

const HOOKS = ['include', 'select', 'slice', 'reviewSlice', 'review'] as const;

const NAME_RE = /^[a-z][a-z0-9-]*$/;

/** The package directory for `root`: a directory as given, or the nearest one with a package.json above a file. */
function rootPath(root: string | URL | undefined): string | undefined {
  if (root === undefined) return undefined;
  const path = typeof root === 'string' && !root.startsWith('file:') ? root : fileURLToPath(root);
  if (!existsSync(path) || !statSync(path).isFile()) return path;
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json'))) return dir;
    if (dirname(dir) === dir) return dirname(path);
  }
}

/** Define and validate a Warden plugin, so a bad definition fails when its module loads. */
export function defineWardenPlugin<Options = undefined>(input: WardenPluginInput<Options>): WardenPlugin<Options> {
  const label = `Warden plugin "${input.name}"`;
  if (!NAME_RE.test(input.name)) {
    throw new Error(`Warden plugin name ${JSON.stringify(input.name)} must be a lowercase identifier.`);
  }
  for (const hook of HOOKS) {
    if (input[hook] !== undefined && typeof input[hook] !== 'function') {
      throw new Error(`${label} ${hook} must be a function.`);
    }
  }
  if (input.options !== undefined && typeof input.options?.parse !== 'function') {
    throw new Error(`${label} options must have a parse method.`);
  }
  if (input.skill !== undefined && (typeof input.skill !== 'string' || input.skill.length === 0)) {
    throw new Error(`${label} skill must be a skill name or path.`);
  }
  if (input.skipFileKinds !== undefined
    && (!Array.isArray(input.skipFileKinds) || !input.skipFileKinds.every((kind) => (FILE_KINDS as readonly unknown[]).includes(kind)))) {
    throw new Error(`${label} skipFileKinds must list kinds from ${FILE_KINDS.join(', ')}.`);
  }
  const root = rootPath(input.root);
  return {
    name: input.name,
    ...(root !== undefined && { root }),
    ...(input.options && { options: input.options }),
    ...(input.skill !== undefined && { skill: input.skill }),
    ...(input.skipFileKinds !== undefined && { skipFileKinds: [...input.skipFileKinds] }),
    include: input.include ?? defaultHooks.include,
    select: input.select ?? defaultHooks.select,
    slice: input.slice ?? defaultHooks.slice,
    reviewSlice: input.reviewSlice ?? defaultHooks.reviewSlice,
    review: input.review ?? defaultHooks.review,
  } as WardenPlugin<Options>;
}

/**
 * Check a plugin's raw `options` against its schema. Throws with the plugin
 * name when the value is bad, or when a plugin with no schema gets options.
 */
export function parseWardenPluginOptions<Options>(plugin: WardenPlugin<Options>, raw: unknown): Options {
  if (!plugin.options) {
    if (raw !== undefined && !(typeof raw === 'object' && raw !== null && Object.keys(raw).length === 0)) {
      throw new Error(`Warden plugin "${plugin.name}" takes no options.`);
    }
    return undefined as Options;
  }
  try {
    return plugin.options.parse(raw ?? {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid options for Warden plugin "${plugin.name}": ${message}`, { cause: error });
  }
}
