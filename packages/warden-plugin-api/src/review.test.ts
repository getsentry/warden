import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const repoRoot = new URL('../../../', import.meta.url);

/** The source of the default `review` function, exactly as it is in review.ts. */
function defaultReviewSource(): string {
  const source = readFileSync(new URL('packages/warden-plugin-api/src/review.ts', repoRoot), 'utf-8');
  const start = source.indexOf('async function review(');
  const end = source.indexOf('\n}\n', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return source.slice(start, end + 2);
}

describe('the default review shown in the docs', () => {
  it('stays short enough to read at a glance', () => {
    expect(defaultReviewSource().split('\n').length).toBeLessThanOrEqual(15);
  });

  it.each(['specs/skill-plugins.md', 'packages/docs/src/content/docs/plugins.mdx'])('matches the code in %s', (path) => {
    const doc = readFileSync(new URL(path, repoRoot), 'utf-8');
    expect(doc).toContain(defaultReviewSource());
  });
});

describe('the plugin examples in the docs', () => {
  it('match the examples in the spec', () => {
    const docs = readFileSync(new URL('packages/docs/src/content/docs/plugins.mdx', repoRoot), 'utf-8');
    const spec = readFileSync(new URL('specs/skill-plugins.md', repoRoot), 'utf-8');
    const examples = [...docs.matchAll(/```ts\n(import [\s\S]*?)```/g)].map((match) => match[1]!);
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect(spec).toContain(example);
  });
});
