import type { WardenPlugin, WardenPluginHooks } from '@sentry/warden-plugin-api';
import type { PreparedFile } from './types.js';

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

/** Drop the hunks that a plugin's `select` hook declines, and count them. */
export function applyPluginSelect(
  select: NonNullable<WardenPluginHooks['select']>,
  files: PreparedFile[]
): { files: PreparedFile[]; skippedHunks: number } {
  let skippedHunks = 0;
  const selected: PreparedFile[] = [];
  for (const file of files) {
    const hunks = file.hunks.filter((hunkCtx) => {
      const keep = select({
        filename: hunkCtx.filename,
        language: hunkCtx.language,
        newStart: hunkCtx.hunk.newStart,
        lines: hunkCtx.hunk.lines,
      });
      if (!keep) skippedHunks++;
      return keep;
    });
    if (hunks.length > 0) selected.push({ filename: file.filename, hunks });
  }
  return { files: selected, skippedHunks };
}
