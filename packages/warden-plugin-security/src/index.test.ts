import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import securityPlugin from './index.js';

const PACKAGE_ROOT = join(import.meta.dirname, '..');
const SKILLS_DIR = join(PACKAGE_ROOT, 'skills');
const BUILTIN_SKILL_DIR = join(PACKAGE_ROOT, '..', 'warden', 'src', 'builtin-skills', 'security-review');

function files(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(dir, join(entry.parentPath, entry.name)))
    .sort();
}

describe('securityPlugin', () => {
  it('lists exactly the skills in its skills/ directory', () => {
    const dirs = readdirSync(SKILLS_DIR, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    expect([...securityPlugin.skills].sort()).toEqual(dirs.sort());
  });

  // The eval A/B compares this plugin against the built-in skill, so only the
  // hooks may differ. Delete this check when the plugin replaces the built-in.
  it('ships the same security-review skill files as the built-in skill', () => {
    const pluginSkillDir = join(SKILLS_DIR, 'security-review');
    expect(files(pluginSkillDir)).toEqual(files(BUILTIN_SKILL_DIR));
    for (const file of files(BUILTIN_SKILL_DIR)) {
      expect(readFileSync(join(pluginSkillDir, file), 'utf8'), file).toBe(readFileSync(join(BUILTIN_SKILL_DIR, file), 'utf8'));
    }
  });
});
