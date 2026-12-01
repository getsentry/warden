import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeEval } from 'vitest-evals';
import { z } from 'zod';
import { createWardenEvalHarness, createWardenEvalJudge, WardenEvalOutputSchema } from './harness.js';
import { discoverEvalScenarios, resolveEvalScenarioMeta, type EvalScenarioSetOptions } from './index.js';
import { formatEvalTestName } from './names.js';
import { resolveEvalProvider } from './provider.js';

// security-review over every known security bug: the benchmark corpus plus
// `security-corpus/*.json`, each scanned inside a checkout of the commit that
// had it. A score of 1 is a caught bug. Runs from `pnpm evals:security` and
// the Security Review Evals workflow, never from `pnpm evals` or PR CI.

const SKILL = '../warden/src/builtin-skills/security-review/SKILL.md';

const CORPUS_PATH = join(import.meta.dirname, '..', '..', 'docs', 'src', 'data', 'benchmarking', 'sentry-vulnerability-corpus.json');

const CorpusSchema = z.object({
  findings: z.array(z.object({
    id: z.string(),
    repository: z.string(),
    sha: z.string(),
    summary: z.string(),
    code: z.object({ path: z.string() }),
  })),
});

function loadScenarios(options: EvalScenarioSetOptions) {
  const corpus = CorpusSchema.parse(JSON.parse(readFileSync(CORPUS_PATH, 'utf8')));
  const fromCorpus = corpus.findings.map((finding) => resolveEvalScenarioMeta({
    name: finding.id,
    given: finding.summary,
    files: [finding.code.path],
    supporting_files: [],
    checkout: { repository: finding.repository, ref: finding.sha },
    should_find: [{ finding: finding.summary, required: true }],
    should_not_find: [],
  }, CORPUS_PATH, options));
  return [...fromCorpus, ...discoverEvalScenarios(options)];
}

const provider = resolveEvalProvider();

const scenarios = loadScenarios({ category: 'security-corpus', skill: SKILL, runtime: 'pi', model: 'anthropic/claude-sonnet-4-6' });

describeEval(
  'security-corpus',
  {
    harness: createWardenEvalHarness({
      apiKey: provider.apiKey,
      model: provider.model,
      runtime: provider.runtime,
      auxiliaryModel: provider.auxiliaryModel,
      effort: provider.effort,
      auxiliaryEffort: provider.auxiliaryEffort,
      // Corpus runbook cap, so a turn limit does not read as a miss.
      maxTurns: 100,
    }),
    judges: [createWardenEvalJudge({ apiKey: provider.apiKey, model: provider.judgeModel })],
    // Report misses as scores instead of failures, so Roach keeps their recordings.
    judgeThreshold: null,
    skipIf: () => !provider.enabled,
  },
  (it) => {
    for (const meta of scenarios) {
      // A pass reads a real repository for minutes; the cap only stops a hang.
      it(formatEvalTestName(meta), { timeout: 30 * 60 * 1000 }, async ({ run }) => {
        const result = await run(meta);
        // A failed run is an error, never a miss.
        const output = WardenEvalOutputSchema.parse(result.output);
        if (result.errors.length > 0 || output.failedHunks) {
          throw new Error(`Warden did not finish: ${JSON.stringify(result.errors)} (${output.failedHunks ?? 0} failed hunks)`);
        }
      });
    }
  },
);
