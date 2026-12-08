import type { WardenPlugin } from '@sentry/warden-plugin-api';
import codeReviewPlugin from '@sentry/warden-plugin-code-review';
import securityReviewPlugin from '@sentry/warden-plugin-security-review';
import securityReviewOrchestratedPlugin from '@sentry/warden-plugin-security-review-orchestrated';
import type { EvalPluginsMode } from './provider.js';

interface PluginArm {
  plugin: WardenPlugin;
  dir: string;
}

// The plugin A/B: `off` runs the built-in skill, `on` runs the plugin
// reviewer, which runs the same skill files on the hunks it keeps, and
// `orchestrated` runs the experimental variant where there is one.
const PLUGINS: Record<'code-review' | 'security-review', { on: PluginArm; orchestrated?: PluginArm }> = {
  'code-review': { on: { plugin: codeReviewPlugin, dir: 'warden-plugin-code-review' } },
  'security-review': {
    on: { plugin: securityReviewPlugin, dir: 'warden-plugin-security-review' },
    orchestrated: { plugin: securityReviewOrchestratedPlugin as WardenPlugin, dir: 'warden-plugin-security-review-orchestrated' },
  },
};

/**
 * The skill path and plugin reviewer for one eval arm of `skill`. The skill
 * path sets up the eval repo in every arm. The reviewer, when set, runs in
 * place of the skill. Throws for an `orchestrated` arm the skill does not have.
 */
export function skillArm(
  skill: keyof typeof PLUGINS,
  mode: EvalPluginsMode
): { skill: string; plugin?: WardenPlugin } {
  if (mode === 'off') return { skill: `../warden/src/builtin-skills/${skill}/SKILL.md` };
  const arm = PLUGINS[skill][mode];
  if (!arm) throw new Error(`WARDEN_EVAL_PLUGINS=${mode} has no ${skill} plugin`);
  return { skill: `../${arm.dir}/skills/${skill}/SKILL.md`, plugin: arm.plugin };
}
