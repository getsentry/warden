import { describeEval } from 'vitest-evals';
import { createWardenEvalHarness, createWardenEvalJudge, WardenEvalOutputSchema, type WardenEvalOutput } from './harness.js';
import type { WardenPlugin } from '@sentry/warden-plugin-api';
import type { EvalMeta } from './index.js';
import { formatEvalTestName } from './names.js';
import { resolveEvalProvider } from './provider.js';

// Shared runner for the weekly corpus benches (`*-corpus.eval.ts`). Each case
// scans files inside a checkout of a real commit. A score of 1 is a caught
// bug, or, for a negative control, a clean report. They run from their own
// `pnpm evals:<corpus>` script and workflow, never from `pnpm evals` or PR CI.

/**
 * Scenarios this process runs. WARDEN_EVAL_SAMPLE=<count> keeps that many
 * cases, evenly spaced through the corpus, for a cheap sample run. Workflows
 * split them across jobs with WARDEN_EVAL_SHARD=<index>/<count> (1-based);
 * vitest's --shard splits by file, and each corpus is one file.
 */
export function shardScenarios<T>(scenarios: T[]): T[] {
  const sample = process.env['WARDEN_EVAL_SAMPLE']?.trim();
  const size = sample ? Number(sample) : scenarios.length;
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`WARDEN_EVAL_SAMPLE must be a positive integer, got ${sample}`);
  }
  const step = Math.max(scenarios.length / size, 1);
  const all = size >= scenarios.length ? scenarios : Array.from({ length: size }, (_, i) => scenarios[Math.floor(i * step)] as T);
  const value = process.env['WARDEN_EVAL_SHARD'] ?? '1/1';
  const match = /^(\d+)\/(\d+)$/.exec(value);
  const index = Number(match?.[1]);
  const count = Number(match?.[2]);
  if (!match || index < 1 || index > count) {
    throw new Error(`WARDEN_EVAL_SHARD must be <index>/<count>, got ${value}`);
  }
  return all.filter((_, i) => i % count === index - 1);
}

/**
 * Whether a run reviewed every hunk, as the action's coverage gate requires.
 * A hunk whose findings failed extraction reported nothing, so it was not
 * reviewed, and neither was a hunk a plugin left out of `covered`.
 */
export function finishedEveryHunk(errors: unknown[], output: WardenEvalOutput): boolean {
  return errors.length === 0 && !output.failedHunks && !output.failedExtractions && !output.uncoveredHunks;
}

/** Register one corpus suite that runs each scenario like the action does, with `plugin` as the reviewer when set. */
export function describeCorpusEval(name: string, scenarios: EvalMeta[], plugin?: WardenPlugin): void {
  const provider = resolveEvalProvider();

  describeEval(
    name,
    {
      harness: createWardenEvalHarness({
        apiKey: provider.apiKey,
        model: provider.model,
        runtime: provider.runtime,
        auxiliaryModel: provider.auxiliaryModel,
        effort: provider.effort,
        auxiliaryEffort: provider.auxiliaryEffort,
        plugin,
        // Run like the action: its hunk concurrency and turn limit, not eval ones.
        parallel: true,
      }),
      judges: [createWardenEvalJudge({ apiKey: provider.apiKey, model: provider.judgeModel })],
      // Report misses as scores instead of failures, so Roach keeps their recordings.
      judgeThreshold: null,
      skipIf: () => !provider.enabled,
    },
    (it) => {
      for (const meta of scenarios) {
        // A pass reads a real repository for minutes; the cap only stops a hang.
        it(formatEvalTestName(meta), { timeout: 30 * 60 * 1000 }, async ({ run, task }) => {
          const result = await run(meta);
          // The action posts the findings of the hunks that finished, so a found
          // bug is caught. A negative control is clean only when every hunk ran.
          // Any other failed run is an error, never a miss.
          const output = WardenEvalOutputSchema.parse(result.output);
          const finished = finishedEveryHunk(result.errors, output);
          if (task.meta.eval?.avgScore === 1 && (finished || meta.should_find.length > 0)) return;
          if (!finished) {
            const hunks = (output.hunkFailures ?? []).map((f) => `${f.code}: ${f.message}`);
            throw new Error(`Warden did not finish: ${JSON.stringify([...result.errors, ...hunks])}`);
          }
        });
      }
    },
  );
}
