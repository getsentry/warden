/**
 * Questions and answers for `warden.decide`. A decision is one state, such as
 * a file and its diff, plus named questions of a few fixed types. Every
 * answer comes back with probabilities, so a plugin can act only when the
 * model is sure, for example skip a file only when `p(generated) > 0.95`.
 */

import type { Effort } from './index.js';

/** Pick one label. `criteria` maps each label to what it means. */
export interface ChoiceQuestion<Label extends string = string> {
  type: 'choice';
  instructions: string;
  criteria: Readonly<Record<Label, string>>;
}

/** Place the state on a rubric. `criteria` lists the levels from 0 up. */
export interface ScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: readonly string[];
}

/** How likely a statement about the state is to be true. */
export interface NoulQuestion {
  type: 'noul';
  instructions: string;
}

export type DecisionQuestion = ChoiceQuestion | ScoreQuestion | NoulQuestion;

/** Questions by name. Each answer comes back under the same name. */
export type DecisionQuestions = Readonly<Record<string, DecisionQuestion>>;

/** What the questions are about: text, or an object Warden shows as JSON. */
export type DecisionState = string | Readonly<Record<string, unknown>>;

export interface ChoiceAnswer<Label extends string = string> {
  type: 'choice';
  /** The most likely label. */
  choice: Label;
  /** Each label's probability. They add up to 1. */
  probabilities: Readonly<Record<Label, number>>;
  /** The chosen label's probability. 0 on a fallback. */
  confidence: number;
}

export interface ScoreAnswer {
  type: 'score';
  /** The expected level, from 0 to the top level. It can fall between levels. */
  score: number;
  /** Each level's probability, by level number. They add up to 1. */
  probabilities: Readonly<Record<string, number>>;
  /** The most likely level's probability. 0 on a fallback. */
  confidence: number;
}

export interface NoulAnswer {
  type: 'noul';
  /** The probability that the statement is true, from 0 to 1. */
  noul: number;
}

export type DecisionAnswer<Question extends DecisionQuestion> = Question extends ChoiceQuestion<infer Label>
  ? ChoiceAnswer<Label>
  : Question extends ScoreQuestion
    ? ScoreAnswer
    : NoulAnswer;

export type DecisionAnswers<Questions extends DecisionQuestions> = {
  [Name in keyof Questions]: DecisionAnswer<Questions[Name]>;
};

/**
 * The safe answer to each question: a label for a choice, a level for a
 * score, and a probability for a noul.
 */
export type DecisionFallback<Questions extends DecisionQuestions> = {
  [Name in keyof Questions]: Questions[Name] extends ChoiceQuestion<infer Label> ? Label : number;
};

/** Settings for `warden.decide`. Unset model fields use `warden.models.auxiliary`. */
export interface DecideRequest<Questions extends DecisionQuestions> {
  state: DecisionState;
  questions: Questions;
  /**
   * Returned instead of throwing when the model call fails or its answer does
   * not parse. `decide` still throws when the whole run must stop.
   */
  fallback?: DecisionFallback<Questions>;
  model?: string;
  effort?: Effort;
  /** Short name for the decision in traces, such as `file_kind`. */
  kind?: string;
}

export interface Decision<Questions extends DecisionQuestions> {
  answers: DecisionAnswers<Questions>;
  /** True when the answers are the request's `fallback`, not the model's. */
  fallback: boolean;
}

/** A question that picks one of the labels in `criteria`. */
export function choice<const Label extends string>(
  instructions: string,
  criteria: Readonly<Record<Label, string>>
): ChoiceQuestion<Label> {
  return { type: 'choice', instructions, criteria };
}

/** A question that places the state on the levels in `criteria`, lowest first. */
export function score(instructions: string, criteria: readonly string[]): ScoreQuestion {
  return { type: 'score', instructions, criteria };
}

/** A question that asks how likely `instructions` is to be true. */
export function noul(instructions: string): NoulQuestion {
  return { type: 'noul', instructions };
}
