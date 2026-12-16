import type { Octokit } from '@octokit/rest';
import { HunkFailureSchema, SEVERITY_ORDER, filterFindings } from '../types/index.js';
import type { Severity, SeverityThreshold, ConfidenceThreshold, Finding, SkillReport, UsageStats, AuxiliaryUsageMap, HunkFailure } from '../types/index.js';
import { formatDuration, formatCost, formatTokens, totalUsageCost, totalUsageStats } from '../cli/output/formatters.js';
import { escapeHtml } from '../utils/index.js';
import { sanitizeErrorMessage } from '../sdk/errors.js';

/**
 * GitHub Check annotation for inline code comments.
 */
export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: 'failure' | 'warning' | 'notice';
  message: string;
  title?: string;
}

/**
 * Possible conclusions for a GitHub Check run.
 */
export type CheckConclusion = 'success' | 'failure' | 'neutral' | 'cancelled';

/**
 * Options for creating/updating checks.
 */
export interface CheckOptions {
  owner: string;
  repo: string;
  headSha: string;
}

/**
 * Options for updating a skill check.
 */
export interface UpdateSkillCheckOptions extends CheckOptions {
  failOn?: SeverityThreshold;
  /** Only include findings at or above this severity level in annotations */
  reportOn?: SeverityThreshold;
  /** Only include findings at or above this confidence level in annotations */
  minConfidence?: ConfidenceThreshold;
  /** Whether to fail the check run when findings exceed failOn. Default: false */
  failCheck?: boolean;
  /** Optional check conclusion override for intentional no-op runs. */
  conclusion?: CheckConclusion;
  /** Optional check output title override. */
  title?: string;
}

/**
 * Options for creating a completed skill check.
 */
export interface CreateCompletedSkillCheckOptions extends UpdateSkillCheckOptions {
  /** Optional check run name override. Defaults to the report skill name. */
  checkName?: string;
}

/**
 * Summary data for the core warden check.
 */
export interface CoreCheckSummaryData {
  /** Optional check output title override. */
  title?: string;
  /** Optional message shown when there are no findings to summarize. */
  message?: string;
  totalSkills: number;
  totalFindings: number;
  findingsBySeverity: Record<Severity, number>;
  totalDurationMs?: number;
  totalUsage?: UsageStats;
  /** All findings from all skills */
  findings: Finding[];
  /** Aggregate auxiliary usage from all skills */
  totalAuxiliaryUsage?: AuxiliaryUsageMap;
  skillResults: {
    name: string;
    findingCount: number;
    conclusion: CheckConclusion;
    durationMs?: number;
    usage?: UsageStats;
    auxiliaryUsage?: AuxiliaryUsageMap;
  }[];
}

/**
 * Result from creating a check run.
 */
export interface CreateCheckResult {
  checkRunId: number;
  url: string;
}

/**
 * Maximum number of annotations per API call (GitHub limit).
 */
const MAX_ANNOTATIONS_PER_REQUEST = 50;

/**
 * Point the check-run action at the exact GitHub page created for this check.
 */
async function setCheckDetailsUrl(
  octokit: Octokit,
  options: Pick<CheckOptions, 'owner' | 'repo'>,
  checkRun: { id: number; html_url: string | null }
): Promise<void> {
  if (!checkRun.html_url) return;

  try {
    await octokit.checks.update({
      owner: options.owner,
      repo: options.repo,
      check_run_id: checkRun.id,
      details_url: checkRun.html_url,
    });
  } catch (error) {
    console.warn(`Failed to set details URL for check ${checkRun.id}: ${error}`);
  }
}

/**
 * Map severity levels to GitHub annotation levels.
 * high -> failure, medium -> warning, low -> notice
 */
export function severityToAnnotationLevel(
  severity: Severity
): CheckAnnotation['annotation_level'] {
  switch (severity) {
    case 'high':
      return 'failure';
    case 'medium':
      return 'warning';
    case 'low':
      return 'notice';
  }
}

/**
 * Convert findings to GitHub Check annotations.
 * Only findings with locations can be converted to annotations.
 * Returns at most MAX_ANNOTATIONS_PER_REQUEST annotations.
 * If reportOn is specified, only include findings at or above that severity.
 */
