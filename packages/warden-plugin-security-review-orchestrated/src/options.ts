import type { OptionsSchema } from '@sentry/warden-plugin-api';

/** Settings from `[plugins.security-review-orchestrated.options]`. */
export interface OrchestratedOptions {
  /** Turns for each lead reviewer. Warden's configured `maxTurns` still caps it. */
  leadMaxTurns: number;
  /** Turns for each specialist that answers one question. */
  specialistMaxTurns: number;
  /** Turns for each short sweep over a part no lead reviewed. */
  sweepMaxTurns: number;
  /** Most questions the lead reviewers can hand to specialists, across the whole run. */
  maxQuestions: number;
  /** No new pass starts once the run has spent this much, in US dollars. Passes left out are not covered. */
  maxCostUSD: number;
  /** Most diff characters one lead pass reads. A bigger change is split into parts. */
  maxDiffChars: number;
}

export const DEFAULT_OPTIONS: OrchestratedOptions = {
  leadMaxTurns: 40,
  specialistMaxTurns: 20,
  sweepMaxTurns: 12,
  maxQuestions: 3,
  maxCostUSD: 3,
  maxDiffChars: 120_000,
};

const INTEGER_KEYS = ['leadMaxTurns', 'specialistMaxTurns', 'sweepMaxTurns', 'maxQuestions', 'maxDiffChars'] as const;

/** Checks plugin options. Unset keys take their defaults; unknown keys are an error. */
export const optionsSchema: OptionsSchema<OrchestratedOptions> = {
  parse(input) {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new Error('options must be a table');
    }
    const raw = input as Record<string, unknown>;
    const known = new Set<string>(Object.keys(DEFAULT_OPTIONS));
    const unknown = Object.keys(raw).filter((key) => !known.has(key));
    if (unknown.length > 0) throw new Error(`unknown options: ${unknown.join(', ')}`);
    const options = { ...DEFAULT_OPTIONS };
    for (const key of INTEGER_KEYS) {
      const value = raw[key];
      if (value === undefined) continue;
      if (typeof value !== 'number' || !Number.isInteger(value) || value < (key === 'maxQuestions' ? 0 : 1)) {
        throw new Error(`${key} must be a ${key === 'maxQuestions' ? 'non-negative' : 'positive'} integer`);
      }
      options[key] = value;
    }
    const cost = raw['maxCostUSD'];
    if (cost !== undefined) {
      if (typeof cost !== 'number' || !Number.isFinite(cost) || cost <= 0) throw new Error('maxCostUSD must be a positive number');
      options.maxCostUSD = cost;
    }
    return options;
  },
};
