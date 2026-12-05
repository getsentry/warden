import type { PluginLead, WardenPlugin } from '@sentry/warden-plugin-api';
import type { HunkWithContext } from '../diff/index.js';

/** Most leads one hunk can add to its prompt, whatever the plugin returns. */
const MAX_LEADS_PER_HUNK = 10;

/**
 * The registered plugin whose hooks apply to `skillName`. A plugin's hooks
 * apply only to the skills it ships, so two plugins cannot claim one skill.
 */
export function pluginForSkill(plugins: readonly WardenPlugin[] | undefined, skillName: string): WardenPlugin | undefined {
  const matches = (plugins ?? []).filter((plugin) => plugin.skills.includes(skillName));
  if (matches.length > 1) {
    throw new Error(`Skill "${skillName}" is claimed by more than one plugin: ${matches.map((plugin) => plugin.name).join(', ')}`);
  }
  return matches[0];
}

/** Leads the plugin reports for one hunk, capped per hunk. */
export function collectPluginLeads(plugin: WardenPlugin, hunkCtx: HunkWithContext): PluginLead[] {
  const leads = plugin.hooks.leads?.({
    filename: hunkCtx.filename,
    language: hunkCtx.language,
    newStart: hunkCtx.hunk.newStart,
    lines: hunkCtx.hunk.lines,
  }) ?? [];
  return leads.slice(0, MAX_LEADS_PER_HUNK);
}
