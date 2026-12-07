import { describe, expect, it } from 'vitest';
import { defaultHooks, defineWardenPlugin, parseWardenPluginOptions } from './index.js';

const review = async () => ({ findings: [] });

describe('defineWardenPlugin', () => {
  it('returns a reviewer plugin with its root as a path', () => {
    const plugin = defineWardenPlugin({ name: 'security', root: new URL('file:///pkg/security/'), review });
    expect(plugin.name).toBe('security');
    expect(plugin.root).toBe('/pkg/security/');
    expect(plugin.review).toBe(review);
  });

  it('fills in the default hooks a plugin leaves out', () => {
    const select = () => true;
    const plugin = defineWardenPlugin({ name: 'security', skill: 'security-review', select });
    expect(plugin.select).toBe(select);
    expect(plugin.skill).toBe('security-review');
    expect(plugin.chunk).toBe(defaultHooks.chunk);
    expect(plugin.reviewChunk).toBe(defaultHooks.reviewChunk);
    expect(plugin.review).toBe(defaultHooks.review);
  });

  it('skips hunks reviewed before by default', () => {
    const hunk = { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [], commentOnly: false };
    const plugin = defineWardenPlugin({ name: 'plain', skill: 'x' });
    const file = { path: 'a.ts', status: 'modified', language: 'typescript', hunks: [], before: async () => '', after: async () => '' } as const;
    expect(plugin.select({ ...hunk, reviewedBefore: false }, file)).toBe(true);
    expect(plugin.select({ ...hunk, reviewedBefore: true }, file)).toBe(false);
  });

  it('still accepts the old select hook until the plugins become reviewers', () => {
    const select = () => true;
    expect(defineWardenPlugin({ name: 'security', skills: ['security-review'], hooks: { select } })).toMatchObject({
      name: 'security',
      skills: ['security-review'],
      hooks: { select },
    });
  });

  it.each([
    [{ name: 'Security', review }, 'must be a lowercase identifier'],
    [{ name: 'security', review: 'nope' }, 'review must be a function'],
    [{ name: 'security', select: 'nope' }, 'select must be a function'],
    [{ name: 'security', skill: '' }, 'skill must be a skill name or path'],
    [{ name: 'security', review, options: {} }, 'options must have a parse method'],
    [{ name: 'security', skills: ['Security Review'] }, 'must be a lowercase identifier'],
    [{ name: 'security', skills: ['a', 'a'] }, 'more than once'],
    [{ name: 'security', skills: ['a'], hooks: { select: 'nope' } }, 'hooks.select must be a function'],
  ])('rejects %j', (input, message) => {
    expect(() => defineWardenPlugin(input as never)).toThrow(message);
  });
});

describe('parseWardenPluginOptions', () => {
  const schema = {
    parse(input: unknown) {
      const { level } = input as { level?: unknown };
      if (level !== undefined && typeof level !== 'number') throw new Error('level: expected number');
      return { level: level ?? 1 };
    },
  };

  it('returns the checked options, with defaults for a missing section', () => {
    const plugin = defineWardenPlugin({ name: 'tuned', options: schema, review });
    expect(parseWardenPluginOptions(plugin, { level: 3 })).toEqual({ level: 3 });
    expect(parseWardenPluginOptions(plugin, undefined)).toEqual({ level: 1 });
  });

  it('names the plugin when a value is bad', () => {
    const plugin = defineWardenPlugin({ name: 'tuned', options: schema, review });
    expect(() => parseWardenPluginOptions(plugin, { level: 'high' }))
      .toThrow('Invalid options for Warden plugin "tuned": level: expected number');
  });

  it('rejects options for a plugin with no schema', () => {
    const plugin = defineWardenPlugin({ name: 'plain', review });
    expect(parseWardenPluginOptions(plugin, undefined)).toBeUndefined();
    expect(parseWardenPluginOptions(plugin, {})).toBeUndefined();
    expect(() => parseWardenPluginOptions(plugin, { level: 1 })).toThrow('takes no options');
  });
});
