/**
 * Trigger Executor
 *
 * Executes a single trigger. GitHub check writes are optional and must be
 * injected by legacy run mode; split analyze mode omits that capability.
 * Extracted from main.ts to enable isolated testing and clearer dependencies.
 */

import { Sentry } from '../../sentry.js';
import { ActionFailedError } from '../workflow/base.js';
import type { ResolvedTrigger } from '../../config/loader.js';
import type {
  EventContext,
  SkillReport,
  SeverityThreshold,
  ConfidenceThreshold,
  IncrementalReview,
  PullRequestContext,
} from '../../types/index.js';
import type { RenderResult } from '../../output/types.js';
import type { OutputMode } from '../../cli/output/tty.js';
import { resolveSkillAsync } from '../../skills/loader.js';
import { loadPlugin, pluginReviewerTask, pluginSkillIdentity } from '../../plugins/loader.js';
import { filterContextByPaths } from '../../triggers/matcher.js';
import { runSkillTask, createDefaultCallbacks } from '../../cli/output/tasks.js';
import type { SkillTaskOptions } from '../../cli/output/tasks.js';
import { renderSkillReport } from '../../output/renderer.js';
import { logGroup, logGroupEnd } from '../workflow/base.js';
import type { AnalysisSlicingConfig } from '../../sdk/types.js';
import type { FindingProcessingEvent } from '../../sdk/types.js';
import { SkillRunnerError } from '../../sdk/errors.js';
import type { AsyncWorkQueue } from '../../utils/index.js';
import { Verbosity } from '../../cli/output/verbosity.js';
import type { ProviderFailureCircuitBreaker } from '../../sdk/circuit-breaker.js';
import { assertValidPiModelSelectors } from '../../sdk/runtimes/model-selectors.js';
import { isWardenOffline } from '../../sdk/offline.js';
import { captureActionTriggerError } from '../error-reporting.js';
import type { SkillDefinition } from '../../config/schema.js';
import type { SkipHunks } from '../../sdk/types.js';
import { hasPushScopedGate } from '../../sdk/integrity-gate.js';
import {
  gateCoveredEverything,
  gateScopeMarker,
  incompleteReason,
  incrementalExternalId,
  isTrustableApp,
  logIncremental,
  planIncrementalReview,
  FULL_REVIEW_LABEL,
  uncoveredFiles,
  type IncompleteReason,
  type GateScopeSource,
  type IncrementalBaselineSource,
  type IncrementalPolicy,
} from '../incremental.js';

/** Log-mode output for CI: no TTY, no color. */
const CI_OUTPUT_MODE: OutputMode = { isTTY: false, supportsColor: false, columns: 120 };

function toAnalysisSlicingConfig(
  slicing: ResolvedTrigger['slicing']
): AnalysisSlicingConfig | undefined {
  if (!slicing) {
    return undefined;
  }

  const analysisSlicing: AnalysisSlicingConfig = {};
  if (slicing.filePatterns) {
    analysisSlicing.filePatterns = slicing.filePatterns;
  }
  if (slicing.coalesce) {
    analysisSlicing.coalesce = slicing.coalesce;
  }

  return analysisSlicing.filePatterns || analysisSlicing.coalesce
    ? analysisSlicing
    : undefined;
}

// -----------------------------------------------------------------------------
// Types
// -----------------------------------------------------------------------------

/**
 * Optional check lifecycle for trigger execution.
 */
export interface TriggerCheckRun {
  url?: string;
  checkRunId?: number;
  complete(report: SkillReport, options: TriggerCheckCompleteOptions): Promise<void>;
  fail(error: unknown): Promise<void>;
}

/**
 * Reporting policy applied when completing a trigger check.
 */
export interface TriggerCheckCompleteOptions {
  failOn?: SeverityThreshold;
  reportOn?: SeverityThreshold;
  minConfidence?: ConfidenceThreshold;
  failCheck?: boolean;
}

/**
 * Optional context-bound check capability. Omit for analyze mode.
 */
