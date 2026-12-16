import { defaultHooks, type WardenPlugin } from '@sentry/warden-plugin-api';
import type { SkillDefinition } from '../../config/schema.js';
import type { EventContext, SkillReport } from '../../types/index.js';
import { allChunksFailedError } from '../analyze.js';
import { SkillRunnerError } from '../errors.js';
import { createIntegrityGate, integrityGateAlwaysScans } from '../integrity-gate.js';
import type { SkillRunnerOptions } from '../types.js';
import { emptyRunSummary, reviewWith, type ReviewOutcome, type ReviewerRunOptions } from './run.js';

/** Options for reviewing one SKILL.md skill. */
export type SkillReviewOptions = SkillRunnerOptions & Pick<ReviewerRunOptions, 'span'>;

/**
 * The reviewer Warden runs for a SKILL.md skill. Every hook is a default, so
 * a skill is reviewed by the same loop as a plugin that sets only `skill`.
 */
function skillReviewer(skill: SkillDefinition): WardenPlugin {
  return { ...defaultHooks, name: skill.name, skill: skill.name };
}

/**
 * Review a pull request with one SKILL.md skill. When every slice the agent
 * tried failed, the outcome has a `failure` instead of throwing, so the CLI
 * can record it.
 */
export async function reviewSkill(skill: SkillDefinition, context: EventContext, options: SkillReviewOptions = {}): Promise<ReviewOutcome> {
  if (!context.pullRequest) {
    throw new SkillRunnerError('Pull request context required for skill execution');
  }
  const outcome = await reviewWith(skillReviewer(skill), context, {
    ...options,
    skills: new Map([[skill.name, skill]]),
    alwaysScan: integrityGateAlwaysScans(skill),
    skillReviewer: true,
  });

  const report: SkillReport = { ...outcome.report };
  const gate = createIntegrityGate(skill, context);
  if (gate && !report.hunkGate) report.hunkGate = { skippedHunks: 0, pushScoped: gate.pushScoped };
  if (outcome.reviewedSlices === 0 && report.findings.length === 0) {
    report.summary = emptyRunSummary(report.hunkGate);
  }
  return { ...outcome, report };
}

/**
 * Run one SKILL.md skill on a pull request and return its report. Throws
 * when the agent could not review anything.
 */
export async function runSkill(skill: SkillDefinition, context: EventContext, options: SkillRunnerOptions = {}): Promise<SkillReport> {
  const { report, failure } = await reviewSkill(skill, context, options);
  if (failure) {
    const error = allChunksFailedError({ ...failure, chunks: failure.slices, failures: failure.hunkFailures.length, findings: 0, options });
    if (error) throw error;
  }
  return report;
}
