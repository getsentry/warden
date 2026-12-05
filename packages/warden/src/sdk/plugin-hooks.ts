import type { WardenPlugin } from '@sentry/warden-plugin-api';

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
