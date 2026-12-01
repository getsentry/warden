import fs from 'node:fs';
import path from 'node:path';

/**
 * Publish the Evaluation Results check from eval-results.json. Green at or
 * above EVAL_SCORE_BASELINE, neutral below it.
 */
export async function createEvalCheck({ github, context, core }) {
  const baseline = Number(process.env.EVAL_SCORE_BASELINE ?? '0.75');

  if (!Number.isFinite(baseline) || baseline < 0 || baseline > 1) {
    throw new Error(`Invalid EVAL_SCORE_BASELINE: ${process.env.EVAL_SCORE_BASELINE}`);
  }

  const resultsPath = path.resolve(process.cwd(), 'eval-results.json');
  let vitestResults;
  try {
    vitestResults = JSON.parse(fs.readFileSync(resultsPath, 'utf-8'));
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error(`Eval results file not found at ${resultsPath}`);
    }
    throw new Error(`Failed to read eval results: ${error.message}`);
  }

  const evalResults = [];
  for (const testFile of vitestResults.testResults || []) {
    for (const test of testFile.assertionResults || []) {
      if (test.meta?.eval) {
        evalResults.push({
          name: test.fullName || test.title,
          avgScore: test.meta.eval.avgScore ?? null,
          scores: test.meta.eval.scores || [],
          passed: test.status === 'passed',
          duration: test.duration,
        });
      }
    }
  }

  if (evalResults.length === 0) {
    throw new Error('No eval results were recorded.');
  }

  const scores = evalResults.map((result) => result.avgScore ?? 0);
  const avgScore = scores.reduce((sum, score) => sum + score, 0) / scores.length;
  const green = scores.filter((score) => score >= 0.75).length;
  const yellow = scores.filter((score) => score >= 0.5 && score < 0.75).length;
  const red = scores.filter((score) => score < 0.5).length;
  // Below baseline is neutral, never a failure. Missing or empty results throw above.
  const conclusion = avgScore >= baseline ? 'success' : 'neutral';

  function formatScore(score) {
    if (score >= 0.75) return `green ${score.toFixed(2)}`;
    if (score >= 0.5) return `yellow ${score.toFixed(2)}`;
    return `red ${score.toFixed(2)}`;
  }

  const title = `Eval Score: ${avgScore.toFixed(2)} (${green} green, ${yellow} yellow, ${red} red)`;
  const summary = [
    '## Overall Statistics',
    '',
    `- **Total Evaluations**: ${evalResults.length}`,
    `- **Average Score**: ${formatScore(avgScore)}`,
    `- **Baseline Threshold**: ${baseline.toFixed(2)}`,
    '',
    '### Score Distribution',
    `- Green (>=0.75): ${green} evals`,
    `- Yellow (0.50-0.74): ${yellow} evals`,
    `- Red (<0.50): ${red} evals`,
  ].join('\n');

  const details = [
    '## Individual Eval Scores',
    '',
    ...evalResults
      .sort((a, b) => (b.avgScore ?? 0) - (a.avgScore ?? 0))
      .map((result) => {
        const score = result.avgScore ?? 0;
        const status = result.passed ? 'PASS' : 'FAIL';
        let line = `${status} **${result.name}**: ${formatScore(score)}`;
        const firstScore = result.scores[0];
        if (!result.passed || score < 0.75) {
          const rationale = firstScore?.metadata?.rationale;
          if (rationale) {
            line += `\n   - ${rationale}`;
          }
        }
        return line;
      }),
  ].join('\n');

  const headSha = context.payload.pull_request?.head?.sha ?? context.sha;
  await github.rest.checks.create({
    owner: context.repo.owner,
    repo: context.repo.repo,
    name: 'Evaluation Results',
    head_sha: headSha,
    status: 'completed',
    conclusion,
    output: {
      title,
      summary,
      text: details,
    },
  });

  if (conclusion === 'neutral') {
    core.warning(`Eval score ${avgScore.toFixed(2)} is below baseline ${baseline.toFixed(2)}.`);
  }
}
