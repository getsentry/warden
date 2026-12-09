import { afterEach, describe, expect, it, vi } from 'vitest';
import { finishedEveryHunk, shardScenarios } from './corpus.js';
import type { WardenEvalOutput } from './harness.js';

const output = (counts: Pick<WardenEvalOutput, 'failedHunks' | 'failedExtractions' | 'uncoveredHunks'> = {}): WardenEvalOutput => ({
  name: 'code-review/case',
  summary: '',
  skill: 'code-review',
  findings: [],
  ...counts,
});

describe('finishedEveryHunk', () => {
  it('accepts a run where every hunk ran and extracted', () => {
    expect(finishedEveryHunk([], output())).toBe(true);
  });

  it('rejects a run with harness errors or failed hunks', () => {
    expect(finishedEveryHunk([new Error('timeout')], output())).toBe(false);
    expect(finishedEveryHunk([], output({ failedHunks: 1 }))).toBe(false);
  });

  // Regression: a failed extraction drops that hunk's findings, so a negative
  // control could read as a clean report without this check.
  it('rejects a run with failed extractions', () => {
    expect(finishedEveryHunk([], output({ failedExtractions: 1 }))).toBe(false);
  });

  // A plugin that skips hunks past its budget reports nothing for them, so a
  // negative control is not clean either.
  it('rejects a run with hunks a plugin left uncovered', () => {
    expect(finishedEveryHunk([], output({ uncoveredHunks: 2 }))).toBe(false);
  });
});

describe('shardScenarios', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const cases = ['a', 'b', 'c', 'd', 'e', 'f'];

  it('keeps an evenly spaced sample with WARDEN_EVAL_SAMPLE, then shards it', () => {
    vi.stubEnv('WARDEN_EVAL_SAMPLE', '3');
    expect(shardScenarios(cases)).toEqual(['a', 'c', 'e']);
    vi.stubEnv('WARDEN_EVAL_SHARD', '2/2');
    expect(shardScenarios(cases)).toEqual(['c']);
  });

  it('rejects a sample size that is not a positive integer', () => {
    vi.stubEnv('WARDEN_EVAL_SAMPLE', 'ten');
    expect(() => shardScenarios(cases)).toThrow('WARDEN_EVAL_SAMPLE must be a positive integer');
  });
});
