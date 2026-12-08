import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Every security-corpus bug carries `metadata.tier` and `metadata.variant`, so
// reports can slice results by severity and by buggy vs fixed code. See
// "Security corpus" in the evals README.

const EVALS_DIR = join(import.meta.dirname, '..');
const CORPUS_PATH = join(EVALS_DIR, '..', 'docs', 'src', 'data', 'benchmarking', 'sentry-vulnerability-corpus.json');
const CASES_DIR = join(EVALS_DIR, 'security-corpus');

const LabeledSchema = z.object({
  metadata: z.object({
    tier: z.enum(['must_have', 'nice_to_have']),
    variant: z.enum(['vulnerable', 'patched']),
    origin: z.literal('synthetic').optional(),
  }),
});
const CaseSchema = LabeledSchema.extend({
  checkout: z.object({ repository: z.string(), ref: z.string() }).optional(),
  should_find: z.array(z.unknown()).default([]),
  should_not_find: z.array(z.string()).default([]),
  notes: z.object({ pair: z.string().optional() }).passthrough().optional(),
});

function readCases(): Map<string, z.infer<typeof CaseSchema>> {
  const cases = new Map<string, z.infer<typeof CaseSchema>>();
  for (const file of readdirSync(CASES_DIR).filter((entry) => entry.endsWith('.json'))) {
    const parsed = CaseSchema.safeParse(JSON.parse(readFileSync(join(CASES_DIR, file), 'utf8')));
    expect(parsed.success, file).toBe(true);
    if (parsed.success) cases.set(file.replace(/\.json$/, ''), parsed.data);
  }
  return cases;
}

describe('security corpus labels', () => {
  it('labels every benchmark finding', () => {
    const corpus = z.object({ findings: z.array(z.unknown()) }).parse(JSON.parse(readFileSync(CORPUS_PATH, 'utf8')));
    for (const finding of corpus.findings) {
      expect(LabeledSchema.parse(finding).metadata.variant).toBe('vulnerable');
    }
    expect(corpus.findings.length).toBeGreaterThan(0);
  });

  it('labels every case file', () => {
    expect(readCases().size).toBeGreaterThan(0);
  });

  it('scans a checkout of a real commit, unless the case is synthetic', () => {
    for (const [name, scenario] of readCases()) {
      expect(scenario.checkout === undefined, name).toBe(scenario.metadata.origin === 'synthetic');
    }
  });

  it('pairs every patched case with the vulnerable case it fixes', () => {
    const cases = readCases();
    const patched = [...cases].filter(([, scenario]) => scenario.metadata.variant === 'patched');
    expect(patched.length).toBeGreaterThan(0);

    for (const [name, scenario] of patched) {
      const pairName = scenario.notes?.pair;
      const pair = pairName ? cases.get(pairName) : undefined;
      expect(name, `${name} pairs with ${pairName}`).toBe(`${pairName}-patched`);
      expect(pair?.metadata, name).toEqual({ tier: scenario.metadata.tier, variant: 'vulnerable' });
      expect(scenario.checkout?.repository, name).toBe(pair?.checkout?.repository);
      expect(scenario.checkout?.ref, name).not.toBe(pair?.checkout?.ref);
      expect(scenario.should_find, name).toEqual([]);
      expect(scenario.should_not_find.length, name).toBeGreaterThan(0);
    }
  });
});