export function findingsToAnnotations(findings: Finding[], reportOn?: SeverityThreshold, minConfidence?: ConfidenceThreshold): CheckAnnotation[] {
  // Filter by reportOn threshold and confidence if specified
  const filtered = filterFindings(findings, reportOn, minConfidence);

  // Filter to findings with location using type predicate
  const withLocation = filtered.filter(
    (f): f is Finding & { location: NonNullable<Finding['location']> } => Boolean(f.location)
  );

  // Sort by severity (most severe first)
  const sorted = [...withLocation].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
  );

  // Limit to max annotations
  const limited = sorted.slice(0, MAX_ANNOTATIONS_PER_REQUEST);

  const annotations: CheckAnnotation[] = [];

  for (const finding of limited) {
    if (annotations.length >= MAX_ANNOTATIONS_PER_REQUEST) break;

    // Primary location annotation
    annotations.push({
      path: finding.location.path,
      start_line: finding.location.startLine,
      end_line: finding.location.endLine ?? finding.location.startLine,
      annotation_level: severityToAnnotationLevel(finding.severity),
      message: escapeHtml(finding.description),
      title: escapeHtml(finding.title),
    });

    // Additional location annotations
    if (finding.additionalLocations) {
      for (const loc of finding.additionalLocations) {
        if (annotations.length >= MAX_ANNOTATIONS_PER_REQUEST) break;
        annotations.push({
          path: loc.path,
          start_line: loc.startLine,
          end_line: loc.endLine ?? loc.startLine,
          annotation_level: severityToAnnotationLevel(finding.severity),
          message: escapeHtml(finding.description),
          title: `[${finding.id}] ${escapeHtml(finding.title)} (additional location)`,
        });
      }
    }
  }

  return annotations;
}

/**
 * Determine the check conclusion based on findings and failOn threshold.
 * - No findings: success
 * - Findings, none >= failOn: neutral
 * - Findings >= failOn threshold: failure
 */
export function determineConclusion(
  findings: Finding[],
  failOn?: SeverityThreshold,
  failCheck?: boolean,
): CheckConclusion {
  if (findings.length === 0) {
    return 'success';
  }

  if (!failOn || failOn === 'off') {
    // No failure threshold or disabled, findings exist but don't cause failure
    return 'neutral';
  }

  const failOnOrder = SEVERITY_ORDER[failOn];
  const hasFailingSeverity = findings.some(
    (f) => SEVERITY_ORDER[f.severity] <= failOnOrder
  );

  return hasFailingSeverity && failCheck ? 'failure' : 'neutral';
}

/**
 * Create a check run for a skill.
 * The check is created with status: in_progress.
 */
export async function createSkillCheck(
  octokit: Octokit,
  skillName: string,
  options: CheckOptions
): Promise<CreateCheckResult> {
  const { data } = await octokit.checks.create({
    owner: options.owner,
    repo: options.repo,
    name: `warden: ${skillName}`,
    head_sha: options.headSha,
    status: 'in_progress',
    started_at: new Date().toISOString(),
  });
  await setCheckDetailsUrl(octokit, options, data);

  return {
    checkRunId: data.id,
    url: data.html_url ?? '',
  };
}

function buildSkillCheckPayload(
  report: SkillReport,
  options: UpdateSkillCheckOptions
): {
  conclusion: CheckConclusion;
  output: {
    title: string;
    summary: string;
    annotations: CheckAnnotation[];
  };
} {
  // Conclusion is based on confidence-filtered findings (consistent with CLI path)
  const filteredForConclusion = filterFindings(report.findings, undefined, options.minConfidence);
  const conclusion =
    options.conclusion ?? determineConclusion(filteredForConclusion, options.failOn, options.failCheck);
  // Annotations are filtered by reportOn threshold and confidence
  const annotations = findingsToAnnotations(report.findings, options.reportOn, options.minConfidence);

  const summary = buildSkillSummary(report);

  const filteredCount = filteredForConclusion.length;
  const title = options.title ?? (filteredCount === 0
    ? 'No issues'
    : `${filteredCount} issue${filteredCount === 1 ? '' : 's'}`);

  return {
    conclusion,
    output: {
      title,
      summary,
      annotations,
    },
  };
}

/**
 * Create a completed skill check with results.
 */
export async function createCompletedSkillCheck(
  octokit: Octokit,
  report: SkillReport,
  options: CreateCompletedSkillCheckOptions
): Promise<CreateCheckResult> {
  const payload = buildSkillCheckPayload(report, options);

  const { data } = await octokit.checks.create({
    owner: options.owner,
    repo: options.repo,
    name: `warden: ${options.checkName ?? report.skill}`,
    head_sha: options.headSha,
    status: 'completed',
    conclusion: payload.conclusion,
    completed_at: new Date().toISOString(),
    output: payload.output,
  });
  await setCheckDetailsUrl(octokit, options, data);

  return {
    checkRunId: data.id,
    url: data.html_url ?? '',
  };
}

