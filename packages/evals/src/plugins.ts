import type { WardenPlugin } from '@sentry/warden-plugin-api';
import codeReviewPlugin from '@sentry/warden-plugin-code-review';
import securityReviewPlugin from '@sentry/warden-plugin-security-review';

// The plugin A/B: `off` runs the built-in skill, `on` runs the plugin
// reviewer, which runs the same skill files on the hunks it keeps.
const PLUGINS = {
  'code-review': { plugin: codeReviewPlugin, dir: 'warden-plugin-code-review' },
  'security-review': { plugin: securityReviewPlugin, dir: 'warden-plugin-security-review' },
} as const;

/**
 * The skill path and plugin reviewer for one eval arm of `skill`. The skill
 * path sets up the eval repo in both arms. The reviewer, when set, runs in
 * place of the skill.
 */
export function skillArm(
  skill: keyof typeof PLUGINS,
  plugins: boolean
): { skill: string; plugin?: WardenPlugin } {
  const { plugin, dir } = PLUGINS[skill];
  return plugins
    ? { skill: `../${dir}/skills/${skill}/SKILL.md`, plugin }
    : { skill: `../warden/src/builtin-skills/${skill}/SKILL.md` };
}
