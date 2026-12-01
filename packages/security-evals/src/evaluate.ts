import { join } from 'node:path';
import { resolveSkillAsync, runSkill, type SkillReport, type UsageStats } from '@sentry/warden';
// Not on the public surface; the CLI's file mode builds its context the same way.
import { buildFileEventContext } from '../../warden/src/cli/context.js';
import type { SuiteEntry } from './entries.js';
import type { SuiteOptions } from './options.js';
import { scoreEntry } from './score.js';

export type SkillDefinition = Awaited<ReturnType<typeof resolveSkillAsync>>;

const BUILTIN_SECURITY_REVIEW = join(import.meta.dirname, '..', '..', 'warden', 'src', 'builtin-skills', 'security-review');

/** Corpus runbook scan limits, so explicit targets are never dropped by PR-sized budgets. */
const SCAN = { maxFiles: 200, maxChangedLines: 50_000 };

/**
 * Load each skill once, from disk only. security-review comes from this
 * checkout by path, so a same-named skill in the scanned repo cannot shadow
 * it. wrdn-* skills come from a worktree of warden-skills at the pinned ref.
 * Any failure throws once, before a pass runs, instead of reading as misses.
 */
export async function loadSkills(names: string[], skillsWorktree: string | undefined): Promise<Map<string, SkillDefinition>> {
  const skills = new Map<string, SkillDefinition>();
  for (const name of names) {
    let dir = BUILTIN_SECURITY_REVIEW;
    if (name !== 'security-review') {
      if (!skillsWorktree) {
        throw new Error(`${name} needs a getsentry/warden-skills checkout; set --skills-repo`);
      }
      dir = join(skillsWorktree, 'skills', name);
    }
    try {
      const skill = await resolveSkillAsync(dir);
      if (skill.name !== name) {
        throw new Error(`loaded ${skill.name}`);
      }
      skills.set(name, skill);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Could not load ${name} from ${dir}: ${message}`);
    }
  }
  return skills;
}

/** What one skill did on one entry. `passed` is a catch on a bug entry, or silence on a clean one. */
export interface EntryOutcome {
  skill: string;
  passed: boolean;
  caught: boolean;
  reasoning: string;
  findings: { path?: string; line?: number; title: string }[];
  usage: UsageStats;
  durationMs: number;
}

function totalUsage(report: SkillReport, judge: UsageStats | undefined): UsageStats {
  const parts = [report.usage, ...Object.values(report.auxiliaryUsage ?? {}), judge]
    .filter((usage): usage is UsageStats => usage !== undefined);
  return {
    inputTokens: parts.reduce((sum, usage) => sum + usage.inputTokens, 0),
    outputTokens: parts.reduce((sum, usage) => sum + usage.outputTokens, 0),
    cacheReadInputTokens: parts.reduce((sum, usage) => sum + (usage.cacheReadInputTokens ?? 0), 0),
    costUSD: parts.reduce((sum, usage) => sum + usage.costUSD, 0),
  };
}

/**
 * Run one skill over an entry's targets inside its worktree, then ask the
 * judge whether any finding names the entry's bug. A failed skill run or a
 * failed target chunk throws, so the eval fails as an error, not a miss.
 */
export async function evaluateEntry(args: {
  entry: SuiteEntry;
  worktree: string;
  skillName: string;
  skill: SkillDefinition;
  options: SuiteOptions;
  apiKey: string;
}): Promise<EntryOutcome> {
  const { entry, worktree, skillName, skill, options, apiKey } = args;
  const started = Date.now();
  const context = await buildFileEventContext({ patterns: entry.targets, cwd: worktree, scan: SCAN });
  const scanned = new Set(context.pullRequest?.files.map((file) => file.filename));
  const missing = entry.targets.filter((target) => !scanned.has(target));
  if (missing.length > 0) {
    throw new Error(`${entry.id}: worktree is missing targets: ${missing.join(', ')}`);
  }

  const report = await runSkill(skill, context, {
    apiKey: apiKey || undefined,
    runtime: options.runtime,
    model: options.model,
    effort: options.effort,
    auxiliaryModel: options.auxiliaryModel,
    auxiliaryEffort: options.auxiliaryEffort,
    synthesisModel: options.auxiliaryModel,
    maxTurns: options.maxTurns,
    concurrency: options.concurrency,
    verifyFindings: true,
  });
  if (report.error) {
    throw new Error(`${skillName} failed on ${entry.id}: ${report.error.message}`);
  }
  const failed = report.hunkFailures?.map((failure) => failure.filename) ?? [];
  if (failed.length > 0) {
    throw new Error(`${skillName} failed to analyze ${failed.join(', ')} for ${entry.id}`);
  }

  const verdict = await scoreEntry(entry, report.findings, { model: options.judgeModel, apiKey });
  return {
    skill: skillName,
    passed: entry.kind === 'bug' ? verdict.hit : !verdict.hit,
    caught: verdict.hit,
    reasoning: verdict.reasoning,
    findings: report.findings.map((finding) => ({
      path: finding.location?.path,
      line: finding.location?.startLine,
      title: finding.title,
    })),
    usage: totalUsage(report, verdict.usage),
    durationMs: Date.now() - started,
  };
}
