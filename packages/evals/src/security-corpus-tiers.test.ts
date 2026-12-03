import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Every security-corpus bug carries `metadata.tier`, so reports can slice the
// catch rate by severity. See "Security corpus" in the evals README.

const EVALS_DIR = join(import.meta.dirname, '..');
const CORPUS_PATH = join(EVALS_DIR, '..', 'docs', 'src', 'data', 'benchmarking', 'sentry-vulnerability-corpus.json');
const CASES_DIR = join(EVALS_DIR, 'security-corpus');

const TieredSchema = z.object({ metadata: z.object({ tier: z.enum(['must_have', 'nice_to_have']) }) });

describe('security corpus tiers', () => {
  it('tiers every benchmark finding', () => {
    const corpus = z.object({ findings: z.array(z.unknown()) }).parse(JSON.parse(readFileSync(CORPUS_PATH, 'utf8')));
    for (const finding of corpus.findings) TieredSchema.parse(finding);
    expect(corpus.findings.length).toBeGreaterThan(0);
  });

  it('tiers every case file', () => {
    const files = readdirSync(CASES_DIR).filter((entry) => entry.endsWith('.json'));
    for (const file of files) {
      expect(TieredSchema.safeParse(JSON.parse(readFileSync(join(CASES_DIR, file), 'utf8'))).success, file).toBe(true);
    }
    expect(files.length).toBeGreaterThan(0);
  });
});
