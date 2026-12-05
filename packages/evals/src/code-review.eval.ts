import { expect } from 'vitest';
import { describeEval } from 'vitest-evals';
import {
  createWardenEvalHarness,
  createWardenEvalJudge,
  WardenEvalOutputSchema,
} from './harness.js';
import { discoverEvalScenarios } from './index.js';
import { formatEvalId, formatEvalTestName } from './names.js';
import { skillArm } from './plugins.js';
import { resolveEvalProvider } from './provider.js';

const provider = resolveEvalProvider();
const arm = skillArm('code-review', provider.plugins);
const evals = discoverEvalScenarios({
  category: 'code-review',
  skill: arm.skill,
  runtime: 'pi',
  model: 'anthropic/claude-sonnet-4-6',
});
const CODE_REVIEW_RUN_TIMEOUT_MS = 120_000;
const CODE_REVIEW_EVAL_TIMEOUT_MS = CODE_REVIEW_RUN_TIMEOUT_MS + 60_000;

describeEval(
  'code-review',
  {
    harness: createWardenEvalHarness({
      apiKey: provider.apiKey,
      model: provider.model,
      runtime: provider.runtime,
      auxiliaryModel: provider.auxiliaryModel,
      effort: provider.effort,
      auxiliaryEffort: provider.auxiliaryEffort,
      maxTurns: 8,
      timeoutMs: CODE_REVIEW_RUN_TIMEOUT_MS,
      postProcessFindings: false,
      plugins: arm.plugins,
      verbose: true,
    }),
    judges: [createWardenEvalJudge({ apiKey: provider.apiKey, model: provider.judgeModel })],
    judgeThreshold: 1,
    skipIf: () => !provider.enabled,
  },
  (it) => {
    for (const meta of evals) {
      it(
        formatEvalTestName(meta),
        { timeout: CODE_REVIEW_EVAL_TIMEOUT_MS },
        async ({ run }) => {
          const result = await run(meta);
          const output = WardenEvalOutputSchema.parse(result.output);

          expect(output.name).toBe(formatEvalId(meta));
          console.log(`\n${output.summary}`);
          console.log(`  Findings: ${output.findings.length}`);
        },
      );
    }
  },
);
