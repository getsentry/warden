import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Every security-corpus bug is tiered: must_have for higher-severity concerns,
// nice_to_have for hardening, defense in depth, or privileged-only reach.

const EVALS_DIR = join(import.meta.dirname, '..');
const CORPUS_PATH = join(EVALS_DIR, '..', 'docs', 'src', 'data', 'benchmarking', 'sentry-vulnerability-corpus.json');

const TiersSchema = z.record(z.string(), z.object({
  tier: z.enum(['must_have', 'nice_to_have']),
  reason: z.string().min(1),
}).strict());

function corpusIds(): string[] {
  const corpus = z.object({ findings: z.array(z.object({ id: z.string() })) })
    .parse(JSON.parse(readFileSync(CORPUS_PATH, 'utf8')));
  const caseFiles = readdirSync(join(EVALS_DIR, 'security-corpus'))
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => entry.slice(0, -'.json'.length));
  return [...corpus.findings.map((finding) => finding.id), ...caseFiles];
}

describe('security corpus tiers', () => {
  it('tiers exactly the bugs in the corpus', () => {
    const tiers = TiersSchema.parse(JSON.parse(readFileSync(join(EVALS_DIR, 'security-corpus-tiers.json'), 'utf8')));
    expect(Object.keys(tiers).sort()).toEqual(corpusIds().sort());
  });
});