export interface TriggerCheckReporter {
  start(skillName: string): Promise<TriggerCheckRun>;
}

/**
 * Dependencies required for trigger execution.
 * Making these explicit enables testing with mock implementations.
 */
export interface TriggerExecutorDeps {
  context: EventContext;
  anthropicApiKey: string;
  claudePath?: string;
  /** Global fail-on from action inputs (trigger-specific takes precedence) */
  globalFailOn?: SeverityThreshold;
  /** Global report-on from action inputs (trigger-specific takes precedence) */
  globalReportOn?: SeverityThreshold;
  /** Global max-findings from action inputs (trigger-specific takes precedence) */
  globalMaxFindings: number;
  /** Global request-changes from action inputs (trigger-specific takes precedence) */
  globalRequestChanges?: boolean;
  /** Global fail-check from action inputs (trigger-specific takes precedence) */
  globalFailCheck?: boolean;
  /** Global queue for limiting concurrent hunk analyses across triggers. */
  analysisQueue?: AsyncWorkQueue;
  /** Shared controller for stopping the whole action run */
  abortController?: AbortController;
  /** Shared circuit breaker for auth/provider failures */
  circuitBreaker?: ProviderFailureCircuitBreaker;
  /** Optional context-bound check writer. Omit for analyze mode. */
  checks?: TriggerCheckReporter;
  /** Lower-authority repository memory recalled once for the Action run. */
  historicalEvidence?: string;
  /** Baseline lookup for triggers with `incremental` on. Omit to review the full PR. */
  incremental?: IncrementalBaselineSource;
  /**
   * Last-covered lookup for skills with a push-scoped gate. Omit to scope the
   * gate to the triggering push only.
   */
  gateScope?: GateScopeSource;
}

/**
 * Result from executing a single trigger.
 */
export interface TriggerResult {
  triggerId?: string;
  skillExecutionId?: string;
  triggerName: string;
  skillName: string;
  report?: SkillReport;
  renderResult?: RenderResult;
  failOn?: SeverityThreshold;
  reportOn?: SeverityThreshold;
  minConfidence?: ConfidenceThreshold;
  reportOnSuccess?: boolean;
  requestChanges?: boolean;
  failCheck?: boolean;
  checkRunUrl?: string;
  checkRunId?: number;
  maxFindings?: number;
  auxiliaryModel?: string;
  synthesisModel?: string;
  error?: unknown;
  /** Verification/merge events captured during post-processing, for provenance export. */
  findingProcessingEvents?: FindingProcessingEvent[];
  /**
   * The review event actually posted to GitHub by `postTriggerReview`, set
   * only when posting succeeds. Distinct from `renderResult.review.event`,
   * which reflects pre-posting render intent and can diverge from what (if
   * anything) actually posted — the gate can block the write, or posting can
   * fall back to checks-only after rendering already decided an event.
   */
  reviewEventPosted?: 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT';
}

// -----------------------------------------------------------------------------
// Executor
// -----------------------------------------------------------------------------

/**
 * Execute a single trigger and return results.
 *
 * Handles:
 * - Running the skill via Claude Code SDK
 * - Rendering results for GitHub review
 * - Creating/updating GitHub check runs only when a check reporter is provided
 */
