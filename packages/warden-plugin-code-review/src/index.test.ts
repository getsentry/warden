import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { defaultHooks } from '@sentry/warden-plugin-api';
import { describe, expect, it } from 'vitest';
import codeReviewPlugin from './index.js';

const PACKAGE_ROOT = join(import.meta.dirname, '..');
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills');
const BUILTIN_SKILL_DIR = join(PACKAGE_ROOT, '..', 'warden', 'src', 'builtin-skills', 'code-review');

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

describe('codeReviewPlugin', () => {
  it('ships its skill under its root', () => {
    expect(codeReviewPlugin.root).toBe(PACKAGE_ROOT);
    expect(readdirSync(SKILLS_DIR)).toEqual(['code-review']);
  });

  // The eval A/B compares this plugin against the built-in skill, so the
  // skill files must match. Delete this check when the plugin replaces the built-in.
  it('ships the same code-review skill files as the built-in skill', () => {
    const pluginSkillDir = join(SKILLS_DIR, 'code-review');
    expect(files(pluginSkillDir)).toEqual(files(BUILTIN_SKILL_DIR));
    for (const file of files(BUILTIN_SKILL_DIR)) {
      expect(readFileSync(join(pluginSkillDir, file), 'utf8'), file).toBe(readFileSync(join(BUILTIN_SKILL_DIR, file), 'utf8'));
    }
  });

  it('runs its skill with the default hooks, and skips the file kinds it lists', () => {
    expect(codeReviewPlugin.skill).toBe('code-review');
    expect(codeReviewPlugin.skipFileKinds).toEqual(['generated', 'vendored', 'minified', 'lockfile', 'binary', 'snapshot']);
    expect(codeReviewPlugin.include).toBe(defaultHooks.include);
    expect(codeReviewPlugin.select).toBe(defaultHooks.select);
    expect(codeReviewPlugin.review).toBe(defaultHooks.review);
  });
});
