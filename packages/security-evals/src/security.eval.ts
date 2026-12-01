import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, describe, it } from 'vitest';
import { filterEntries, groupShards, loadCaseEntries, loadCorpusEntries, sliceShards } from './entries.js';
import { WARDEN_SKILLS_REF, resolveSuiteOptions } from './options.js';
import { createResults, recordShardRun, serializeResults } from './results.js';
import { loadSkills, runShardPass } from './shard.js';
import { ensureWorktree, prepareCheckouts, removeWorktree } from './worktrees.js';

// One vitest process runs one slice of the shards. `scripts/run.ts` prepares
// the clones, starts the processes, and combines their results. Roach needs
// the tests of one process to run one at a time, so parallelism is processes.
const options = resolveSuiteOptions();
const shards = sliceShards(
  groupShards(filterEntries([...loadCorpusEntries(), ...loadCaseEntries()], options.entries)),
  options.slice,
);

// Both worktree directory names are Roach values in roach.json; keep them in sync.
const worktreesDir = join(options.cacheDir, 'security-evals-worktrees');
const apiKey = process.env['WARDEN_ANTHROPIC_API_KEY'] || process.env['ANTHROPIC_API_KEY'] || '';
const results = createResults(shards.flatMap((shard) => shard.entries));

// Setup, once per process. A clone or skills problem fails collection here, so
// no pass runs and no entry is scored as a miss.
const { clones, skillsWorktree } = await prepareCheckouts({
  shards,
  cacheDir: options.cacheDir,
  repos: options.repos,
  skillsRepo: options.skillsRepo,
  skillsRef: options.skills.some((skill) => skill !== 'security-review') ? WARDEN_SKILLS_REF : undefined,
});
const skills = await loadSkills(options.skills, skillsWorktree);

// A pass runs every selected skill over a whole shard, which can take an hour on large shards.
const PASS_TIMEOUT_MS = 3 * 60 * 60 * 1000;

describe('security evals', () => {
  for (const shard of shards) {
    const clone = clones.get(shard.repository);
    if (!clone) throw new Error(`No clone for ${shard.repository}`);
    for (let repeat = 1; repeat <= options.repeats; repeat++) {
      const name = `${shard.repository}@${shard.ref.slice(0, 8)} pass ${repeat}/${options.repeats} `
        + `(${shard.targets.length} files, ${shard.entries.length} entries)`;
      it(name, { timeout: PASS_TIMEOUT_MS }, async () => {
        const worktree = await ensureWorktree(clone, worktreesDir, shard.ref);
        try {
          const runs = await runShardPass({
            shard,
            worktree,
            skills,
            options,
            apiKey,
            log: (message) => console.log(`  ${message}`),
          });
          for (const run of runs) recordShardRun(results, run);
          const failed = runs.filter((run) => run.errors.length > 0)
            .map((run) => `${run.skill} (${run.errors.length} entries)`);
          if (failed.length > 0) {
            throw new Error(`Entries errored, recorded as errors: ${failed.join(', ')}`);
          }
        } finally {
          if (options.removeWorktrees && repeat === options.repeats) {
            await removeWorktree(clone, worktree);
          }
        }
      });
    }
  }
});

// Raw tallies only; scripts/run.ts adds the baseline, summary, and report.
afterAll(() => {
  mkdirSync(dirname(options.output), { recursive: true });
  writeFileSync(options.output, serializeResults(results));
});