/**
 * Update a skill check with results.
 * Completes the check with conclusion, summary, and annotations.
 */
export async function updateSkillCheck(
  octokit: Octokit,
  checkRunId: number,
  report: SkillReport,
  options: UpdateSkillCheckOptions
): Promise<void> {
  const payload = buildSkillCheckPayload(report, options);

  await octokit.checks.update({
    owner: options.owner,
    repo: options.repo,
    check_run_id: checkRunId,
    status: 'completed',
    conclusion: payload.conclusion,
    completed_at: new Date().toISOString(),
    output: payload.output,
  });
}

/**
 * Whether a skill check with this report concludes success or neutral. A
 * failing check must never become an incremental baseline: carrying its
 * findings forward would let a later push pass without re-reviewing them.
 */
export function isBaselineConclusion(
  report: SkillReport,
  options: Pick<UpdateSkillCheckOptions, 'failOn' | 'failCheck' | 'minConfidence'>
): boolean {
  const findings = filterFindings(report.findings, undefined, options.minConfidence);
  const conclusion = determineConclusion(findings, options.failOn, options.failCheck);
  return conclusion === 'success' || conclusion === 'neutral';
}

/**
 * Mark a completed skill check as an incremental review baseline by setting
 * its `external_id`. Call only after the run's feedback reached the PR, so a
 * failed write leaves no baseline rather than one for unposted findings.
 */
export async function markSkillCheckBaseline(
  octokit: Octokit,
  checkRunId: number,
  externalId: string,
  options: Pick<CheckOptions, 'owner' | 'repo'> & { output?: CheckRunOutput }
): Promise<void> {
  await octokit.checks.update({
    owner: options.owner,
    repo: options.repo,
    check_run_id: checkRunId,
    external_id: externalId,
    ...(options.output && { output: options.output }),
  });
}

/** Check run output as the GitHub API accepts it on update. */
export interface CheckRunOutput {
  title: string;
  summary: string;
  text?: string;
}

const MAX_CHECK_SUMMARY_BYTES = 65000;
const TRUNCATION_NOTICE = '\n\n[diagnostics truncated]';

function truncateCheckSummary(summary: string): string {
  if (Buffer.byteLength(summary, 'utf8') <= MAX_CHECK_SUMMARY_BYTES) return summary;

  const contentBudget = MAX_CHECK_SUMMARY_BYTES - Buffer.byteLength(TRUNCATION_NOTICE, 'utf8');
  let low = 0;
  let high = summary.length;
  while (low < high) {
    const midpoint = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(summary.slice(0, midpoint), 'utf8') <= contentBudget) {
      low = midpoint;
    } else {
      high = midpoint - 1;
    }
  }
  return summary.slice(0, low) + TRUNCATION_NOTICE;
}