export async function executeTrigger(
  trigger: ResolvedTrigger,
  deps: TriggerExecutorDeps
): Promise<TriggerResult> {
  return Sentry.startSpan(
    { op: 'trigger.execute', name: `execute ${trigger.name}` },
    async (span) => {
      span.setAttribute('gen_ai.agent.name', trigger.skill);
      span.setAttribute('warden.trigger.name', trigger.name);
      const { context, anthropicApiKey, claudePath } = deps;

      logGroup(`Running trigger: ${trigger.name} (skill: ${trigger.skill})`);

      // Create skill check (only for PRs)
      let skillCheck: TriggerCheckRun | undefined;
      let skillCheckUrl: string | undefined;
      let skillCheckRunId: number | undefined;
      if (deps.checks && context.pullRequest) {
        try {
          skillCheck = await deps.checks.start(trigger.skill);
          skillCheckUrl = skillCheck.url;
          skillCheckRunId = skillCheck.checkRunId;
        } catch (error) {
          console.error(`::warning::Failed to create skill check for ${trigger.skill}: ${error}`);
        }
      }

      const failOn = trigger.failOn ?? deps.globalFailOn;
      const reportOn = trigger.reportOn ?? deps.globalReportOn;
      const minConfidence = trigger.minConfidence ?? 'medium';
      const requestChanges = trigger.requestChanges ?? deps.globalRequestChanges;
      const failCheck = trigger.failCheck ?? deps.globalFailCheck;
      const maxFindings = trigger.maxFindings ?? deps.globalMaxFindings;
      const skillRoot = trigger.useBuiltinSkill ? undefined : (trigger.skillRoot ?? context.repoPath);
      // Resolved at most once: incremental review and gate scoping both need the
      // skill before the run, and a resolution error must surface from the run.
      let resolvedSkill: Promise<SkillDefinition> | undefined;
      const resolveSkill = () => (resolvedSkill ??= trigger.plugin
        ? loadPlugin(trigger.skill, trigger.plugin, { repoPath: context.repoPath })
          .then(({ plugin }) => {
            // Without its root the plugin's skills cannot be hashed, so the
            // fingerprint would miss their edits. Failing here turns
            // incremental review and gate scoping off for this run.
            if (!plugin.root) throw new Error(`cannot fingerprint plugin ${trigger.plugin?.package}: its package root was not found`);
            return pluginSkillIdentity(trigger.skill, plugin.root);
          })
        : resolveSkillAsync(trigger.skill, skillRoot, {
          remote: trigger.remote,
          offline: isWardenOffline(),
        }));
      const triggerContext = filterContextByPaths(context, trigger.filters);
      const policy: IncrementalPolicy = { failOn, reportOn, minConfidence, failCheck, requestChanges, maxFindings };

      try {
        assertValidPiModelSelectors([trigger]);

        const incremental = deps.incremental && trigger.incremental
          ? await prepareIncrementalReview(deps.incremental, trigger, triggerContext, resolveSkill, policy)
          : undefined;
        const gateScope = deps.gateScope
          ? await prepareGateScope(deps.gateScope, trigger, triggerContext, resolveSkill, policy)
          : undefined;

        const taskOptions: SkillTaskOptions = {
          name: trigger.name,
          displayName: trigger.skill,
          triggerName: trigger.name,
          failOn,
          resolveSkill,
          context: gateScope?.context ?? triggerContext,
          runnerOptions: {
            apiKey: anthropicApiKey,
            model: trigger.model,
            runtime: trigger.runtime,
            effort: trigger.effort,
            maxOutputTokens: trigger.maxOutputTokens,
            turnTimeoutMs: trigger.turnTimeoutMs,
            auxiliaryModel: trigger.auxiliaryModel,
            auxiliaryEffort: trigger.auxiliaryEffort,
            synthesisModel: trigger.synthesisModel,
            maxTurns: trigger.maxTurns,
            batchDelayMs: trigger.batchDelayMs,
            maxContextFiles: trigger.maxContextFiles,
            ignore: trigger.ignore,
            scan: trigger.scan,
            slicing: toAnalysisSlicingConfig(trigger.slicing),
            pathToClaudeCodeExecutable: claudePath,
            auxiliaryMaxRetries: trigger.auxiliaryMaxRetries,
            verifyFindings: trigger.verifyFindings,
            abortController: deps.abortController,
            circuitBreaker: deps.circuitBreaker,
            historicalEvidence: deps.historicalEvidence,
            skipHunks: incremental?.skipHunks,
          },
          ...(trigger.plugin && {
            reviewer: pluginReviewerTask({ ...trigger, plugin: trigger.plugin }, { repoPath: context.repoPath }),
          }),
        };

        const defaultCallbacks = createDefaultCallbacks([taskOptions], CI_OUTPUT_MODE, Verbosity.Normal);
        const findingProcessingEvents: FindingProcessingEvent[] = [];
        const callbacks = {
          ...defaultCallbacks,
          onFindingProcessing: (skillName: string, event: FindingProcessingEvent) => {
            findingProcessingEvents.push(event);
            defaultCallbacks.onFindingProcessing?.(skillName, event);
          },
        };
        const result = await runSkillTask(taskOptions, callbacks, deps.analysisQueue);
        const report = result.report;

        if (!report) {
          throw result.error ?? new Error('Skill task returned no report');
        }
        // runSkillTask now synthesizes a report even on failure so the CLI
        // can log it as JSONL. The action's fail-check path still expects a
        // thrown error, so re-throw when the report carries one. Preserve
        // the ErrorCode in the fallback so Sentry / failSkillCheck see a
        // typed error.
        if (report.error) {
          throw (
            result.error ??
            new SkillRunnerError(report.error.message, {
              code: report.error.code,
              hunkFailures: report.hunkFailures,
            })
          );
        }

        // A shared abort (circuit breaker or sibling failure) drops queued hunks
        // without recording them as failed, so an aborted run is never a baseline.
        const aborted = deps.abortController?.signal.aborted ?? false;
        if (incremental) {
          // A partial run can still be a baseline that leaves out the files it
          // missed. Push-scoped gates also read the baseline as full coverage,
          // so their runs must cover everything.
          const uncovered = aborted || gateScope ? undefined : uncoveredFiles(report);
          const reason: IncompleteReason | undefined = aborted
            ? { code: 'run_stopped', message: 'the run was stopped early' }
            : uncovered ? undefined : incompleteReason(report);
          report.incremental = {
            ...incremental.review,
            complete: reason === undefined,
            ...(reason && { incompleteReason: reason.code }),
            ...(uncovered?.length && { uncoveredFiles: uncovered }),
          };
          // stdout: workflow commands, not Sentry logs. Report mode logs the final outcome.
          if (reason) {
            console.log(`::notice::${trigger.name}: not recorded for the next push because ${reason.message}. The next push reviews these hunks again`);
          } else if (uncovered?.length) {
            console.log(`::notice::${trigger.name}: ${uncovered.length} file(s) were not fully reviewed. The next push reviews them again`);
          }
        }
        if (gateScope?.marker) {
          report.gateScope = { marker: gateScope.marker, complete: !aborted && gateCoveredEverything(report) };
        } else if (!(trigger.incrementalApp && isTrustableApp(trigger.incrementalApp)) && report.hunkGate?.pushScoped) {
          console.error(
            `::notice::${trigger.name} only checked hunks from this push. Set defaults.incrementalApp to a GitHub App that only Warden uses so it also covers pushes whose runs were skipped, cancelled, or failed`
          );
        }

        console.log(`Found ${report.findings.length} findings`);

        // Update skill check with results
        if (skillCheck && context.pullRequest) {
          try {
            await skillCheck.complete(report, {
              failOn,
              reportOn,
              minConfidence,
              failCheck,
            });
          } catch (error) {
            console.error(`::warning::Failed to update skill check for ${trigger.skill}: ${error}`);
          }
        }

        const renderResult =
          reportOn !== 'off'
            ? renderSkillReport(report, {
                maxFindings,
                reportOn,
                minConfidence,
                failOn,
                requestChanges,
                checkRunUrl: skillCheckUrl,
                totalFindings: report.findings.length,
              })
            : undefined;

        logGroupEnd();
        return {
          triggerId: trigger.id,
          skillExecutionId: trigger.skillExecutionId,
          triggerName: trigger.name,
          skillName: trigger.skill,
          report,
          renderResult,
          failOn,
          reportOn,
          minConfidence,
          reportOnSuccess: trigger.reportOnSuccess,
          requestChanges,
          failCheck,
          checkRunUrl: skillCheckUrl,
          checkRunId: skillCheckRunId,
          maxFindings,
          auxiliaryModel: trigger.auxiliaryModel,
          synthesisModel: trigger.synthesisModel,
          findingProcessingEvents,
        };
      } catch (error) {
        if (error instanceof ActionFailedError) throw error;
        captureActionTriggerError(error, {
          triggerName: trigger.name,
          skillName: trigger.skill,
        });

        // Mark skill check as failed
        if (skillCheck && context.pullRequest) {
          try {
            await skillCheck.fail(error);
          } catch (checkError) {
            console.error(`::warning::Failed to mark skill check as failed: ${checkError}`);
          }
        }

        console.error(`::warning::Trigger ${trigger.name} failed: ${error}`);
        logGroupEnd();
        return {
          triggerId: trigger.id,
          skillExecutionId: trigger.skillExecutionId,
          triggerName: trigger.name,
          skillName: trigger.skill,
          error,
        };
      }
    },
  );
}

