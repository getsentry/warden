import { describe, expect, it } from 'vitest';
import { skillArm } from './plugins.js';

describe('skillArm', () => {
  it('runs the built-in skill, the plugin, or the orchestrated plugin', () => {
    expect(skillArm('security-review', 'off')).toEqual({ skill: '../warden/src/builtin-skills/security-review/SKILL.md' });
    expect(skillArm('security-review', 'on').plugin?.name).toBe('security-review');
    expect(skillArm('security-review', 'orchestrated')).toEqual({
      skill: '../warden-plugin-security-review-orchestrated/skills/security-review/SKILL.md',
      plugin: expect.objectContaining({ name: 'security-review-orchestrated' }),
    });
  });

  it('rejects the orchestrated arm for a skill that has none', () => {
    expect(() => skillArm('code-review', 'orchestrated')).toThrow('WARDEN_EVAL_PLUGINS=orchestrated has no code-review plugin');
  });
});
