/**
 * Contract between Warden and its plugins. A plugin is a package that ships
 * skills in its `skills/` directory and, optionally, hooks that run alongside
 * those skills. Plugins depend on this package, never on `@sentry/warden`.
 */

/** One diff hunk, as a plugin hook sees it. Warden owns this view. */
export interface PluginHunk {
  /** Repository-relative path of the changed file. */
  filename: string;
  /** Language Warden detected for the file, such as `python` or `typescript`. */
  language: string;
  /** New-side line number of the first line in `lines`. */
  newStart: number;
  /** Unified diff lines, each with its ` `, `+`, or `-` prefix. */
  lines: readonly string[];
}

/**
 * A deterministic pointer at one changed line. Leads tell the model where to
 * look, never what to conclude: the skill's evidence bar still decides
 * whether anything is reported.
 */
export interface PluginLead {
  /** Stable rule id, used for telemetry and per-rule eval breakdowns. */
  ruleId: string;
  /** New-side line number of the changed line that matched. */
  line: number;
  /** One neutral sentence naming the pattern and what to check. */
  message: string;
}

/**
 * Hooks run in-process for every hunk of the plugin's skills. They must be
 * pure: no I/O, no model calls, no environment reads.
 */
export interface WardenPluginHooks {
  /** Leads for one hunk, added to the hunk prompt. */
  leads?: (hunk: PluginHunk) => readonly PluginLead[];
}

/** A validated plugin definition, as `defineWardenPlugin` returns it. */
export interface WardenPlugin {
  /** Lowercase plugin id, such as `security`. */
  name: string;
  /** Names of the skills in the package `skills/` directory. Hooks apply only to these. */
  skills: readonly string[];
  hooks: WardenPluginHooks;
}

/** Input to `defineWardenPlugin`. */
export interface WardenPluginInput {
  name: string;
  skills: readonly string[];
  hooks?: WardenPluginHooks;
}

const NAME_RE = /^[a-z][a-z0-9-]*$/;

/** Define and validate a Warden plugin, so a bad definition fails when its module loads. */
export function defineWardenPlugin(input: WardenPluginInput): WardenPlugin {
  if (!NAME_RE.test(input.name)) {
    throw new Error(`Warden plugin name ${JSON.stringify(input.name)} must be a lowercase identifier.`);
  }
  if (input.skills.length === 0) {
    throw new Error(`Warden plugin "${input.name}" must ship at least one skill.`);
  }
  for (const skill of input.skills) {
    if (!NAME_RE.test(skill)) {
      throw new Error(`Warden plugin "${input.name}" skill name ${JSON.stringify(skill)} must be a lowercase identifier.`);
    }
  }
  if (new Set(input.skills).size !== input.skills.length) {
    throw new Error(`Warden plugin "${input.name}" lists a skill more than once.`);
  }
  const hooks = input.hooks ?? {};
  if (hooks.leads !== undefined && typeof hooks.leads !== 'function') {
    throw new Error(`Warden plugin "${input.name}" hooks.leads must be a function.`);
  }
  return {
    name: input.name,
    skills: [...input.skills],
    hooks: { ...hooks },
  };
}
