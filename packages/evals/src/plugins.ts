import type { WardenPlugin } from '@sentry/warden-plugin-api';
import securityPlugin from '@sentry/warden-plugin-security';

// The security A/B: `off` runs the built-in security-review skill, `on`
// registers the security plugin, whose skill files match the built-in, so
// only the plugin hooks differ between arms.
const BUILTIN_SECURITY_SKILL = '../warden/src/builtin-skills/security-review/SKILL.md';
const PLUGIN_SECURITY_SKILL = '../warden-plugin-security/skills/security-review/SKILL.md';

/** The security-review skill path and registered plugins for one eval arm. */
export function securityReviewArm(plugins: boolean): { skill: string; plugins: readonly WardenPlugin[] } {
  return plugins
    ? { skill: PLUGIN_SECURITY_SKILL, plugins: [securityPlugin] }
    : { skill: BUILTIN_SECURITY_SKILL, plugins: [] };
}
