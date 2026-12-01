import { createJudge, describeEval, type JudgeContext } from 'vitest-evals';
import { normalizeContent, toJsonValue, type Harness, type JsonValue } from 'vitest-evals/harness';
import { filterEntries, loadCaseEntries, loadCorpusEntries, type SuiteEntry } from './entries.js';
import { evaluateEntry, loadSkills, type EntryOutcome } from './evaluate.js';
import { WARDEN_SKILLS_REF, resolveSuiteOptions } from './options.js';
import { ensureWorktree, prepareCheckouts, removeWorktree } from './worktrees.js';
import { join } from 'node:path';

// One eval per (skill, entry). A bug entry passes when the skill caught it; a
// clean entry passes when the skill stayed quiet. The vitest-evals report
// shows each skill's pass rate and every entry it missed. A failed run fails
// its eval with the error, so read failures before reading them as misses.
const options = resolveSuiteOptions();
const entries = filterEntries([...loadCorpusEntries(), ...loadCaseEntries()], options.entries);
const apiKey = process.env['WARDEN_ANTHROPIC_API_KEY'] || process.env['ANTHROPIC_API_KEY'] || '';
const worktreesDir = join(options.cacheDir, 'security-evals-worktrees');

// Setup, once: clone each repository, fetch every pinned SHA, load every skill.
// Any problem here fails the file before an eval runs.
const { clones, skillsWorktree } = await prepareCheckouts({
  entries,
  cacheDir: options.cacheDir,
  repos: options.repos,
  skillsRepo: options.skillsRepo,
  skillsRef: options.skills.some((skill) => skill !== 'security-review') ? WARDEN_SKILLS_REF : undefined,
});
const skills = await loadSkills(options.skills, skillsWorktree);

// The first eval to reach an entry runs every selected skill on it at once,
// and the other skills' evals reuse that result. So each worktree is needed
// once, and is removed (in CI) when the last entry at its ref is done.
const pending = new Map<string, number>();
for (const entry of entries) pending.set(entry.ref, (pending.get(entry.ref) ?? 0) + 1);
const outcomes = new Map<string, Promise<Map<string, Promise<EntryOutcome>>>>();

function outcomesFor(entry: SuiteEntry): Promise<Map<string, Promise<EntryOutcome>>> {
  let result = outcomes.get(entry.id);
  if (!result) {
    result = (async () => {
      const clone = clones.get(entry.repository);
      if (!clone) throw new Error(`No clone for ${entry.repository}`);
      const worktree = await ensureWorktree(clone, worktreesDir, entry.ref);
      const runs = new Map([...skills].map(([name, skill]) => [
        name,
        evaluateEntry({ entry, worktree, skillName: name, skill, options, apiKey }),
      ]));
      await Promise.allSettled(runs.values());
      const left = (pending.get(entry.ref) ?? 1) - 1;
      pending.set(entry.ref, left);
      if (left === 0 && options.removeWorktrees) await removeWorktree(clone, worktree);
      return runs;
    })();
    outcomes.set(entry.id, result);
  }
  return result;
}

function harnessFor(skill: string): Harness<SuiteEntry, JsonValue> {
  return {
    name: skill,
    run: async (entry) => {
      const outcome = await (await outcomesFor(entry)).get(skill);
      if (!outcome) throw new Error(`${skill} was not loaded`);
      return {
        output: toJsonValue(outcome) as JsonValue,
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
}

const CaughtJudge = createJudge<JudgeContext<SuiteEntry, JsonValue>>('Caught', async ({ input, run }) => {
  const outcome = run.output as unknown as EntryOutcome;
  const verb = input.kind === 'bug' ? (outcome.caught ? 'caught' : 'missed') : (outcome.caught ? 'flagged fixed code' : 'stayed quiet');
  return { score: outcome.passed ? 1 : 0, metadata: { rationale: `${verb}: ${outcome.reasoning}` } };
});

// A pass reads files and calls models for minutes; the 3h cap only stops a hang.
const EVAL_TIMEOUT_MS = 3 * 60 * 60 * 1000;

for (const skill of options.skills) {
  describeEval(skill, { harness: harnessFor(skill), judges: [CaughtJudge], judgeThreshold: 1 }, (it) => {
    for (const entry of entries) {
      it.concurrent(`${entry.kind === 'clean' ? 'clean ' : ''}${entry.id}`, { timeout: EVAL_TIMEOUT_MS }, async ({ run }) => {
        await run(entry);
      });
    }
  });
}
