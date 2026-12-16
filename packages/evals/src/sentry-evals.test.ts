import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reportEvals } from './sentry-evals.js';

interface Request {
  url: string;
  body: Record<string, unknown>;
}

let root: string;
let requests: Request[];

function stubApi(respond?: (request: Request) => Response | undefined) {
  vi.stubGlobal('fetch', async (url: string, options: RequestInit) => {
    expect(options.headers).toMatchObject({ Authorization: 'Bearer evk_test' });
    expect(options.redirect).toBe('error');
    const request = { url, body: JSON.parse(String(options.body)) };
    requests.push(request);
    const runs = requests.filter((item) => item.url.endsWith('/api/runs')).length;
    return (
      respond?.(request) ??
      Response.json(
        url.endsWith('/api/runs')
          ? {
              id: `run-${runs}`,
              url: `https://evals.sentry.dev/run/run-${runs}`,
              scenarios: [],
            }
          : { id: url.split('/')[5], reported: 1, total: 1 }
      )
    );
  });
}

async function reportFile(name: string, assertions: Record<string, unknown>[]) {
  const file = path.join(root, name);
  await writeFile(
    file,
    JSON.stringify({
      startTime: 1700000000000,
      testResults: [
        {
          name: '/home/runner/work/warden/warden/packages/evals/src/code-review.eval.ts',
          status: assertions.every((assertion) => assertion['status'] === 'passed') ? 'passed' : 'failed',
          message: '',
          assertionResults: assertions,
        },
      ],
    })
  );
  return file;
}

const passed = {
  fullName: 'code-review finds the bug',
  status: 'passed',
  duration: 1500,
  failureMessages: [],
  meta: {
    eval: {
      scores: [
        {
          name: 'WardenEvalJudge',
          score: 1,
          metadata: {
            rationale: 'All eval assertions passed.',
            unmatchedFindings: 2,
            precision: 1 / 3,
            matchedFindingTurns: [12, null, 34],
          },
        },
      ],
    },
    harness: {
      run: {
        output: { findings: [] },
        session: {
          messages: [
            { role: 'user', content: 'given' },
            { role: 'assistant', content: 'found' },
          ],
        },
        usage: {
          provider: 'openrouter',
          model: 'anthropic/claude-sonnet-4.6',
          inputTokens: 10,
          outputTokens: 5,
          totalTokens: 15,
          metadata: {
            costUsd: 0.02,
            cacheReadInputTokens: 3,
            cacheCreationInputTokens: 1,
          },
        },
        errors: [],
        artifacts: { conversationId: 'conv-1', metadata: { tier: 'must_have' } },
        traces: [
          {
            spans: [
              { kind: 'agent', durationMs: 4000 },
              { kind: 'model', durationMs: 1500 },
              { kind: 'tool', durationMs: 20 },
              { kind: 'model', durationMs: 1000 },
            ],
          },
        ],
      },
    },
  },
};

const missed = {
  fullName: 'code-review misses the bug',
  status: 'failed',
  failureMessages: ['Score: 0.00 below threshold: 1.00'],
  meta: {
    eval: {
      scores: [
        {
          name: 'WardenEvalJudge',
          score: 0,
          metadata: { rationale: 'Missed the bug.' },
        },
      ],
    },
    harness: {
      run: {
        output: { findings: [] },
        session: { messages: [] },
        usage: {},
        errors: [],
      },
    },
  },
};

const crashed = {
  fullName: 'code-review cannot run',
  status: 'failed',
  failureMessages: ['WardenAuthenticationError: Authentication failed'],
  meta: {
    harness: {
      run: {
        session: { messages: [] },
        usage: {},
        errors: [
          {
            type: 'WardenAuthenticationError',
            message: 'Authentication failed',
          },
        ],
      },
    },
  },
};

async function pullRequestEnv(): Promise<Record<string, string>> {
  const event = path.join(root, 'event.json');
  await writeFile(
    event,
    JSON.stringify({
      pull_request: {
        number: 42,
        html_url: 'https://github.com/getsentry/warden/pull/42',
        user: { login: 'author' },
        head: { sha: 'head-sha', ref: 'feature' },
        base: { sha: 'base-sha' },
      },
    })
  );
  return {
    SENTRY_EVALS_API_KEY: 'evk_test',
    GITHUB_ACTIONS: 'true',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: event,
    GITHUB_REPOSITORY: 'getsentry/warden',
    GITHUB_SHA: 'merge-sha',
    GITHUB_ACTOR: 'developer',
    GITHUB_RUN_ID: '123',
    GITHUB_RUN_ATTEMPT: '2',
  };
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'sentry-evals-'));
  requests = [];
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

