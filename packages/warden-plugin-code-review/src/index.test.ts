import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { defaultHooks, type ReviewFile, type ReviewHunk } from '@sentry/warden-plugin-api';
import { describe, expect, it } from 'vitest';
import codeReviewPlugin from './index.js';

const PACKAGE_ROOT = join(import.meta.dirname, '..');
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills');
const BUILTIN_SKILL_DIR = join(PACKAGE_ROOT, '..', 'warden', 'src', 'builtin-skills', 'code-review');

function hunk(overrides: Partial<ReviewHunk> = {}): ReviewHunk {
  return { oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: ['+x'], commentOnly: false, reviewedBefore: false, ...overrides };
}

function file(path: string): ReviewFile {
  return { path, status: 'modified', language: 'typescript', hunks: [], before: async () => undefined, after: async () => undefined };
}

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

describe('codeReviewPlugin', () => {
  it('ships its skill in its skills/ directory', () => {
    const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect(dirs).toEqual([codeReviewPlugin.skill]);
  });

  // The eval A/B compares this plugin against the built-in skill, so only the
  // select hook may differ. Delete this check when the plugin replaces the built-in.
  it('ships the same code-review skill files as the built-in skill', () => {
    const pluginSkillDir = join(SKILLS_DIR, 'code-review');
    expect(files(pluginSkillDir)).toEqual(files(BUILTIN_SKILL_DIR));
    for (const file of files(BUILTIN_SKILL_DIR)) {
      expect(readFileSync(join(pluginSkillDir, file), 'utf8'), file).toBe(readFileSync(join(BUILTIN_SKILL_DIR, file), 'utf8'));
    }
  });

  it('reads only hunks that change code', () => {
    expect(codeReviewPlugin.select(hunk(), file('src/a.ts'))).toBe(true);
    expect(codeReviewPlugin.select(hunk({ commentOnly: true }), file('src/a.ts'))).toBe(false);
    expect(codeReviewPlugin.select(hunk({ reviewedBefore: true }), file('src/a.ts'))).toBe(false);
  });

  it('runs its skill with the default review', () => {
    expect(codeReviewPlugin.skill).toBe('code-review');
    expect(codeReviewPlugin.review).toBe(defaultHooks.review);
    expect(resolve(codeReviewPlugin.root ?? '')).toBe(PACKAGE_ROOT);
  });
});
