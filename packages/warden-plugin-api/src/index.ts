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
  /**
   * True when Warden lexed both versions of the file and the hunk changes only
   * comments or insignificant whitespace. False when it changes code, or when
   * Warden cannot tell, such as for a language it does not lex.
   */
  inert: boolean;
}

/**
 * Hooks run in-process for every hunk of the plugin's skills. They must be
 * pure: no I/O, no model calls, no environment reads. A hook's answer may
 * depend only on its input, so the same hunk always gets the same answer.
 */
export interface WardenPluginHooks {
  /**
   * Whether the skill should read this hunk. Return false only for hunks the
   * skill can never report on, such as test-only code: a skipped hunk gets no
   * model call and no findings.
   */
  select?: (hunk: PluginHunk) => boolean;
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
  if (hooks.select !== undefined && typeof hooks.select !== 'function') {
    throw new Error(`Warden plugin "${input.name}" hooks.select must be a function.`);
  }
  return {
    name: input.name,
    skills: [...input.skills],
    hooks: { ...hooks },
  };
}
