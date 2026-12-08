import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { defaultHooks, defineWardenPlugin, parseWardenPluginOptions, type RunSkillResult, type WardenToolkit } from './index.js';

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
    expect(plugin.slice).toBe(defaultHooks.slice);
    expect(plugin.reviewSlice).toBe(defaultHooks.reviewSlice);
    expect(plugin.review).toBe(defaultHooks.review);
  });

  it('returns findings from the default reviewSlice only for a reviewed slice', async () => {
    const plugin = defineWardenPlugin({ name: 'plain', skill: 'x' });
    const slice = { path: 'a.ts', oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [] };
    const finding = { severity: 'low', title: 't', description: 'd' } as const;
    const results: RunSkillResult[] = [
      { status: 'reviewed', findings: [finding] },
      { status: 'skipped', reason: 'not_relevant' },
      { status: 'failed', code: 'max_turns', message: 'ran out of turns' },
    ];
    const found = [];
    for (const result of results) {
      const warden = { runSkill: async () => result } as unknown as WardenToolkit;
      found.push(await plugin.reviewSlice(slice, warden));
    }
    expect(found).toEqual([[finding], [], []]);
  });

  it('keeps every hunk in the default select', () => {
    const hunk = { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [], commentOnly: false };
    const plugin = defineWardenPlugin({ name: 'plain', skill: 'x' });
    const file = { path: 'a.ts', status: 'modified', language: 'typescript', hunks: [], before: async () => '', after: async () => '' } as const;
    expect(plugin.select({ ...hunk, reviewedBefore: false }, file)).toBe(true);
    expect(plugin.select({ ...hunk, reviewedBefore: true }, file)).toBe(true);
  });

  it('skips hunks reviewed before in the default review, before select sees them', async () => {
    const fresh = { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ['+a'], commentOnly: false, reviewedBefore: false };
    const old = { ...fresh, oldStart: 9, newStart: 9, lines: ['+b'], reviewedBefore: true };
    const file = { path: 'a.ts', status: 'modified', language: 'typescript', hunks: [fresh, old], before: async () => '', after: async () => '' } as const;
    const selected: unknown[] = [];
    const sliced: unknown[] = [];
    const plugin = defineWardenPlugin({
      name: 'plain',
      skill: 'x',
      select(hunk) {
        selected.push(hunk);
        return true;
      },
    });
    const warden = {
      slice: (f: typeof file, hunks: readonly (typeof fresh)[]) => {
        sliced.push(...hunks);
        return hunks.map((hunk) => ({ path: f.path, ...hunk }));
      },
      runSkill: async () => ({ status: 'reviewed', findings: [] }),
      verify: async (findings: unknown[]) => findings,
    } as unknown as WardenToolkit;
    const pr = { title: 't', body: null, base: { ref: 'main', sha: 'a' }, head: { ref: 'b', sha: 'b' }, files: [file], scheduled: false };
    await plugin.review(pr, warden);
    expect(selected).toEqual([fresh]);
    expect(sliced).toEqual([fresh]);
    expect(pr.files[0]?.hunks).toEqual([fresh, old]);
  });

  it('turns a module URL into its package directory', () => {
    const pkg = mkdtempSync(join(tmpdir(), 'warden-plugin-api-'));
    try {
      mkdirSync(join(pkg, 'dist'));
      writeFileSync(join(pkg, 'package.json'), '{}');
      writeFileSync(join(pkg, 'dist', 'index.js'), '');
      const plugin = defineWardenPlugin({ name: 'security', root: pathToFileURL(join(pkg, 'dist', 'index.js')).href, review });
      expect(plugin.root).toBe(pkg);
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });

  it.each([
    [{ name: 'Security', review }, 'must be a lowercase identifier'],
    [{ name: 'security', review: 'nope' }, 'review must be a function'],
    [{ name: 'security', select: 'nope' }, 'select must be a function'],
    [{ name: 'security', skill: '' }, 'skill must be a skill name or path'],
    [{ name: 'security', review, options: {} }, 'options must have a parse method'],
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
