import { describeCorpusEval, shardScenarios } from './corpus.js';
import { discoverEvalScenarios } from './index.js';

// code-review over `code-review-corpus/*.json`: real bugs at the commit that
// had them, their fixed-code controls, and false positives Warden reported on
// real PRs. Runs from `pnpm evals:code-review` and the Code Review Corpus
// Evals workflow.

describeCorpusEval(
  'code-review-corpus',
  shardScenarios(discoverEvalScenarios({
    category: 'code-review-corpus',
    skill: '../warden/src/builtin-skills/code-review/SKILL.md',
    runtime: 'pi',
    model: 'anthropic/claude-sonnet-4-6',
  })),
);
