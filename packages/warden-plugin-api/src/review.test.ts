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

  it.each(['specs/skill-plugins.md'])('matches the code in %s', (path) => {
    const doc = readFileSync(new URL(path, repoRoot), 'utf-8');
    expect(doc).toContain(defaultReviewSource());
  });
});

