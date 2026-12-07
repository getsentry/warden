import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { parsePatch } from '../diff/index.js';
import { findInertHunks } from './inert-hunks.js';

const dir = mkdtempSync(join(tmpdir(), 'warden-inert-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Diff two versions of a file with git, as GitHub would, and classify its hunks. */
function inertHunks(filename: string, before: string, after: string): { inert: number[]; hunks: number } {
  const oldPath = join(dir, `old-${filename}`);
  const newPath = join(dir, `new-${filename}`);
  writeFileSync(oldPath, before);
  writeFileSync(newPath, after);
  const { stdout } = spawnSync('git', ['diff', '--no-index', '-U3', oldPath, newPath], { encoding: 'utf-8' });
  const hunks = parsePatch(stdout);
  return { inert: [...findInertHunks(filename, after.split('\n'), hunks)], hunks: hunks.length };
}

const filler = (count: number) => Array.from({ length: count }, (_, i) => `const filler${i} = ${i};`).join('\n');

describe('findInertHunks', () => {
  it('skips TypeScript hunks that only change comments and whitespace', () => {
    const before = `${filler(10)}\n// old note\nfunction add(a: number, b: number) {\n  return a + b;\n}\n`;
    const after = `${filler(10)}\n/** New note, longer. */\nfunction add(a: number,   b: number) {\n    return a + b; // sum\n}\n`;
    expect(inertHunks('math.ts', before, after)).toEqual({ inert: [0], hunks: 1 });
  });

  it('keeps hunks that change code next to comment edits', () => {
    const before = `${filler(10)}\n// note\nexport const limit = 10;\n${filler(10)}\n// other\nexport const floor = 1;\n`;
    const after = `${filler(10)}\n// note, reworded\nexport const limit = 10;\n${filler(10)}\n// other\nexport const floor = 0;\n`;
    expect(inertHunks('limits.ts', before, after)).toEqual({ inert: [0], hunks: 2 });
  });

  it('reads a hunk that starts inside a template literal as string content', () => {
    // Without the opening backtick, the URL change reads like a `//` comment edit.
    const body = (host: string) =>
      `const prompt = \`\nIntro\n${filler(8)}\nhttps://${host}/docs\n\`;\nexport { prompt };\n`;
    expect(inertHunks('prompt.ts', body('sentry.io'), body('example.com')).inert).toEqual([]);
  });

  it('keeps hunks that change tool directives in comments', () => {
    const before = `${filler(5)}\n// @ts-expect-error legacy\nlegacyCall();\n`;
    const after = `${filler(5)}\nlegacyCall();\n`;
    expect(inertHunks('legacy.ts', before, after).inert).toEqual([]);
  });

  it('keeps code after a regex that holds a comment opener', () => {
    // Read as a comment, the regex's `/*` would hide the edit up to the later `*/`.
    const body = (limit: number) =>
      `const parts = (p: string) => p.split(/[/*]/);\nconst limit = ${limit};\n/* end */\n`;
    const before = body(1);
    const after = body(2);
    expect(inertHunks('paths.ts', before, after).inert).toEqual([]);
  });

  it('keeps code after a statement regex that follows `)` or `}`', () => {
    // Read as division, the regex's `/*` would hide the edit up to the later `*/`.
    const body = (limit: number) =>
      `${filler(5)}\nif (url)\n  /^[/*]/.test(url);\nconst limit = ${limit};\n/** Docs. */\nexport { limit };\n`;
    expect(inertHunks('statement-regex.ts', body(1), body(2)).inert).toEqual([]);
  });

  it('keeps code after a statement regex that follows a line break', () => {
    // `break outer` ends at the line break, so `/` starts a regex, not a division.
    const body = (limit: number) =>
      `${filler(5)}\nouter: for (;;) {\n  if (stop) break outer\n  /[/*]/.test(source);\n}\nconst limit = ${limit};\n/** Docs. */\nexport { limit };\n`;
    expect(inertHunks('asi-regex.ts', body(1), body(2)).inert).toEqual([]);
  });

  it('still skips comment edits after a division on the next line', () => {
    const body = (note: string) => `${filler(5)}\nconst half = total\n  / 2;\n// ${note}\n`;
    expect(inertHunks('half-next-line.ts', body('old'), body('new')).inert).toEqual([0]);
  });

  it('still skips comment edits after a plain division following `)`', () => {
    const body = (note: string) => `${filler(5)}\nconst half = (a + b) / 2;\n// ${note}\n`;
    expect(inertHunks('half.ts', body('old'), body('new')).inert).toEqual([0]);
  });

  it('keeps lines added between a next-line directive and its target', () => {
    const before = `${filler(5)}\n// @ts-expect-error legacy\nlegacyCall();\n${filler(5)}\n`;
    expect(inertHunks('gap.ts', before, before.replace('legacy\n', 'legacy\n\n')).inert).toEqual([]);
    expect(inertHunks('gap.ts', before, before.replace('legacy\n', 'legacy\n// why\n')).inert).toEqual([]);
    expect(inertHunks('gap.py', `${filler(5)}\n# pyright: ignore\nx = 1\n`, `${filler(5)}\n# pyright: ignore\n\nx = 1\n`).inert).toEqual([]);
  });

  it('keeps lines added after an inline next-line directive followed by code', () => {
    const before = `${filler(5)}\n/* eslint-disable-next-line no-eval */ setup();\neval(source);\n${filler(5)}\n`;
    expect(inertHunks('inline.ts', before, before.replace('setup();\n', 'setup();\n\n')).inert).toEqual([]);
  });

  it('keeps nothing when edits on both ends turn the code between them into a comment', () => {
    const before = `start(); // open\n\n\n\n${filler(10)}\n\n\n\nfinish(); // close\n`;
    const after = `start(); /* open\n\n\n\n${filler(10)}\n\n\n\n*/ finish();\n`;
    expect(inertHunks('swap.ts', before, after)).toEqual({ inert: [], hunks: 2 });
  });

  it('treats Python indentation and docstrings as code, and comments as inert', () => {
    const base = (comment: string, docstring: string, indent: string) =>
      `def run(items):\n    """${docstring}"""\n    for item in items:\n        handle(item)\n${indent}log(items)  # ${comment}\n`;
    expect(inertHunks('run.py', base('done', 'Run.', '    '), base('finished', 'Run.', '    ')).inert).toEqual([0]);
    expect(inertHunks('run.py', base('done', 'Run.', '    '), base('done', 'Run all.', '    ')).inert).toEqual([]);
    expect(inertHunks('run.py', base('done', 'Run.', '    '), base('done', 'Run.', '        ')).inert).toEqual([]);
  });

  it('keeps Python floor division split into two slashes', () => {
    const body = (op: string) => `${filler(5)}\nhalf = total ${op} 2\n`;
    expect(inertHunks('half.py', body('//'), body('/ /')).inert).toEqual([]);
    expect(inertHunks('half.py', body('//='), body('/ /=')).inert).toEqual([]);
  });

  it('keeps lines added after a Python backslash continuation', () => {
    const before = `${filler(5)}\ntotal = first + \\\n    second\n${filler(5)}\n`;
    expect(inertHunks('join.py', before, before.replace('\\\n', '\\\n\n')).inert).toEqual([]);
    expect(inertHunks('join.py', before, before.replace('\\\n', '\\\n# why\n')).inert).toEqual([]);
  });

  it('leaves unsupported languages alone', () => {
    const before = `${filler(5)}\n// old\nexport const A = <div />;\n`;
    const after = `${filler(5)}\n// new\nexport const A = <div />;\n`;
    expect(inertHunks('view.tsx', before, after).inert).toEqual([]);
  });
});