describe('reportEvals', () => {
  it('uploads one run with scores, usage, errors, and PR metadata', async () => {
    const file = await reportFile('results.json', [passed, missed, crashed]);
    const summary = path.join(root, 'summary.md');
    stubApi();

    const url = await reportEvals('warden', [file], {
      ...(await pullRequestEnv()),
      GITHUB_STEP_SUMMARY: summary,
      WARDEN_EVAL_PLUGINS: 'off',
    });

    expect(url).toBe('https://evals.sentry.dev/run/run-1');
    expect(await readFile(summary, 'utf8')).toContain('[warden](https://evals.sentry.dev/run/run-1)');
    expect(requests.map(({ url }) => url.replace('https://evals.sentry.dev', ''))).toEqual([
      '/api/runs',
      '/api/runs/run-1/cases',
      '/api/runs/run-1/cases',
      '/api/runs/run-1/cases',
    ]);
    const run = requests[0]?.body;
    expect(run).toMatchObject({
      dataset: 'warden',
      name: 'warden / 123 / attempt 2',
      created_at: '2023-11-14T22:13:20.000Z',
      source: {
        trigger: 'pull_request',
        branch: 'feature',
        sha: 'head-sha',
        base_sha: 'base-sha',
        pr_number: 42,
        commit_url: 'https://github.com/getsentry/warden/commit/head-sha',
      },
      metadata: { plugins: 'off' },
    });
    expect(run?.['scenarios']).toEqual([
      { name: 'src/code-review.eval.ts > code-review finds the bug' },
      { name: 'src/code-review.eval.ts > code-review misses the bug' },
      { name: 'src/code-review.eval.ts > code-review cannot run' },
    ]);

    const [found, wrong, error] = requests
      .slice(1)
      .map(({ body }) => (body['scenarios'] as Record<string, unknown>[])[0]);
    expect(found).toMatchObject({
      status: 'passed',
      input: [{ role: 'user', content: 'given' }],
      scores: [
        {
          name: 'WardenEvalJudge',
          score: 1,
          label: null,
          explanation: 'All eval assertions passed.',
        },
        { name: 'WardenEvalJudge.precision', score: 1 / 3 },
      ],
      attributes: { tier: 'must_have', unmatched_findings: 2, matched_finding_turns: 34 },
      duration_seconds: 1.5,
      conversation_id: 'conv-1',
      otel_metrics: {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
        cost_usd: 0.02,
        cache_read_tokens: 3,
        llm_calls: 2,
        llm_duration_seconds: 2.5,
        tool_calls: 1,
      },
    });
    expect(wrong).toMatchObject({
      status: 'failed',
      attributes: { unmatched_findings: null, matched_finding_turns: null },
      conversation_id: null,
      error: 'Score: 0.00 below threshold: 1.00',
    });
    expect(error).toMatchObject({ status: 'error', input: [] });
  });

  it('uploads a scheduled run outside a pull request', async () => {
    const file = await reportFile('results.json', [passed]);
    stubApi();

    await reportEvals('warden-security-corpus', [file], {
      SENTRY_EVALS_API_KEY: 'evk_test',
    });

    expect(requests.map(({ url }) => url)).toEqual([
      'https://evals.sentry.dev/api/runs',
      'https://evals.sentry.dev/api/runs/run-1/cases',
    ]);
    expect(requests[0]?.body).toMatchObject({
      dataset: 'warden-security-corpus',
      source: { trigger: 'local' },
    });
  });

  it('uploads a security corpus miss as failed, even though its test passed', async () => {
    const miss = {
      ...passed,
      fullName: 'security-review/sentry-vuln-001',
      meta: { ...passed.meta, eval: { scores: [{ name: 'WardenEvalJudge', score: 0, metadata: { rationale: 'Missed.' } }] } },
    };
    const file = await reportFile('results.json', [passed, miss]);
    stubApi();

    await reportEvals('warden-security-corpus', [file], { SENTRY_EVALS_API_KEY: 'evk_test' });

    const statuses = requests
      .filter(({ url }) => url.endsWith('/cases'))
      .map(({ body }) => (body['scenarios'] as { status: string }[])[0]?.status);
    expect(statuses).toEqual(['passed', 'failed']);
  });

  it('does not contact the API without a key', async () => {
    stubApi();

    await reportEvals('warden', ['missing.json'], {});

    expect(requests).toHaveLength(0);
  });

  it('surfaces an upload failure without printing the server body', async () => {
    const file = await reportFile('results.json', [passed]);
    stubApi((request) =>
      request.url.endsWith('/cases') ? new Response('sensitive server content', { status: 503 }) : undefined
    );

    await expect(reportEvals('warden', [file], { SENTRY_EVALS_API_KEY: 'evk_test' })).rejects.toThrow(
      'Sentry Evals POST /api/runs/run-1/cases failed (HTTP 503)'
    );
  });
});
