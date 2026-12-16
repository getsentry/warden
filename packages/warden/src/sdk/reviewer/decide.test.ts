import { describe, expect, it } from 'vitest';
import { choice, noul, score } from '@sentry/warden-plugin-api';
import { decisionAnswers, fallbackAnswers } from './decide.js';

const questions = {
  kind: choice('What kind of file is this?', { source: 'Hand-written code', generated: 'Tool output' }),
  risk: score('How risky is the change?', ['Harmless', 'Minor', 'Severe']),
  risky: noul('The change could introduce a security bug'),
};

describe('decisionAnswers', () => {
  it('gives even odds when the model puts no weight on any option, and fills in missing options as 0', () => {
    const answers = decisionAnswers(questions, {
      kind: { probabilities: { source: 0, generated: 0 } },
      risk: { probabilities: { 2: 1 } },
      risky: { probability: -0.5 },
    });

    expect(answers).toEqual({
      kind: { type: 'choice', choice: 'source', probabilities: { source: 0.5, generated: 0.5 }, confidence: 0.5 },
      risk: { type: 'score', score: 2, probabilities: { 0: 0, 1: 0, 2: 1 }, confidence: 1 },
      risky: { type: 'noul', noul: 0 },
    });
  });
});

describe('fallbackAnswers', () => {
  it('puts all the weight on the fallback with confidence 0', () => {
    expect(fallbackAnswers(questions, { kind: 'generated', risk: 1, risky: 0.5 })).toEqual({
      kind: { type: 'choice', choice: 'generated', probabilities: { source: 0, generated: 1 }, confidence: 0 },
      risk: { type: 'score', score: 1, probabilities: { 0: 0, 1: 1, 2: 0 }, confidence: 0 },
      risky: { type: 'noul', noul: 0.5 },
    });
  });
});