function failureSummary(error: unknown): string {
  const errorMessage = sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
  const rawFailures = error && typeof error === 'object' && 'hunkFailures' in error
    ? (error as { hunkFailures?: unknown }).hunkFailures
    : undefined;
  const parsedFailures = Array.isArray(rawFailures)
    ? rawFailures.flatMap((failure) => {
        const parsed = HunkFailureSchema.safeParse(failure);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
  if (parsedFailures.length === 0) return `Error: ${errorMessage}`;

  const sanitizedFailures: HunkFailure[] = parsedFailures.map((failure) => ({
    ...failure,
    filename: sanitizeErrorMessage(failure.filename),
    lineRange: sanitizeErrorMessage(failure.lineRange),
    message: sanitizeErrorMessage(failure.message),
    preview: failure.preview ? sanitizeErrorMessage(failure.preview).slice(0, 500) : undefined,
  }));
  const diagnostics = JSON.stringify(sanitizedFailures, null, 2)
    .split('\n')
    .map((line) => `    ${line}`)
    .join('\n');
  return truncateCheckSummary(`Error: ${errorMessage}\n\nHunk failures:\n${diagnostics}`);
}

/**
 * Mark a skill check as failed due to execution error.
 */
export async function failSkillCheck(
  octokit: Octokit,
  checkRunId: number,
  error: unknown,
  options: CheckOptions
): Promise<void> {
  const summary = failureSummary(error);

  await octokit.checks.update({
    owner: options.owner,
    repo: options.repo,
    check_run_id: checkRunId,
    status: 'completed',
    conclusion: 'failure',
    completed_at: new Date().toISOString(),
    output: {
      title: 'Skill execution failed',
      summary,
    },
  });
}

/**
 * Create a completed failed skill check without first creating an in-progress check.
 */
export async function createFailedSkillCheck(
  octokit: Octokit,
  skillName: string,
  error: unknown,
  options: CheckOptions
): Promise<CreateCheckResult> {
  const summary = failureSummary(error);

  const { data } = await octokit.checks.create({
    owner: options.owner,
    repo: options.repo,
    name: `warden: ${skillName}`,
    head_sha: options.headSha,
    status: 'completed',
    conclusion: 'failure',
    completed_at: new Date().toISOString(),
    output: {
      title: 'Skill execution failed',
      summary,
    },
  });
  await setCheckDetailsUrl(octokit, options, data);

  return {
    checkRunId: data.id,
    url: data.html_url ?? '',
  };
}

/**
 * Create the core warden check run.
 * The check is created with status: in_progress.
 */
export async function createCoreCheck(
  octokit: Octokit,
  options: CheckOptions
): Promise<CreateCheckResult> {
  const { data } = await octokit.checks.create({
    owner: options.owner,
    repo: options.repo,
    name: 'warden',
    head_sha: options.headSha,
    status: 'in_progress',
    started_at: new Date().toISOString(),
  });
  await setCheckDetailsUrl(octokit, options, data);

  return {
    checkRunId: data.id,
    url: data.html_url ?? '',
  };
}

/**
 * Create a completed core warden check with overall summary.
 */
export async function createCompletedCoreCheck(
  octokit: Octokit,
  summaryData: CoreCheckSummaryData,
  conclusion: CheckConclusion,
  options: CheckOptions
): Promise<CreateCheckResult> {
  const summary = buildCoreSummary(summaryData);

  const title = summaryData.title ?? (
    summaryData.totalFindings === 0
      ? 'No issues'
      : `${summaryData.totalFindings} issue${summaryData.totalFindings === 1 ? '' : 's'}`
  );

  const { data } = await octokit.checks.create({
    owner: options.owner,
    repo: options.repo,
    name: 'warden',
    head_sha: options.headSha,
    status: 'completed',
    conclusion,
    completed_at: new Date().toISOString(),
    output: {
      title,
      summary,
    },
  });
  await setCheckDetailsUrl(octokit, options, data);

  return {
    checkRunId: data.id,
    url: data.html_url ?? '',
  };
}

/**
 * Update the core warden check with overall summary.
 */
export async function updateCoreCheck(
  octokit: Octokit,
  checkRunId: number,
  summaryData: CoreCheckSummaryData,
  conclusion: CheckConclusion,
  options: Omit<CheckOptions, 'headSha'>
): Promise<void> {
  const summary = buildCoreSummary(summaryData);

  const title = summaryData.title ?? (
    summaryData.totalFindings === 0
      ? 'No issues'
      : `${summaryData.totalFindings} issue${summaryData.totalFindings === 1 ? '' : 's'}`
  );

  await octokit.checks.update({
    owner: options.owner,
    repo: options.repo,
    check_run_id: checkRunId,
    status: 'completed',
    conclusion,
    completed_at: new Date().toISOString(),
    output: {
      title,
      summary,
    },
  });
}

/**
 * Format a file location as a markdown code span.
 */
function formatLocation(location: { path: string; startLine: number; endLine?: number }): string {
  const { path, startLine, endLine } = location;
  const lineRange = endLine && endLine !== startLine ? `${startLine}-${endLine}` : `${startLine}`;
  return `\`${path}:${lineRange}\``;
}

/**
 * Render findings grouped by severity as collapsible markdown sections.
 */
function renderFindingsSections(findings: Finding[]): string[] {
  const lines: string[] = [];

  const findingsBySeverity = new Map<Severity, Finding[]>();
  for (const finding of findings) {
    const existing = findingsBySeverity.get(finding.severity) ?? [];
    existing.push(finding);
    findingsBySeverity.set(finding.severity, existing);
  }

  const severityOrder: Severity[] = ['high', 'medium', 'low'];
  for (const severity of severityOrder) {
    const group = findingsBySeverity.get(severity);
    if (!group?.length) continue;

    const label = severity.charAt(0).toUpperCase() + severity.slice(1);
    lines.push(`### ${label}`, '');

    for (const finding of group) {
      const location = finding.location ? ` - ${formatLocation(finding.location)}` : '';
      lines.push('<details>');
      lines.push(`<summary><strong>${escapeHtml(finding.title)}</strong>${location}</summary>`, '');
      lines.push(escapeHtml(finding.description), '');
      if (finding.additionalLocations?.length) {
        lines.push('Also found at:');
        for (const loc of finding.additionalLocations) {
          lines.push(`- ${formatLocation(loc)}`);
        }
        lines.push('');
      }
      lines.push('</details>', '');
    }
  }

  return lines;
}

/**
 * Render a stats footer line (duration, tokens, cost).
 */
function renderStatsFooter(
  durationMs: number | undefined,
  usage: UsageStats | undefined,
  auxiliaryUsage: AuxiliaryUsageMap | undefined
): string[] {
  const total = totalUsageStats(usage, auxiliaryUsage);
  if (durationMs === undefined && !total) return [];

  const parts: string[] = [];
  if (durationMs !== undefined) {
    parts.push(`⏱ ${formatDuration(durationMs)}`);
  }
  if (total) {
    parts.push(`${formatTokens(total.inputTokens)} in / ${formatTokens(total.outputTokens)} out`);
    parts.push(formatCost(total.costUSD));
  }

  return ['---', `<sub>${parts.join(' · ')}</sub>`];
}

/**
 * Build the summary markdown for a skill check.
 */
function buildSkillSummary(report: SkillReport): string {
  const lines: string[] = [escapeHtml(report.summary), ''];

  if (report.findings.length === 0) {
    lines.push('No issues found.');
  } else {
    const sortedFindings = [...report.findings].sort(
      (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
    );
    lines.push(...renderFindingsSections(sortedFindings));
  }

  lines.push(...renderStatsFooter(report.durationMs, report.usage, report.auxiliaryUsage));

  return lines.join('\n');
}

/** Maximum findings to show in the summary */
const MAX_SUMMARY_FINDINGS = 10;

/**
 * Build the summary markdown for the core warden check.
 */
function buildCoreSummary(data: CoreCheckSummaryData): string {
  const lines: string[] = [];

  // Sort findings by severity and take top N
  const sortedFindings = [...data.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity]
  );
  const topFindings = sortedFindings.slice(0, MAX_SUMMARY_FINDINGS);

  if (topFindings.length > 0) {
    lines.push(...renderFindingsSections(topFindings));

    if (data.totalFindings > topFindings.length) {
      const remaining = data.totalFindings - topFindings.length;
      lines.push(`*...and ${remaining} more*`, '');
    }
  } else {
    lines.push(data.message ? escapeHtml(data.message) : 'No issues found.', '');
  }

  // Skills table in collapsible section
  const hasSkillStats = data.skillResults.some((s) => s.durationMs !== undefined || s.usage || s.auxiliaryUsage);
  const skillPlural = data.totalSkills === 1 ? '' : 's';

  lines.push('<details>');
  lines.push(`<summary>${data.totalSkills} skill${skillPlural} analyzed</summary>`, '');

  if (hasSkillStats) {
    lines.push(
      '| Skill | Findings | Duration | Cost |',
      '|-------|----------|----------|------|'
    );
    for (const skill of data.skillResults) {
      const duration = skill.durationMs !== undefined ? formatDuration(skill.durationMs) : '-';
      const costUSD = totalUsageCost(skill.usage, skill.auxiliaryUsage);
      const cost = costUSD !== undefined ? formatCost(costUSD) : '-';
      lines.push(`| ${skill.name} | ${skill.findingCount} | ${duration} | ${cost} |`);
    }
  } else {
    lines.push(
      '| Skill | Findings |',
      '|-------|----------|'
    );
    for (const skill of data.skillResults) {
      lines.push(`| ${skill.name} | ${skill.findingCount} |`);
    }
  }

  lines.push('', '</details>', '');

  lines.push(...renderStatsFooter(data.totalDurationMs, data.totalUsage, data.totalAuxiliaryUsage));

  return lines.join('\n');
}

/**
 * Aggregate severity counts from multiple reports.
 */
export function aggregateSeverityCounts(
  reports: SkillReport[]
): Record<Severity, number> {
  const counts: Record<Severity, number> = {
    high: 0,
    medium: 0,
    low: 0,
  };

  for (const report of reports) {
    for (const finding of report.findings) {
      counts[finding.severity]++;
    }
  }

  return counts;
}
