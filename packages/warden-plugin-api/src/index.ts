/**
 * Contract between Warden and its plugins. A plugin is exactly one reviewer:
 * Warden hands its `review` function the pull request and a toolkit, and the
 * reviewer returns findings. Plugins depend on this package, never on
 * `@sentry/warden`, and this package depends on nothing.
 */

import { fileURLToPath } from 'node:url';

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
  /** True when an earlier run already reviewed this hunk with this reviewer. */
  reviewedBefore(file: ReviewFile, hunk: ReviewHunk): boolean;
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

/** A piece of a file's diff as the built-in loop would send it to a model. */
export interface ReviewChunk {
  path: string;
  newStart: number;
  newCount: number;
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
   * Run the built-in review loop for a skill on these files. Pass files from
   * `pr.files`, with fewer hunks to review fewer. The loop leaves out hunks
   * `pr.reviewedBefore` reports. `skill` is a skill the plugin ships in its
   * `skills/` directory, a built-in skill name, or a path to a skill.
   */
  runSkill(skill: string, files: readonly ReviewFile[]): Promise<ReviewFinding[]>;
  /** Split and merge a file's hunks the way the built-in loop does. */
  chunk(file: ReviewFile): ReviewChunk[];
  /**
   * The built-in second look that drops weak findings. `skill` names the
   * criteria to check against, as in `runSkill`. Returns the findings it kept.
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

/** A validated plugin, as `defineWardenPlugin` returns it. */
export interface WardenPlugin<Options = unknown> {
  /** Lowercase id, such as `security`. Also the reviewer's name in config, check runs, and findings. */
  name: string;
  /** Filesystem path of the plugin package, where its `skills/` directory lives. */
  root?: string;
  options?: OptionsSchema<Options>;
  /** Review the pull request and return findings. Runs once per run. */
  review?(pr: ReviewPullRequest, warden: WardenToolkit<Options>): Promise<ReviewResult>;
  /** @deprecated Skills whose hunks the `select` hook filters. */
  skills: readonly string[];
  /** @deprecated */
  hooks: WardenPluginHooks;
}

/** Input to `defineWardenPlugin`. */
export interface WardenPluginInput<Options = undefined> {
  name: string;
  /** The plugin package directory, such as `new URL('..', import.meta.url)`. Needed to run shipped skills. */
  root?: string | URL;
  /** Schema for `[plugins.<name>.options]`. Without one, the plugin takes no options. */
  options?: OptionsSchema<Options>;
  review?(pr: ReviewPullRequest, warden: WardenToolkit<Options>): Promise<ReviewResult>;
  /** @deprecated */
  skills?: readonly string[];
  /** @deprecated */
  hooks?: WardenPluginHooks;
}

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
  if (input.review !== undefined && typeof input.review !== 'function') {
    throw new Error(`${label} review must be a function.`);
  }
  if (input.options !== undefined && typeof input.options?.parse !== 'function') {
    throw new Error(`${label} options must have a parse method.`);
  }
  const skills = input.skills ?? [];
  if (!input.review && skills.length === 0) {
    throw new Error(`${label} must define review.`);
  }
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
    ...(input.review && { review: input.review }),
    skills: [...skills],
    hooks: { ...hooks },
  };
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
