import { defaultHooks, type WardenPlugin } from '@sentry/warden-plugin-api';
import type { SkillDefinition } from '../../config/schema.js';
import type { EventContext, SkillReport } from '../../types/index.js';
import { allChunksFailedError } from '../analyze.js';
import { SkillRunnerError } from '../errors.js';
import { createIntegrityGate, integrityGateAlwaysScans } from '../integrity-gate.js';
import { pluginForSkill } from '../plugin-hooks.js';
import type { SkillRunnerOptions } from '../types.js';
import { emptyRunSummary, reviewWith, type ReviewOutcome, type ReviewerRunOptions } from './run.js';

/** Options for reviewing one SKILL.md skill. */
export type SkillReviewOptions = SkillRunnerOptions & Pick<ReviewerRunOptions, 'span'>;

/**
 * The reviewer Warden runs for a SKILL.md skill. Every hook is a default, so
 * a skill is reviewed by the same loop as a plugin that sets only `skill`.
 * The old plugin `select` hook, while it lasts, becomes this reviewer's
 * `select`.
 */
function skillReviewer(skill: SkillDefinition, plugins: SkillRunnerOptions['plugins']): { reviewer: WardenPlugin; declined: () => number } {
  const hook = pluginForSkill(plugins, skill.name)?.hooks.select;
  let declined = 0;
  const reviewer: WardenPlugin = {
    ...defaultHooks,
    name: skill.name,
    skill: skill.name,
    skills: [],
    hooks: {},
  };
  if (hook) {
    reviewer.select = (hunk, file) => {
      if (hunk.reviewedBefore) return false;
      const keep = hook({ filename: file.path, language: file.language, newStart: hunk.newStart, lines: hunk.lines, commentOnly: hunk.commentOnly });
      if (!keep) declined++;
      return keep;
    };
  }
  return { reviewer, declined: () => declined };
}

/**
 * Review a pull request with one SKILL.md skill. When every chunk the agent
 * tried failed, the outcome has a `failure` instead of throwing, so the CLI
 * can record it.
 */
export async function reviewSkill(skill: SkillDefinition, context: EventContext, options: SkillReviewOptions = {}): Promise<ReviewOutcome> {
  if (!context.pullRequest) {
    throw new SkillRunnerError('Pull request context required for skill execution');
  }
  const plugin = pluginForSkill(options.plugins, skill.name);
  const { reviewer, declined } = skillReviewer(skill, options.plugins);
  const outcome = await reviewWith(reviewer, context, {
    ...options,
    skills: new Map([[skill.name, skill]]),
    alwaysScan: integrityGateAlwaysScans(skill),
    skillReviewer: true,
  });

  const report: SkillReport = { ...outcome.report };
  const gate = createIntegrityGate(skill, context);
  if (gate && !report.hunkGate) report.hunkGate = { skippedHunks: 0, pushScoped: gate.pushScoped };
  const pluginSelect = plugin?.hooks.select ? { plugin: plugin.name, skippedHunks: declined() } : undefined;
  if (pluginSelect) report.pluginSelect = pluginSelect;
  if (outcome.reviewedChunks === 0 && report.findings.length === 0) {
    report.summary = emptyRunSummary(report.hunkGate, pluginSelect);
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
    const error = allChunksFailedError({ ...failure, failures: failure.hunkFailures.length, findings: 0, options });
    if (error) throw error;
  }
  return report;
}
