import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { defaultHooks, type ReviewFile, type ReviewHunk } from '@sentry/warden-plugin-api';
import { describe, expect, it } from 'vitest';
import securityReviewPlugin from './index.js';

const PACKAGE_ROOT = join(import.meta.dirname, '..');
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills');
const BUILTIN_SKILL_DIR = join(PACKAGE_ROOT, '..', 'warden', 'src', 'builtin-skills', 'security-review');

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

describe('securityReviewPlugin', () => {
  it('ships its skill under its root', () => {
    expect(securityReviewPlugin.root).toBe(PACKAGE_ROOT);
    expect(readdirSync(SKILLS_DIR)).toEqual(['security-review']);
  });

  // The eval A/B compares this plugin against the built-in skill, so the
  // skill files must match. Delete this check when the plugin replaces the built-in.
  it('ships the same security-review skill files as the built-in skill', () => {
    const pluginSkillDir = join(SKILLS_DIR, 'security-review');
    expect(files(pluginSkillDir)).toEqual(files(BUILTIN_SKILL_DIR));
    for (const file of files(BUILTIN_SKILL_DIR)) {
      expect(readFileSync(join(pluginSkillDir, file), 'utf8'), file).toBe(readFileSync(join(BUILTIN_SKILL_DIR, file), 'utf8'));
    }
  });

  it('reads hunks of code files and skips the rest', () => {
    expect(securityReviewPlugin.select(hunk(), file('src/auth.ts'))).toBe(true);
    expect(securityReviewPlugin.select(hunk(), file('README.md'))).toBe(false);
    expect(securityReviewPlugin.select(hunk(), file('src/auth.test.ts'))).toBe(false);
    // A comment can hold a secret, so security-review reads comment-only hunks.
    expect(securityReviewPlugin.select(hunk({ commentOnly: true }), file('src/auth.ts'))).toBe(true);
  });

  it('runs its skill with the default review', () => {
    expect(securityReviewPlugin.skill).toBe('security-review');
    expect(securityReviewPlugin.review).toBe(defaultHooks.review);
  });
});
