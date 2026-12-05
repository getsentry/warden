import type { HunkWithContext } from '../diff/index.js';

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
 * Code that runs alongside a skill's markdown. A skill opts in with
 * `metadata.warden-plugin: <name>` in its SKILL.md frontmatter, and only
 * plugins built into Warden can be named, so repository content never
 * executes as plugin code.
 */
export interface SkillPlugin {
  name: string;
  /** Leads for one hunk. Must be pure: no I/O, no model calls. */
  leads(hunk: HunkWithContext): PluginLead[];
}
