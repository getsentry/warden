import type { SkillDefinition } from '../config/schema.js';
import type { HunkWithContext } from '../diff/index.js';
import { securityReviewPlugin } from './security-review.js';
import type { PluginLead, SkillPlugin } from './types.js';

export type { PluginLead } from './types.js';

const BUILTIN_PLUGINS: ReadonlyMap<string, SkillPlugin> = new Map(
  [securityReviewPlugin].map((plugin) => [plugin.name, plugin])
);

/** True when `name` is a plugin built into this Warden version. */
export function isBuiltinPlugin(name: string): boolean {
  return BUILTIN_PLUGINS.has(name);
}

/** Leads the skill's plugin reports for one hunk, or none when the skill has no plugin. */
export function collectPluginLeads(skill: SkillDefinition, hunk: HunkWithContext): PluginLead[] {
  const plugin = skill.plugin ? BUILTIN_PLUGINS.get(skill.plugin) : undefined;
  return plugin ? plugin.leads(hunk) : [];
}
