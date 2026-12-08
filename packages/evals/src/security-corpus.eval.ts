import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { describeCorpusEval, shardScenarios } from './corpus.js';
import { discoverEvalScenarios, resolveEvalScenarioMeta, type EvalScenarioSetOptions } from './index.js';
import { skillArm } from './plugins.js';
import { resolveEvalProvider } from './provider.js';
import { EvalScenarioMetadataSchema } from './types.js';

// security-review over every known security bug: the benchmark corpus plus
// `security-corpus/*.json`. A `patched` control at the fix commit passes with
// a clean report. Runs from `pnpm evals:security` and the Security Review
// Evals workflow.

const ARM = skillArm('security-review', resolveEvalProvider().plugins);

const CORPUS_PATH = join(import.meta.dirname, '..', '..', 'docs', 'src', 'data', 'benchmarking', 'sentry-vulnerability-corpus.json');

const CorpusSchema = z.object({
  findings: z.array(z.object({
    id: z.string(),
    repository: z.string(),
    sha: z.string(),
    summary: z.string(),
    code: z.object({ path: z.string() }),
    metadata: EvalScenarioMetadataSchema.default({}),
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
    should_skip: [],
    metadata: finding.metadata,
  }, CORPUS_PATH, options));
  return [...fromCorpus, ...discoverEvalScenarios(options)];
}

describeCorpusEval(
  'security-corpus',
  shardScenarios(loadScenarios({ category: 'security-corpus', skill: ARM.skill, runtime: 'pi', model: 'anthropic/claude-sonnet-4-6' })),
  ARM.plugin,
);
