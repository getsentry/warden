// Uploads completed Vitest eval reports to Sentry Evals (evals.sentry.dev).
// CI runs this file directly with Node, so it uses only Node built-ins and
// erasable TypeScript syntax.
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const API_URL = 'https://evals.sentry.dev';
const DATASETS = ['warden', 'warden-security-corpus', 'warden-code-review-corpus'];

type Env = Record<string, string | undefined>;
type Json = Record<string, unknown>;

interface Message {
  role: string;
  content: unknown;
}

interface Trace {
  spans?: { kind?: string; durationMs?: number }[];
}

interface Assertion {
  fullName?: string;
  status: string;
  duration?: number | null;
  failureMessages: string[];
  meta?: {
    eval?: {
      scores?: { name?: string; score?: number | null; metadata?: Json }[];
      output?: unknown;
    };
    harness?: {
      run?: {
        output?: unknown;
        session?: { messages?: Message[] };
        usage?: {
          provider?: string;
          model?: string;
          inputTokens?: number;
          outputTokens?: number;
          totalTokens?: number;
          metadata?: Json;
        };
        errors?: { message?: string }[];
        artifacts?: { conversationId?: string; metadata?: Record<string, string | number | boolean> };
        traces?: Trace[];
      };
    };
  };
}

interface VitestReport {
  startTime: number;
  testResults: {
    name: string;
    status: string;
    message?: string;
    assertionResults: Assertion[];
  }[];
}

interface Scenario {
  name: string;
  status: string;
  [key: string]: unknown;
}

