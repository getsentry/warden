import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describeEval } from 'vitest-evals';
import { z } from 'zod';
import { createWardenEvalHarness, createWardenEvalJudge, WardenEvalOutputSchema } from './harness.js';
import { discoverEvalScenarios, resolveEvalScenarioMeta, type EvalScenarioSetOptions } from './index.js';
import { formatEvalTestName } from './names.js';
import { resolveEvalProvider } from './provider.js';

// Known security bugs, each scanned inside a checkout of the commit that had
// it: the benchmark corpus plus `security-corpus/*.json`. Opt-in only
// (`pnpm evals:security`); `pnpm evals` and PR CI never run it.

const BUILTIN_SECURITY_REVIEW = '../warden/src/builtin-skills/security-review/SKILL.md';

/**
 * Skills to score, from WARDEN_EVAL_SKILLS (default `security-review`). Any
 * other name is a skill directory in WARDEN_SKILLS_DIR, such as a
 * getsentry/warden-skills checkout's `skills/`.
 */
function skillPaths(): string[] {
  const names = (process.env['WARDEN_EVAL_SKILLS'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  return (names.length > 0 ? names : ['security-review']).map((name) => {
    if (name === 'security-review') return BUILTIN_SECURITY_REVIEW;
    const skillsDir = process.env['WARDEN_SKILLS_DIR'];
    if (!skillsDir) throw new Error(`${name} needs WARDEN_SKILLS_DIR, the skills/ directory of a warden-skills checkout`);
    return join(skillsDir, name, 'SKILL.md');
  });
}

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

for (const skill of skillPaths()) {
  const scenarios = loadScenarios({ category: 'security-corpus', skill, runtime: 'pi', model: 'anthropic/claude-sonnet-4-6' });
  const skillName = scenarios[0]?.skillName ?? skill;

  describeEval(
    `security-corpus/${skillName}`,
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
}
