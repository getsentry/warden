import { describeCorpusEval, shardScenarios } from './corpus.js';
import { discoverEvalScenarios } from './index.js';
import { skillArm } from './plugins.js';
import { resolveEvalProvider } from './provider.js';

// code-review over `code-review-corpus/*.json`: real bugs at the commit that
// had them, their fixed-code controls, and false positives Warden reported on
// real PRs. Runs from `pnpm evals:code-review` and the Code Review Corpus
// Evals workflow.

const ARM = skillArm('code-review', resolveEvalProvider().plugins);

describeCorpusEval(
  'code-review-corpus',
  shardScenarios(discoverEvalScenarios({
    category: 'code-review-corpus',
    skill: ARM.skill,
    runtime: 'pi',
    model: 'anthropic/claude-sonnet-4-6',
  })),
  ARM.plugins,
);
