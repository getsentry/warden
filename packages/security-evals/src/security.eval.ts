import { join } from 'node:path';
import { afterAll } from 'vitest';
import { createJudge, describeEval, type JudgeContext } from 'vitest-evals';
import { normalizeContent, toJsonValue, type Harness, type JsonValue } from 'vitest-evals/harness';
import { filterEntries, loadCaseEntries, loadCorpusEntries, sliceEntries, type SuiteEntry } from './entries.js';
import { evaluateEntry, loadSkills, type EntryOutcome } from './evaluate.js';
import { resolveSuiteOptions } from './options.js';
import { ensureWorktree, removeWorktree } from './worktrees.js';

// One eval per (entry, skill), scored 1 when the skill got it right: caught a
// bug entry, or stayed quiet on a clean one. Scores never fail an eval, so
// Roach keeps the recordings of misses too; only an error fails one.
// `src/summary.ts` turns the scores into each skill's catch rate and misses.
const options = resolveSuiteOptions();
const checkouts = readCheckouts();
const entries = sliceEntries(
  filterEntries([...loadCorpusEntries(), ...loadCaseEntries()], options.entries),
  options.slice.index,
  options.slice.count,
);
const skills = await loadSkills(options.skills, checkouts.skillsWorktree);
const apiKey = process.env['WARDEN_ANTHROPIC_API_KEY'] || process.env['ANTHROPIC_API_KEY'] || '';
const worktreesDir = join(options.cacheDir, 'security-evals-worktrees');

/** Clone paths that `scripts/run.ts` prepared before starting vitest. */
function readCheckouts(): { clones: Record<string, string>; skillsWorktree?: string } {
  const value = process.env['WARDEN_SECURITY_EVALS_CHECKOUTS'];
  if (!value) {
    throw new Error('Run the suite with `pnpm evals:security`, which prepares the clones first.');
  }
  return JSON.parse(value);
}

function cloneFor(entry: SuiteEntry): string {
  const clone = checkouts.clones[entry.repository];
  if (!clone) throw new Error(`No clone for ${entry.repository}`);
  return clone;
}

const harness: Harness<{ entry: SuiteEntry; skill: string }, JsonValue> = {
  name: 'security-evals',
  run: async ({ entry, skill }) => {
    const definition = skills.get(skill);
    if (!definition) throw new Error(`${skill} was not loaded`);
    const worktree = await ensureWorktree(cloneFor(entry), worktreesDir, entry.ref);
    const outcome = await evaluateEntry({ entry, worktree, skillName: skill, skill: definition, options, apiKey });
    return {
      output: toJsonValue({ entry: entry.id, kind: entry.kind, ...outcome }) as JsonValue,
      session: {
        messages: [
          { role: 'user', content: normalizeContent({ id: entry.id, kind: entry.kind, summary: entry.summary }) },
          { role: 'assistant', content: normalizeContent(outcome.findings) },
        ],
        provider: options.runtime,
        model: options.model,
      },
      usage: {
        provider: options.runtime,
        model: options.model,
        inputTokens: outcome.usage.inputTokens,
        outputTokens: outcome.usage.outputTokens,
        totalTokens: outcome.usage.inputTokens + outcome.usage.outputTokens,
      },
      timings: { totalMs: outcome.durationMs },
      errors: [],
    };
  },
};

const CaughtJudge = createJudge<JudgeContext<{ entry: SuiteEntry; skill: string }, JsonValue>>('Caught', async ({ input, run }) => {
  const outcome = run.output as unknown as EntryOutcome;
  const verb = input.entry.kind === 'bug'
    ? (outcome.caught ? 'caught' : 'missed')
    : (outcome.caught ? 'flagged fixed code' : 'stayed quiet');
  return { score: outcome.passed ? 1 : 0, metadata: { rationale: `${verb}: ${outcome.reasoning}` } };
});

// A pass reads files and calls models for minutes; the 3h cap only stops a hang.
const EVAL_TIMEOUT_MS = 3 * 60 * 60 * 1000;

// Entries come sorted by ref, so a worktree is removed once its last entry is done.
const left = new Map<string, number>();
for (const entry of entries) left.set(entry.ref, (left.get(entry.ref) ?? 0) + 1);

for (const entry of entries) {
  describeEval(entry.id, { harness, judges: [CaughtJudge], judgeThreshold: null }, (it) => {
    for (const skill of options.skills) {
      it(skill, { timeout: EVAL_TIMEOUT_MS }, async ({ run }) => {
        await run({ entry, skill });
      });
    }
    afterAll(async () => {
      const remaining = (left.get(entry.ref) ?? 1) - 1;
      left.set(entry.ref, remaining);
      if (remaining === 0 && options.removeWorktrees) {
        await removeWorktree(cloneFor(entry), join(worktreesDir, entry.ref));
      }
    });
  });
}
