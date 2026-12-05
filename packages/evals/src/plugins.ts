import type { WardenPlugin } from '@sentry/warden-plugin-api';
import codeReviewPlugin from '@sentry/warden-plugin-code-review';
import securityPlugin from '@sentry/warden-plugin-security';

// The plugin A/B: `off` runs the built-in skill, `on` registers the plugin
// that ships the same skill files, so only the plugin hooks differ between arms.
const PLUGINS = {
  'code-review': { plugin: codeReviewPlugin, dir: 'warden-plugin-code-review' },
  'security-review': { plugin: securityPlugin, dir: 'warden-plugin-security' },
} as const;

/** The skill path and registered plugins for one eval arm of `skill`. */
export function skillArm(
  skill: keyof typeof PLUGINS,
  plugins: boolean
): { skill: string; plugins: readonly WardenPlugin[] } {
  const { plugin, dir } = PLUGINS[skill];
  return plugins
    ? { skill: `../${dir}/skills/${skill}/SKILL.md`, plugins: [plugin] }
    : { skill: `../warden/src/builtin-skills/${skill}/SKILL.md`, plugins: [] };
}
