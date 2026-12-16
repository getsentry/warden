import { z } from 'zod';
import type {
  ChoiceAnswer,
  DecisionAnswers,
  DecisionFallback,
  DecisionQuestion,
  DecisionQuestions,
  DecisionState,
  NoulAnswer,
  ScoreAnswer,
} from '@sentry/warden-plugin-api';

type Answer = ChoiceAnswer | ScoreAnswer | NoulAnswer;

/** What the model returns for one question, before Warden turns it into an answer. */
interface RawAnswer {
  probabilities?: Record<string, number>;
  probability?: number;
}

/** The options a question gives probabilities for: labels for a choice, level numbers for a score. */
function optionKeys(question: DecisionQuestion): string[] {
  if (question.type === 'choice') return Object.keys(question.criteria);
  if (question.type === 'score') return question.criteria.map((_, level) => String(level));
  return [];
}

/**
 * Check a `warden.decide` request before any model call. A bad request is a
 * bug in the plugin, so it throws instead of turning into the fallback.
 */
export function validateDecision<Questions extends DecisionQuestions>(questions: Questions, fallback: DecisionFallback<Questions> | undefined): void {
  const entries = Object.entries(questions);
  if (entries.length === 0) throw new Error('warden.decide needs at least one question');
  for (const [name, question] of entries) {
    if (!question.instructions.trim()) throw new Error(`warden.decide question "${name}" has no instructions`);
    if (question.type !== 'noul' && optionKeys(question).length < 2) {
      throw new Error(`warden.decide question "${name}" needs at least two ${question.type === 'choice' ? 'labels' : 'levels'}`);
    }
    if (fallback === undefined) continue;
    const value: unknown = fallback[name];
    const valid =
      question.type === 'choice'
        ? typeof value === 'string' && Object.hasOwn(question.criteria, value)
        : question.type === 'score'
          ? Number.isInteger(value) && (value as number) >= 0 && (value as number) < question.criteria.length
          : typeof value === 'number' && value >= 0 && value <= 1;
    if (!valid) throw new Error(`warden.decide fallback for "${name}" is not a valid ${question.type} answer`);
  }
}

/** The prompt for one decision: the state once, then every question. */
export function decisionPrompt(state: DecisionState, questions: DecisionQuestions): string {
  const body = typeof state === 'string' ? state : JSON.stringify(state, null, 2);
  const lines = [
    'Answer each question below about the state. Judge each question on its own.',
    'For each option, give the probability that it is the right answer. The probabilities for one question add up to 1.',
    'For a true-or-false statement, give the probability that it is true.',
    '',
    '<state>',
    body,
    '</state>',
    '',
    'Questions:',
  ];
  for (const [name, question] of Object.entries(questions)) {
    if (question.type === 'noul') {
      lines.push(`- ${name}: How likely is this to be true? ${question.instructions}`);
      continue;
    }
    lines.push(`- ${name}: ${question.instructions}`);
    if (question.type === 'choice') {
      for (const [label, meaning] of Object.entries<string>(question.criteria)) lines.push(`  - ${label}: ${meaning}`);
    } else {
      question.criteria.forEach((meaning, level) => lines.push(`  - ${level}: ${meaning}`));
    }
  }
  // Not every runtime shows the model the schema, so spell out the JSON here.
  const shape = Object.fromEntries(
    Object.entries(questions).map(([name, question]) => [
      name,
      question.type === 'noul' ? { probability: 0 } : { probabilities: Object.fromEntries(optionKeys(question).map((key) => [key, 0])) },
    ])
  );
  lines.push('', 'Return only JSON in this shape, with your probabilities in place of the zeros:', JSON.stringify(shape, null, 2));
  return lines.join('\n');
}

/** The JSON the model fills in: probabilities per option, or one probability per statement. */
export function decisionSchema(questions: DecisionQuestions): z.ZodType<Record<string, RawAnswer>> {
  const shape: Record<string, z.ZodType<RawAnswer>> = {};
  for (const [name, question] of Object.entries(questions)) {
    shape[name] =
      question.type === 'noul'
        ? z.object({ probability: z.number() })
        : z.object({ probabilities: z.object(Object.fromEntries(optionKeys(question).map((key) => [key, z.number()]))) });
  }
  return z.object(shape);
}

/** Scale probabilities to add up to 1. Negative or missing values count as 0; all zeros become even odds. */
function normalize(keys: readonly string[], raw: Readonly<Record<string, number>>): Record<string, number> {
  const weights = keys.map((key): [string, number] => {
    const value = raw[key];
    return [key, typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0];
  });
  const total = weights.reduce((sum, [, weight]) => sum + weight, 0);
  return Object.fromEntries(weights.map(([key, weight]) => [key, total > 0 ? weight / total : 1 / keys.length]));
}

/** The most likely option. Ties go to the first one listed. */
function mostLikely(probabilities: Readonly<Record<string, number>>): [string, number] {
  return Object.entries(probabilities).reduce((best, entry) => (entry[1] > best[1] ? entry : best));
}

function answerFromProbabilities(question: DecisionQuestion, probabilities: Record<string, number>, confidence?: number): Answer {
  const [top, topProbability] = mostLikely(probabilities);
  if (question.type === 'choice') {
    return { type: 'choice', choice: top, probabilities, confidence: confidence ?? topProbability };
  }
  const expected = Object.entries(probabilities).reduce((sum, [level, probability]) => sum + Number(level) * probability, 0);
  return { type: 'score', score: expected, probabilities, confidence: confidence ?? topProbability };
}

/** Turn the model's raw probabilities into answers. */
export function decisionAnswers<Questions extends DecisionQuestions>(
  questions: Questions,
  data: Readonly<Record<string, RawAnswer>>
): DecisionAnswers<Questions> {
  const answers: Record<string, Answer> = {};
  for (const [name, question] of Object.entries(questions)) {
    const raw = data[name] ?? {};
    if (question.type === 'noul') {
      const probability = raw.probability ?? 0;
      answers[name] = { type: 'noul', noul: Number.isFinite(probability) ? Math.min(1, Math.max(0, probability)) : 0 };
    } else {
      answers[name] = answerFromProbabilities(question, normalize(optionKeys(question), raw.probabilities ?? {}));
    }
  }
  return answers as DecisionAnswers<Questions>;
}

/** Answers that put all the weight on the fallback, with confidence 0 since no model judged them. */
export function fallbackAnswers<Questions extends DecisionQuestions>(
  questions: Questions,
  fallback: DecisionFallback<Questions>
): DecisionAnswers<Questions> {
  const answers: Record<string, Answer> = {};
  for (const [name, question] of Object.entries(questions)) {
    // `validateDecision` already checked that every question has a fitting fallback.
    const value = fallback[name] as string | number;
    if (question.type === 'noul') {
      answers[name] = { type: 'noul', noul: value as number };
    } else {
      const chosen = String(value);
      const probabilities = Object.fromEntries(optionKeys(question).map((key) => [key, key === chosen ? 1 : 0]));
      answers[name] = answerFromProbabilities(question, probabilities, 0);
    }
  }
  return answers as DecisionAnswers<Questions>;
}