interface PreparedIncrementalReview {
  skipHunks: SkipHunks;
  review: Omit<IncrementalReview, 'complete'>;
}

interface PreparedGateScope {
  /** Recorded on the check so later runs can find it. Unset when the skill could not be fingerprinted. */
  marker?: string;
  /** Trigger context with `pullRequest.push` set to the changes since the last covered run. */
  context: EventContext;
}

function withPush(context: EventContext, push: PullRequestContext['push']): EventContext {
  return context.pullRequest ? { ...context, pullRequest: { ...context.pullRequest, push } } : context;
}

/**
 * Scope a push-scoped gate to every change since the last run that covered the
 * PR, so pushes whose runs were skipped, cancelled, or failed still reach the
 * gate. Only checks from `incrementalApp` count. With no trusted app, no
 * matching gate, or an unresolvable skill, returns undefined and the gate
 * keeps the triggering push. With no covered run, or changes that cannot be
 * compared, the gate sees the full PR.
 */
async function prepareGateScope(
  source: GateScopeSource,
  trigger: ResolvedTrigger,
  context: EventContext,
  resolveSkill: () => Promise<SkillDefinition>,
  policy: IncrementalPolicy
): Promise<PreparedGateScope | undefined> {
  const pr = context.pullRequest;
  if (!pr || !trigger.incrementalApp || !isTrustableApp(trigger.incrementalApp)) return undefined;

  let skill: SkillDefinition;
  try {
    skill = await resolveSkill();
  } catch {
    return undefined;
  }
  if (!hasPushScopedGate(skill)) return undefined;

  let marker: string;
  try {
    marker = gateScopeMarker(trigger, skill, policy, pr);
  } catch (error) {
    console.log(`${trigger.name}: could not fingerprint the skill, gating the full PR: ${error instanceof Error ? error.message : String(error)}`);
    return { context: withPush(context, undefined) };
  }
  // Other actions already gate the full PR.
  if (context.action !== 'synchronize') return { marker, context };

  const coveredSha = await source.lastCoveredSha(marker, trigger.incrementalApp);
  if (!coveredSha) {
    console.log(`${trigger.name}: no earlier run covered this PR, gating the full PR`);
    return { marker, context: withPush(context, undefined) };
  }
  if (coveredSha === pr.push?.beforeSha) return { marker, context };

  const push = await source.changesSince(coveredSha);
  console.log(
    push
      ? `${trigger.name}: gating changes since ${coveredSha.slice(0, 7)}, the last run that covered this PR`
      : `${trigger.name}: could not compare against ${coveredSha.slice(0, 7)}, gating the full PR`
  );
  return { marker, context: withPush(context, push) };
}

