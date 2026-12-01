import { appendFileSync } from 'node:fs';
import type { Reporter, TestModule } from 'vitest/node';

interface Scored {
  entry: string;
  kind: 'bug' | 'clean';
  skill: string;
  caught: boolean;
}

/** Per-skill totals and the entries each skill got wrong. */
export function summarize(results: Scored[], errored: { entry: string; skill: string }[]): string {
  const skills = [...new Set([...results, ...errored].map((result) => result.skill))];
  const lines: string[] = ['## Security evals', ''];
  for (const skill of skills) {
    const mine = results.filter((result) => result.skill === skill);
    const bugs = mine.filter((result) => result.kind === 'bug');
    const caught = bugs.filter((result) => result.caught).length;
    const clean = mine.filter((result) => result.kind === 'clean');
    const flagged = clean.filter((result) => result.caught);
    const errors = errored.filter((result) => result.skill === skill).length;
    const rate = bugs.length ? Math.round((100 * caught) / bugs.length) : 0;
    lines.push(`**${skill}**: caught ${caught}/${bugs.length} bugs (${rate}%), flagged ${flagged.length}/${clean.length} fixed${errors ? `, ${errors} errors` : ''}`);
    const missed = bugs.filter((result) => !result.caught).map((result) => {
      const others = results.filter((other) => other.entry === result.entry && other.skill !== skill && other.caught);
      return others.length ? `${result.entry} (caught by ${others.map((other) => other.skill).join(', ')})` : result.entry;
    });
    if (missed.length) lines.push(`- missed: ${missed.join(', ')}`);
    if (flagged.length) lines.push(`- flagged fixed code: ${flagged.map((result) => result.entry).join(', ')}`);
    lines.push('');
  }
  return lines.join('\n');
}

/** Prints the summary after the vitest-evals report, and to the GitHub job summary. */
export default class SummaryReporter implements Reporter {
  onTestRunEnd(testModules: readonly TestModule[]): void {
    const results: Scored[] = [];
    const errored: { entry: string; skill: string }[] = [];
    for (const module of testModules) {
      for (const test of module.children.allTests()) {
        const output = test.meta().eval?.output as Scored | undefined;
        if (test.result().state === 'passed' && output) {
          results.push(output);
        } else if (test.result().state === 'failed') {
          errored.push({ entry: test.parent.type === 'suite' ? test.parent.name : '?', skill: test.name });
        }
      }
    }
    const summary = summarize(results, errored);
    console.log(`\n${summary}`);
    const file = process.env['GITHUB_STEP_SUMMARY'];
    if (file) appendFileSync(file, `${summary}\n`);
  }
}
