import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildHunkSystemPrompt } from '../sdk/prompt.js';
import { loadSkillFromMarkdown, resolveSkillAsync, SkillLoaderError } from './loader.js';

describe('inline references', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'warden-inline-references-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  function writeSkill(frontmatter: string): string {
    const skillPath = join(tempDir, 'SKILL.md');
    writeFileSync(skillPath, `---\nname: test-skill\ndescription: Test skill\n${frontmatter}---\n\nFind bugs.\n`);
    return skillPath;
  }

  it('puts the built-in reference that matches the file in the system prompt', async () => {
    const skill = await resolveSkillAsync('code-review');
    const jsReference = readFileSync(join(skill.rootDir!, 'references/javascript-typescript.md'), 'utf-8').trim();
    const pyReference = readFileSync(join(skill.rootDir!, 'references/python.md'), 'utf-8').trim();

    const tsPrompt = buildHunkSystemPrompt(skill, 'src/app.ts');
    expect(tsPrompt).toContain('<loaded_references>');
    expect(tsPrompt).toContain(jsReference);
    expect(tsPrompt).not.toContain(pyReference);

    expect(buildHunkSystemPrompt(skill, 'src/app.py')).toContain(pyReference);
    expect(buildHunkSystemPrompt(skill, 'src/main.go')).not.toContain('<loaded_references>');
  });

  it('keeps one cacheable system prompt per kind of file', async () => {
    const skill = await resolveSkillAsync('security-review');
    const tsPrompt = buildHunkSystemPrompt(skill, 'src/a.ts');
    const goPrompt = buildHunkSystemPrompt(skill, 'src/main.go');

    expect(buildHunkSystemPrompt(skill, 'lib/b.tsx')).toBe(tsPrompt);
    expect(tsPrompt.startsWith(goPrompt)).toBe(true);
  });

  it('rejects a reference outside references/', async () => {
    mkdirSync(join(tempDir, 'references'));
    const skillPath = writeSkill('inline-references:\n  - path: SKILL.md\n    files: ["**"]\n');

    await expect(loadSkillFromMarkdown(skillPath)).rejects.toThrow(SkillLoaderError);
    await expect(loadSkillFromMarkdown(skillPath)).rejects.toThrow('is not a file under references/');
  });

  it('rejects a references/ symlink that leaves the skill directory', async () => {
    const outside = join(tempDir, 'outside');
    const skillDir = join(tempDir, 'skill');
    mkdirSync(outside);
    mkdirSync(skillDir);
    writeFileSync(join(outside, 'secret'), 'TOKEN=abc');
    symlinkSync(outside, join(skillDir, 'references'));
    const skillPath = join(skillDir, 'SKILL.md');
    writeFileSync(
      skillPath,
      '---\nname: test-skill\ndescription: Test skill\ninline-references:\n  - path: references/secret\n    files: ["**"]\n---\n\nFind bugs.\n'
    );

    await expect(loadSkillFromMarkdown(skillPath)).rejects.toThrow('is not a file under references/');
  });

  it('rejects a malformed field', async () => {
    const skillPath = writeSkill('inline-references: references/notes.md\n');

    await expect(loadSkillFromMarkdown(skillPath)).rejects.toThrow("Invalid 'inline-references'");
  });
});
