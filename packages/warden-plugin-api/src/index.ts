/**
 * Contract between Warden and its plugins. A plugin is exactly one reviewer:
 * Warden hands its `review` hook the pull request and a toolkit, and the
 * reviewer returns findings. Every hook has a default, so a plugin sets only
 * the hooks it wants to change. Plugins depend on this package, never on
 * `@sentry/warden`, and this package depends on nothing.
 */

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
  /**
   * True when the hunk changes only comments or whitespace. Warden parses both
   * versions of the file to tell. False when it changes code, or when Warden
   * cannot tell, such as for a language it does not parse.
   */
  commentOnly: boolean;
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
 * A piece of one file's diff that is reviewed in one go: one hunk, part of a
 * big hunk, or nearby hunks joined together.
 */
export interface ReviewChunk {
  path: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header?: string;
  /** Unified diff lines, each with its ` `, `+`, or `-` prefix. */
  lines: readonly string[];
}

/** Model settings for `warden.ask`. Unset fields use `warden.models.auxiliary`. */
export interface AskOptions {
  model?: string;
  effort?: Effort;
}

/** Model settings for `warden.runAgent`. Unset fields use `warden.models.agent`. */
export interface AgentOptions {
  /** System prompt. Warden adds its read-only tool rules. */
  system?: string;
  model?: string;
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
  /** Ask a model one question with no tools, and get its answer as text. */
  ask(question: string, options?: AskOptions): Promise<string>;
  /** Run a prompt as an agent that can read the repo, and get its final answer as text. */
  runAgent(prompt: string, options?: AgentOptions): Promise<string>;
  /**
   * Review one chunk with a skill's agent, the way Warden reviews a SKILL.md
   * skill, and get its findings. `skill` is a skill the plugin ships in its
   * `skills/` directory, a built-in skill name, or a path to a skill. A chunk
   * the agent could not review is recorded as failed and returns no findings.
   * Throws when the run must stop, such as when the model login is wrong.
   */
  runSkill(skill: string, chunk: ReviewChunk): Promise<ReviewFinding[]>;
  /**
   * Split big hunks and join nearby small ones into chunks, the way Warden
   * does for skills. `hunks` defaults to all of the file's hunks and must
   * come from `file.hunks`.
   */
  chunk(file: ReviewFile, hunks?: readonly ReviewHunk[]): ReviewChunk[];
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

/** Anything with a `parse` method, such as a zod schema. */
export interface OptionsSchema<Options> {
  parse(input: unknown): Options;
}

/**
 * Hooks run in-process for every hunk of the plugin's skills. Kept only until
 * the security and code-review plugins become reviewers.
 *
 * @deprecated Write a `review` function instead.
 */
export interface WardenPluginHooks {
  /** Whether the skill should read this hunk. */
  select?: (hunk: PluginHunk) => boolean;
}

/** One diff hunk, as a `select` hook sees it. @deprecated Use `ReviewHunk`. */
export interface PluginHunk {
  filename: string;
  language: string;
  newStart: number;
  lines: readonly string[];
  commentOnly: boolean;
}

/**
 * The steps of a review. `review` is the main hook and runs once per run.
 * The default `review` is a short loop over the other three, so a plugin can
 * change one step and keep the rest. A plugin that writes its own `review`
 * can still call `this.select`, `this.chunk`, and `this.reviewChunk`. Write
 * hooks as methods, not arrow functions, so `this` is the plugin.
 */
export interface ReviewHooks<Options = unknown> {
  /** Keep or skip a hunk. The default skips hunks an earlier run already reviewed. */
  select(hunk: ReviewHunk, file: ReviewFile): boolean;
  /** Group a file's kept hunks into chunks. The default is `warden.chunk(file, hunks)`. */
  chunk(file: ReviewFile, hunks: readonly ReviewHunk[], warden: WardenToolkit<Options>): ReviewChunk[] | Promise<ReviewChunk[]>;
  /** Review one chunk. The default runs the plugin's `skill` with `warden.runSkill`. */
  reviewChunk(chunk: ReviewChunk, warden: WardenToolkit<Options>): Promise<ReviewFinding[]>;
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
  /** The skill the default `reviewChunk` runs and `warden.verify` checks against. */
  skill?: string;
  /** @deprecated Skills whose hunks the `select` hook filters. */
  skills: readonly string[];
  /** @deprecated */
  hooks: WardenPluginHooks;
}

/** Input to `defineWardenPlugin`. Hooks left out use the defaults. */
export type WardenPluginInput<Options = undefined> = Partial<ReviewHooks<Options>> & ThisType<WardenPlugin<Options>> & {
  name: string;
  /** The plugin package directory, such as `new URL('..', import.meta.url)`. Needed to run shipped skills. */
  root?: string | URL;
  /** Schema for `[plugins.<name>.options]`. Without one, the plugin takes no options. */
  options?: OptionsSchema<Options>;
  /** The skill the default `reviewChunk` runs, such as one in the plugin's `skills/` directory. */
  skill?: string;
  /** @deprecated */
  skills?: readonly string[];
  /** @deprecated */
  hooks?: WardenPluginHooks;
};

const HOOKS = ['select', 'chunk', 'reviewChunk', 'review'] as const;

const NAME_RE = /^[a-z][a-z0-9-]*$/;

function rootPath(root: string | URL | undefined): string | undefined {
  if (root === undefined) return undefined;
  if (typeof root === 'string' && !root.startsWith('file:')) return root;
  return fileURLToPath(root);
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
  const skills = input.skills ?? [];
  for (const skill of skills) {
    if (!NAME_RE.test(skill)) {
      throw new Error(`${label} skill name ${JSON.stringify(skill)} must be a lowercase identifier.`);
    }
  }
  if (new Set(skills).size !== skills.length) {
    throw new Error(`${label} lists a skill more than once.`);
  }
  const hooks = input.hooks ?? {};
  if (hooks.select !== undefined && typeof hooks.select !== 'function') {
    throw new Error(`${label} hooks.select must be a function.`);
  }
  const root = rootPath(input.root);
  return {
    name: input.name,
    ...(root !== undefined && { root }),
    ...(input.options && { options: input.options }),
    ...(input.skill !== undefined && { skill: input.skill }),
    select: input.select ?? defaultHooks.select,
    chunk: input.chunk ?? defaultHooks.chunk,
    reviewChunk: input.reviewChunk ?? defaultHooks.reviewChunk,
    review: input.review ?? defaultHooks.review,
    skills: [...skills],
    hooks: { ...hooks },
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
