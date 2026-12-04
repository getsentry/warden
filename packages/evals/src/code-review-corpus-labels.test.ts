import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Every code-review-corpus case carries `metadata.variant`, so reports can
// slice the catch rate on bugs from the false-alarm rate on clean code. See
// "Code Review Corpus" in the evals README.

const CASES_DIR = join(import.meta.dirname, '..', 'code-review-corpus');

const CaseSchema = z.object({
  checkout: z.object({ repository: z.string(), ref: z.string() }),
  should_find: z.array(z.unknown()).default([]),
  should_not_find: z.array(z.string()).default([]),
  metadata: z.object({ variant: z.enum(['buggy', 'fixed', 'false_positive']) }),
  notes: z.object({ source: z.string(), pair: z.string().optional() }).passthrough(),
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

describe('code review corpus labels', () => {
  it('labels every case file', () => {
    expect(readCases().size).toBeGreaterThan(0);
  });

  it('expects a finding only on buggy code', () => {
    for (const [name, scenario] of readCases()) {
      if (scenario.metadata.variant === 'buggy') {
        expect(scenario.should_find.length, name).toBeGreaterThan(0);
      } else {
        expect(scenario.should_find, name).toEqual([]);
        expect(scenario.should_not_find.length, name).toBeGreaterThan(0);
      }
    }
  });

  it('pairs every fixed case with the buggy case it fixes', () => {
    const cases = readCases();
    for (const [name, scenario] of cases) {
      if (scenario.metadata.variant !== 'fixed') continue;
      const pairName = scenario.notes.pair;
      const pair = pairName ? cases.get(pairName) : undefined;
      expect(name, `${name} pairs with ${pairName}`).toBe(`${pairName}-fixed`);
      expect(pair?.metadata.variant, name).toBe('buggy');
      expect(scenario.checkout.repository, name).toBe(pair?.checkout.repository);
      expect(scenario.checkout.ref, name).not.toBe(pair?.checkout.ref);
    }
  });
});
