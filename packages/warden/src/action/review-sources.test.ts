import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REVIEW_SOURCE_PATHS, REVIEW_SOURCES_HASH } from './review-sources.js';

/** Hash tracked files under the review source paths, skipping tests and fixtures. */
function hashReviewSources(): string {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: import.meta.dirname, encoding: 'utf-8' }).trim();
  const files = execFileSync('git', ['ls-files', '-z', '--', ...REVIEW_SOURCE_PATHS], { cwd: root, encoding: 'utf-8' })
    .split('\0')
    .filter((file) => file && !/\.test\.ts$/.test(file) && !file.includes('/__fixtures__/'))
    .sort();
  const hash = createHash('sha256');
  for (const file of files) hash.update(file).update('\0').update(readFileSync(join(root, file))).update('\0');
  return hash.digest('hex').slice(0, 32);
}

describe('REVIEW_SOURCES_HASH', () => {
  it('matches the review source, so a change to it starts new incremental baselines', () => {
    const actual = hashReviewSources();
    expect(
      actual,
      `Review source changed. Set REVIEW_SOURCES_HASH in src/action/review-sources.ts to '${actual}'. `
        + 'Every open PR then gets one full review, since a baseline from the old source may not hold.'
    ).toBe(REVIEW_SOURCES_HASH);
  });
});