/**
 * Resolve the skill early to fingerprint it, then match the PR diff against
 * the newest baseline. Returns undefined when the skill cannot be resolved so
 * the normal path reports the resolution error.
 */
/**
 * Why this run must review the whole PR even with incremental on: the PR was
 * just marked ready for review, or carries the full-review label.
 */
function fullReviewReason(context: EventContext): string | undefined {
  if (context.action === 'ready_for_review') return 'ready_for_review';
  if (context.pullRequest?.labels?.includes(FULL_REVIEW_LABEL)) return 'full_review_label';
  return undefined;
}

async function prepareIncrementalReview(
  source: IncrementalBaselineSource,
  trigger: ResolvedTrigger,
  context: EventContext,
  resolveSkill: () => Promise<SkillDefinition>,
  policy: IncrementalPolicy
): Promise<PreparedIncrementalReview | undefined> {
  if (!context.pullRequest) return undefined;
  const fields = { trigger: trigger.name, skill: trigger.skill };
  if (!trigger.incrementalApp) {
    console.error(
      `::warning::Incremental review for ${trigger.name} needs defaults.incrementalApp to know which checks to trust, reviewing the full PR`
    );
    logIncremental('off, defaults.incrementalApp is not set', { ...fields, outcome: 'disabled', reason: 'no_incremental_app' });
    return undefined;
  }
  if (!isTrustableApp(trigger.incrementalApp)) {
    console.error(
      `::warning::Incremental review for ${trigger.name} cannot trust checks from ${trigger.incrementalApp}, since any workflow on the PR can write them. Set defaults.incrementalApp to a GitHub App that only Warden uses. Reviewing the full PR`
    );
    logIncremental(`off, checks from ${trigger.incrementalApp} cannot be trusted`, {
      ...fields,
      outcome: 'disabled',
      reason: 'untrusted_incremental_app',
    });
    return undefined;
  }

  let skill: SkillDefinition;
  try {
    skill = await resolveSkill();
  } catch {
    logIncremental('off, the skill could not be resolved', { ...fields, outcome: 'disabled', reason: 'skill_unresolved' });
    return undefined;
  }

  let externalId: string;
  try {
    externalId = incrementalExternalId(trigger, skill, policy, context.pullRequest);
  } catch (error) {
    // A partial hash of the skill's files could match a baseline that read
    // different ones, so review in full and record nothing.
    const message = error instanceof Error ? error.message : String(error);
    logIncremental(`off, the skill could not be fingerprinted: ${message}`, {
      ...fields,
      outcome: 'disabled',
      reason: 'fingerprint_failed',
    });
    return undefined;
  }
  const fullReason = fullReviewReason(context);
  if (fullReason) {
    // Still recorded as a baseline, so the next push is incremental again.
    logIncremental(`full review requested (${fullReason}), reviewing the full PR`, {
      ...fields,
      outcome: 'no_baseline',
      reason: fullReason,
    });
    return { skipHunks: new Map(), review: { externalId, carriedRanges: [] } };
  }
  const lookup = await source.baselineFor(externalId, trigger.incrementalApp);
  const baseline = lookup.baseline;
  if (!baseline) {
    logIncremental(`no earlier baseline for this skill config (${lookup.reason}), reviewing the full PR`, {
      ...fields,
      outcome: 'no_baseline',
      reason: lookup.reason,
      lookupPath: lookup.stats?.path,
      githubCalls: lookup.stats?.githubCalls,
      diffSource: lookup.stats?.diffSource,
      fallbacks: lookup.stats?.fallbacks,
    });
    return { skipHunks: new Map(), review: { externalId, carriedRanges: [] } };
  }

  const plan = planIncrementalReview(context.pullRequest.files, baseline.reviewed);
  logIncremental(
    `${plan.carriedRanges.length} of ${plan.hunkCount} hunk(s) unchanged since ${baseline.sha.slice(0, 7)}`,
    {
      ...fields,
      outcome: 'matched',
      baselineSha: baseline.sha,
      hunkCount: plan.hunkCount,
      carriedHunkCount: plan.carriedRanges.length,
      lookupPath: lookup.stats?.path,
      githubCalls: lookup.stats?.githubCalls,
      diffSource: lookup.stats?.diffSource,
      fallbacks: lookup.stats?.fallbacks,
    }
  );
  return {
    skipHunks: plan.skipHunks,
    review: { externalId, baselineSha: baseline.sha, carriedRanges: plan.carriedRanges },
  };
}
