import { describe, expect, it } from 'vitest';
import { finishedEveryHunk } from './corpus.js';
import type { WardenEvalOutput } from './harness.js';

const output = (counts: Pick<WardenEvalOutput, 'failedHunks' | 'failedExtractions'> = {}): WardenEvalOutput => ({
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
});