function scenarioFile(filename: string): string {
  const normalized = filename.replaceAll('\\', '/');
  const marker = '/packages/evals/';
  const index = normalized.lastIndexOf(marker);
  if (index === -1) {
    throw new Error(`Expected an eval file inside packages/evals: ${filename}`);
  }
  return normalized.slice(index + marker.length);
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

/**
 * Findings that matched no expected bug across the case's judges, or null when
 * no judge counted them.
 */
function unmatchedFindingCount(scores: { metadata?: Json }[] | undefined): number | null {
  const counts = (scores ?? [])
    .map((score) => score.metadata?.['unmatchedFindings'])
    .filter((count): count is number => typeof count === 'number');
  return counts.length > 0 ? counts.reduce((sum, count) => sum + count, 0) : null;
}

/**
 * Most agent turns spent on a hunk behind a finding that met an expected bug,
 * or null when no matched finding has a turn count.
 */
function maxMatchedFindingTurns(scores: { metadata?: Json }[] | undefined): number | null {
  const turns = (scores ?? [])
    .flatMap((score) => score.metadata?.['matchedFindingTurns'])
    .filter((count): count is number => typeof count === 'number');
  return turns.length > 0 ? Math.max(...turns) : null;
}

/** Count model and tool spans in a case's recorded traces. Omit them when nothing was traced. */
function traceMetrics(traces: Trace[] | undefined): Record<string, number> {
  const spans = (traces ?? []).flatMap((trace) => trace.spans ?? []);
  const models = spans.filter((span) => span.kind === 'model');
  if (models.length === 0) return {};
  return {
    llm_calls: models.length,
    llm_duration_seconds: models.reduce((total, span) => total + (span.durationMs ?? 0), 0) / 1000,
    tool_calls: spans.filter((span) => span.kind === 'tool').length,
  };
}

/** Map one Vitest assertion and its vitest-evals metadata to a Sentry Evals case. */
function scenarioResult(file: string, assertion: Assertion): Scenario {
  const run = assertion.meta?.harness?.run;
  const evaluation = assertion.meta?.eval;
  const usage = run?.usage;
  const harnessErrors = run?.errors ?? [];
  const unfinished = assertion.status === 'pending';
  const messages = run?.session?.messages ?? [];
  // Judges score 0 or 1. The corpus benches report misses as passing tests
  // (judgeThreshold: null), so a score below 1 is the failure, not the status.
  const judgeFailed = (evaluation?.scores ?? []).some((score) => typeof score.score === 'number' && score.score < 1);
  return {
    name: `${file} > ${assertion.fullName}`,
    // A harness error means the case could not run. A wrong result fails a judge.
    status: unfinished || harnessErrors.length > 0 ? 'error' : judgeFailed ? 'failed' : assertion.status,
    input: run ? messages.filter((message) => message.role === 'user') : null,
    output: run
      ? {
          result: run.output ?? evaluation?.output ?? null,
          session: { messages },
        }
      : (evaluation?.output ?? null),
    error:
      [
        ...assertion.failureMessages,
        ...harnessErrors.map((error) => error.message),
        ...(unfinished ? ['Test did not finish before Vitest wrote the report'] : []),
      ]
        .filter(Boolean)
        .join('\n') || null,
    scores: (evaluation?.scores ?? []).flatMap((score, index) => {
      const name = score.name ?? `judge-${index + 1}`;
      const precision = score.metadata?.['precision'];
      return [
        {
          name,
          score: score.score ?? null,
          label: optionalString(score.metadata?.['label']),
          explanation: optionalString(score.metadata?.['rationale']),
        },
        // A separate score, so Sentry Evals averages and compares it per run.
        // It is not a pass rule: status above reads only the judge scores.
        ...(typeof precision === 'number' ? [{ name: `${name}.precision`, score: precision }] : []),
      ];
    }),
    attributes: {
      ...run?.artifacts?.metadata,
      file,
      test: assertion.fullName,
      model: usage?.model,
      provider: usage?.provider,
      unmatched_findings: unmatchedFindingCount(evaluation?.scores),
      matched_finding_turns: maxMatchedFindingTurns(evaluation?.scores),
    },
    duration_seconds: (assertion.duration ?? 0) / 1000,
    otel_metrics: usage?.model
      ? {
          input_tokens: usage.inputTokens,
          output_tokens: usage.outputTokens,
          total_tokens: usage.totalTokens,
          cache_read_tokens: usage.metadata?.['cacheReadInputTokens'],
          cache_write_tokens: usage.metadata?.['cacheCreationInputTokens'],
          cost_usd: usage.metadata?.['costUsd'],
          ...traceMetrics(run?.traces),
        }
      : null,
    conversation_id: run?.artifacts?.conversationId ?? null,
  };
}

/** Exclude intentional skips. Report file setup failures as separate errors. */
export function scenariosFromReport(report: VitestReport): Scenario[] {
  if (!Array.isArray(report.testResults)) {
    throw new Error('Expected a Vitest JSON report with testResults');
  }
  return report.testResults.flatMap((result) => {
    const file = scenarioFile(result.name);
    const scenarios = result.assertionResults.flatMap((assertion) => {
      if (['skipped', 'todo', 'disabled'].includes(assertion.status)) return [];
      if (!['passed', 'failed', 'pending'].includes(assertion.status) || !assertion.fullName) {
        throw new Error(`Invalid assertion in ${file}`);
      }
      return [scenarioResult(file, assertion)];
    });
    if (result.status === 'failed' && (result.message || !scenarios.some(({ status }) => status !== 'passed'))) {
      scenarios.push({
        name: `${file} > [file error]`,
        status: 'error',
        input: null,
        error: result.message || 'Vitest reported a file or suite failure without a test error',
        attributes: { file },
      });
    }
    return scenarios;
  });
}

/** Use PR head metadata instead of the merge commit that Actions checks out. */
async function sourceFromEnvironment(env: Env) {
  const event = env['GITHUB_EVENT_PATH'] ? JSON.parse(await readFile(env['GITHUB_EVENT_PATH'], 'utf8')) : {};
  const pr = event.pull_request;
  const repo = env['GITHUB_REPOSITORY']
    ? `${env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${env['GITHUB_REPOSITORY']}`
    : null;
  const sha: string | null = pr?.head.sha ?? env['GITHUB_SHA'] ?? null;
  return {
    trigger: env['GITHUB_ACTIONS'] === 'true' ? env['GITHUB_EVENT_NAME'] : 'local',
    actor: env['GITHUB_ACTOR'] ?? null,
    branch: pr?.head.ref ?? env['GITHUB_REF_NAME'] ?? null,
    sha,
    base_sha: (pr?.base.sha as string | undefined) ?? null,
    pr_number: (pr?.number as number | undefined) ?? null,
    pr_url: pr?.html_url ?? null,
    pr_author: pr?.user?.login ?? null,
    commit_url: repo && sha ? `${repo}/commit/${sha}` : null,
    run_url:
      repo && env['GITHUB_RUN_ID']
        ? `${repo}/actions/runs/${env['GITHUB_RUN_ID']}/attempts/${env['GITHUB_RUN_ATTEMPT'] ?? '1'}`
        : null,
  };
}

/** Bound network waits and never retry creation: the API has no idempotency key. */
async function post(endpoint: string, body: unknown, apiKey: string): Promise<Json> {
  const response = await fetch(`${API_URL}${endpoint}`, {
    method: 'POST',
    redirect: 'error',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    // Server bodies can echo credentials or result content, so do not print them.
    throw new Error(`Sentry Evals POST ${endpoint} failed (HTTP ${response.status})`);
  }
  return (await response.json()) as Json;
}

/**
 * Publish one dataset from its Vitest JSON reports as one run. Without an API
 * key, nothing is uploaded.
 */
export async function reportEvals(
  dataset: string,
  files: string[],
  env: Env = process.env
): Promise<string | undefined> {
  if (!DATASETS.includes(dataset) || files.length === 0) {
    throw new Error(`Usage: sentry-evals.ts <${DATASETS.join('|')}> <results.json>...`);
  }
  const apiKey = env['SENTRY_EVALS_API_KEY']?.trim();
  if (!apiKey) {
    console.log('Sentry Evals upload skipped: SENTRY_EVALS_API_KEY is not set.');
    return undefined;
  }

  const reports: VitestReport[] = await Promise.all(
    files.map(async (file) => JSON.parse(await readFile(file, 'utf8')))
  );
  const scenarios = reports.flatMap(scenariosFromReport);
  if (scenarios.length === 0) throw new Error('No completed eval scenarios to upload');
  if (new Set(scenarios.map(({ name }) => name)).size !== scenarios.length) {
    throw new Error('Duplicate scenario names: refusing to overwrite eval results');
  }
  const attempt = env['GITHUB_RUN_ID']
    ? `${env['GITHUB_RUN_ID']} / attempt ${env['GITHUB_RUN_ATTEMPT'] ?? '1'}`
    : 'local';
  const created = await post(
    '/api/runs',
    {
      dataset,
      name: `${dataset} / ${attempt}`,
      created_at: new Date(Math.min(...reports.map((report) => report.startTime))).toISOString(),
      source: await sourceFromEnvironment(env),
      metadata: {
        repository: env['GITHUB_REPOSITORY'] ?? null,
        result_files: files.length,
        // Same variable the suite reads; Node runs this file without workspace packages.
        plugins: env['WARDEN_EVAL_PLUGINS']?.trim() || 'on',
      },
      scenarios: scenarios.map(({ name }) => ({ name })),
    },
    apiKey
  );
  const id = created['id'];
  if (typeof id !== 'string' || !id) throw new Error('Sentry Evals returned no run id');
  const url = `${API_URL}/run/${encodeURIComponent(id)}`;
  console.log(`Sentry Evals run: ${url}`);
  if (env['GITHUB_STEP_SUMMARY']) {
    await appendFile(env['GITHUB_STEP_SUMMARY'], `\nSentry Evals: [${dataset}](${url})\n`);
  }

  // One case per request bounds transcript payloads and keeps partial progress
  // if an upload fails. Running this again creates a new run.
  for (const scenario of scenarios) {
    const result = await post(
      `/api/runs/${encodeURIComponent(id)}/cases`,
      { run_id: id, scenarios: [scenario] },
      apiKey
    );
    if (result['id'] !== id || result['reported'] !== 1 || result['total'] !== 1) {
      throw new Error(`Sentry Evals did not accept case: ${scenario.name}`);
    }
  }
  console.log(`Uploaded ${scenarios.length} cases to ${url}`);
  return url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await reportEvals(process.argv[2] ?? '', process.argv.slice(3));
}
