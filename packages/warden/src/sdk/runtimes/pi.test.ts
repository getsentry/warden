import { describe, it, expect, vi, beforeEach, beforeAll, afterAll } from 'vitest';
import { z } from 'zod';
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import { defineWardenPlugin } from '@sentry/warden-plugin-api';
import { piRuntime } from './pi.js';
import { runReviewer } from '../reviewer/run.js';
import { mergeCrossLocationFindings } from '../extract.js';
import { consolidateBatchFindings, deduplicateFindings, findingToExistingComment } from '../../output/dedup.js';
import { FindingSchema } from '../../types/index.js';
import dedupFixture from './__fixtures__/sentry-python-7780-dedup.json' with { type: 'json' };
import { createCheckoutFileTools } from './pi-file-tools.js';
import {
  configureWardenOffline,
  resetWardenOfflineForTests,
} from '../offline.js';
import { Sentry } from '../../sentry.js';
import { startTraceRecorder, withTraceRecorder } from '../../sentry-trace.js';
import type { EventContext, TraceSpan } from '../../types/index.js';

const piMocks = vi.hoisted(() => {
  const model: {
    id: string;
    provider: string;
    model: string;
    baseUrl?: string;
    headers?: Record<string, string>;
  } = {
    id: 'gpt-test',
    provider: 'openai',
    model: 'gpt-test',
  };
  const modelRuntime = {
    setRuntimeApiKey: vi.fn(),
    refresh: vi.fn(async (_options?: {
      providers?: string[];
      allowNetwork?: boolean;
      signal?: AbortSignal;
    }) => ({ aborted: false, errors: new Map() })),
    getModel: vi.fn((_provider: string, _modelId: string) => model),
    getModels: vi.fn(() => [model]),
  };
  const streamFunction = vi.fn();
  const steer = vi.fn();
  const session = {
    agent: { streamFunction, steer },
    sessionId: 'pi-session-1',
    subscribe: vi.fn((listener: (event: unknown) => void) => {
      piMocks.listeners.push(listener);
      return vi.fn();
    }),
    prompt: vi.fn(),
    abort: vi.fn(async () => undefined),
    dispose: vi.fn(),
  };
  const resourceLoader = {
    reload: vi.fn(async () => undefined),
  };
  const sessionManager = { kind: 'session-manager' };
  const settingsManager = { kind: 'settings-manager' };

  return {
    model,
    modelRuntime,
    session,
    resourceLoader,
    sessionManager,
    settingsManager,
    streamFunction,
    listeners: [] as ((event: unknown) => void)[],
    resourceLoaderOptions: [] as unknown[],
    customTools: [] as unknown[],
  };
});

vi.mock('@earendil-works/pi-ai', () => ({
  Type: {
    Unsafe: vi.fn((schema: unknown) => schema),
  },
}));

vi.mock('./pi-file-tools.js', () => ({
  createCheckoutFileTools: vi.fn((_cwd: string, toolNames: readonly string[]) =>
    toolNames.map((name) => ({ name }))),
}));

vi.mock('@earendil-works/pi-coding-agent', () => ({
  DefaultResourceLoader: vi.fn(function (options: unknown) {
    piMocks.resourceLoaderOptions.push(options);
    return piMocks.resourceLoader;
  }),
  ModelRuntime: {
    create: vi.fn(async () => piMocks.modelRuntime),
  },
  SessionManager: {
    inMemory: vi.fn(() => piMocks.sessionManager),
  },
  SettingsManager: {
    inMemory: vi.fn(() => piMocks.settingsManager),
  },
  createAgentSession: vi.fn(async (options: { customTools?: unknown[] }) => {
    piMocks.customTools = options.customTools ?? [];
    return {
      session: piMocks.session,
      extensionsResult: { extensions: [], diagnostics: [] },
    };
  }),
  defineTool: vi.fn((tool: unknown) => tool),
  getAgentDir: vi.fn(() => '/pi-agent'),
}));

beforeAll(() => {
  Sentry.init({
    dsn: 'https://public@example.com/1',
    tracesSampleRate: 1,
    transport: () => ({
      send: vi.fn(async () => ({})),
      flush: vi.fn(async () => true),
    }),
  });
});

afterAll(async () => {
  await Sentry.close(0);
});

function assistantMessage(overrides: Record<string, unknown> = {}) {
  return {
    role: 'assistant',
    content: [{ type: 'text', text: '{"findings":[]}' }],
    api: 'openai-responses',
    provider: 'openai',
    model: 'gpt-test',
    responseModel: 'gpt-test-2026',
    responseId: 'resp-1',
    usage: {
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      totalTokens: 18,
      cost: {
        input: 0.01,
        output: 0.02,
        cacheRead: 0.001,
        cacheWrite: 0.002,
        total: 0.033,
      },
    },
    stopReason: 'stop',
    timestamp: 1,
    ...overrides,
  };
}

function emitSuccessfulRun(message = assistantMessage()): void {
  const listener = piMocks.listeners[0];
  if (!listener) {
    throw new Error('Pi session listener was not registered');
  }
  listener({ type: 'turn_end', message, toolResults: [] });
  listener({ type: 'message_end', message });
  listener({ type: 'agent_end', messages: [message] });
}

function baseSkillRequest() {
  return {
    systemPrompt: 'system',
    userPrompt: 'user',
    repoPath: '/repo',
    skillName: 'test-skill',
    options: {
      model: 'openai/gpt-test',
      maxTurns: 3,
    },
  };
}

describe('piRuntime.runSkill', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetWardenOfflineForTests();
    delete process.env['WARDEN_OFFLINE'];
    piMocks.listeners = [];
    piMocks.resourceLoaderOptions = [];
    piMocks.customTools = [];
    piMocks.streamFunction.mockReset();
    piMocks.session.agent.streamFunction = piMocks.streamFunction;
    piMocks.session.prompt.mockImplementation(async () => emitSuccessfulRun());
    piMocks.modelRuntime.getModel.mockReturnValue(piMocks.model);
    piMocks.modelRuntime.getModels.mockReturnValue([piMocks.model]);
  });

  it('leaves the model untouched when no base URL override is set', async () => {
    await piRuntime.runSkill(baseSkillRequest());

    expect(createAgentSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: piMocks.model })
    );
  });

  it('applies WARDEN_<PROVIDER>_BASE_URL to the resolved model', async () => {
    process.env['WARDEN_OPENAI_BASE_URL'] = 'https://gateway.internal/v1';
    try {
      await piRuntime.runSkill(baseSkillRequest());

      expect(createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({
          model: expect.objectContaining({ baseUrl: 'https://gateway.internal/v1' }),
        })
      );
    } finally {
      delete process.env['WARDEN_OPENAI_BASE_URL'];
    }
  });

  it('uses the provider-specific base URL override', async () => {
    process.env['WARDEN_ANTHROPIC_BASE_URL'] = 'https://gateway.internal';
    try {
      await piRuntime.runSkill({
        ...baseSkillRequest(),
        options: {
          ...baseSkillRequest().options,
          model: 'anthropic/claude-test',
        },
      });

      expect(createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({
          model: expect.objectContaining({ baseUrl: 'https://gateway.internal' }),
        })
      );
    } finally {
      delete process.env['WARDEN_ANTHROPIC_BASE_URL'];
    }
  });

  it('ignores an empty WARDEN_<PROVIDER>_BASE_URL', async () => {
    process.env['WARDEN_OPENAI_BASE_URL'] = '';
    try {
      await piRuntime.runSkill(baseSkillRequest());

      expect(createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({ model: piMocks.model })
      );
    } finally {
      delete process.env['WARDEN_OPENAI_BASE_URL'];
    }
  });

  it('merges WARDEN_<PROVIDER>_HEADERS into the resolved model', async () => {
    process.env['WARDEN_OPENAI_HEADERS'] = JSON.stringify({
      'x-existing': 'overridden',
      'x-litellm-tags': 'repo:acme/api,component:review',
    });
    piMocks.modelRuntime.getModel.mockReturnValue({
      ...piMocks.model,
      headers: { 'x-existing': 'original' },
    });
    try {
      await piRuntime.runSkill(baseSkillRequest());

      expect(createAgentSession).toHaveBeenCalledWith(
        expect.objectContaining({
          model: expect.objectContaining({
            headers: {
              'x-existing': 'overridden',
              'x-litellm-tags': 'repo:acme/api,component:review',
            },
          }),
        })
      );
    } finally {
      delete process.env['WARDEN_OPENAI_HEADERS'];
    }
  });

  it('rejects invalid WARDEN_<PROVIDER>_HEADERS', async () => {
    process.env['WARDEN_OPENAI_HEADERS'] = '{"x-litellm-tags":42}';
    try {
      await expect(piRuntime.runSkill(baseSkillRequest())).rejects.toThrow(
        'WARDEN_OPENAI_HEADERS must be a JSON object with string values'
      );
    } finally {
      delete process.env['WARDEN_OPENAI_HEADERS'];
    }
  });

  it('passes read-only Pi tools and normalizes the result', async () => {
    const result = await piRuntime.runSkill(baseSkillRequest());

    expect(ModelRuntime.create).toHaveBeenCalled();
    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
      providers: ['openai'],
      allowNetwork: true,
      signal: expect.any(AbortSignal),
    });
    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
      providers: ['openai'],
      allowNetwork: false,
      signal: expect.any(AbortSignal),
    });
    expect(piMocks.modelRuntime.getModel).toHaveBeenCalledWith('openai', 'gpt-test');
    expect(DefaultResourceLoader).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/repo',
      agentDir: '/pi-agent',
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: 'system',
    }));
    expect(piMocks.resourceLoader.reload).toHaveBeenCalled();
    expect(SessionManager.inMemory).toHaveBeenCalledWith('/repo');
    expect(SettingsManager.inMemory).toHaveBeenCalledWith(expect.objectContaining({
      compaction: { enabled: false },
      retry: expect.objectContaining({
        enabled: true,
        provider: expect.objectContaining({ maxRetries: 0 }),
      }),
    }));
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      cwd: '/repo',
      agentDir: '/pi-agent',
      modelRuntime: piMocks.modelRuntime,
      model: piMocks.model,
      tools: ['read', 'grep', 'find', 'ls'],
      customTools: [
        expect.objectContaining({ name: 'read' }),
        expect.objectContaining({ name: 'grep' }),
        expect.objectContaining({ name: 'find' }),
        expect.objectContaining({ name: 'ls' }),
      ],
      resourceLoader: piMocks.resourceLoader,
      sessionManager: piMocks.sessionManager,
      settingsManager: piMocks.settingsManager,
    }));
    expect(piMocks.session.prompt).toHaveBeenCalledWith('user', { expandPromptTemplates: false });
    expect(piMocks.session.dispose).toHaveBeenCalled();
    expect(result.result).toMatchObject({
      status: 'success',
      text: '{"findings":[]}',
      responseProvider: 'openai',
      responseId: 'resp-1',
      responseModel: 'gpt-test-2026',
      sessionId: 'pi-session-1',
      numTurns: 1,
      usage: {
        inputTokens: 13,
        outputTokens: 5,
        cacheReadInputTokens: 2,
        cacheCreationInputTokens: 1,
        cacheCreation5mInputTokens: 1,
        cacheCreation1hInputTokens: 0,
        webSearchRequests: 0,
        costUSD: 0.033,
      },
    });
  });

  it('passes only the resolved skill root to its confined file tools', async () => {
    await piRuntime.runSkill({ ...baseSkillRequest(), skillRoot: '/installed/skills/security-review' });

    expect(createCheckoutFileTools).toHaveBeenCalledWith(
      '/repo', ['read', 'grep', 'find', 'ls'], '/installed/skills/security-review',
    );
  });

  it('records Pi tool execution spans when trace capture is active', async () => {
    const toolResult = {
      role: 'toolResult',
      toolCallId: 'tool-1',
      toolName: 'read',
      content: [{ type: 'text', text: 'file contents' }],
      details: { path: 'README.md' },
      isError: false,
      timestamp: 2,
    };
    piMocks.session.prompt.mockImplementation(async () => {
      const listener = piMocks.listeners[0];
      if (!listener) {
        throw new Error('Pi session listener was not registered');
      }
      listener({
        type: 'tool_execution_start',
        toolCallId: 'tool-1',
        toolName: 'read',
        args: { path: 'README.md' },
      });
      listener({
        type: 'tool_execution_end',
        toolCallId: 'tool-1',
        toolName: 'read',
        result: toolResult,
        isError: false,
      });
      emitSuccessfulRun();
    });

    let spans: TraceSpan[] | undefined;
    await Sentry.startSpan({ op: 'test', name: 'parent' }, async (span) => {
      const recorder = startTraceRecorder(span);
      await withTraceRecorder(recorder, () => piRuntime.runSkill(baseSkillRequest()));
      spans = recorder?.snapshot();
    });

    expect(spans).toEqual(expect.arrayContaining([
      expect.objectContaining({
        op: 'gen_ai.execute_tool',
        name: 'execute_tool read',
        attributes: expect.objectContaining({
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.agent.name': 'test-skill',
          'gen_ai.tool.name': 'read',
          'gen_ai.tool.call.id': 'tool-1',
          'gen_ai.tool.type': 'function',
          'gen_ai.tool.call.arguments': JSON.stringify({ path: 'README.md' }),
          'gen_ai.tool.call.result': JSON.stringify(toolResult),
        }),
      }),
    ]));
  });

  it('times Pi chat spans from turn start to the assistant message, not turn end', async () => {
    const message = assistantMessage();
    const now = vi.spyOn(Date, 'now');
    piMocks.session.prompt.mockImplementation(async () => {
      const listener = piMocks.listeners[0];
      if (!listener) {
        throw new Error('Pi session listener was not registered');
      }
      now.mockReturnValue(1_000_000);
      listener({ type: 'turn_start' });
      now.mockReturnValue(1_002_500);
      listener({ type: 'message_end', message });
      now.mockReturnValue(1_009_000);
      listener({ type: 'turn_end', message, toolResults: [] });
      listener({ type: 'agent_end', messages: [message] });
    });

    let spans: TraceSpan[] | undefined;
    await Sentry.startSpan({ op: 'test', name: 'parent' }, async (span) => {
      const recorder = startTraceRecorder(span);
      await withTraceRecorder(recorder, () => piRuntime.runSkill(baseSkillRequest()));
      spans = recorder?.snapshot();
    });
    now.mockRestore();

    const chat = spans?.find((span) => span.op === 'gen_ai.chat');
    expect(chat?.durationMs).toBe(2500);
  });

  it('does not treat a final answer on the max turn as a turn-limit failure', async () => {
    const result = await piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        model: 'openai/gpt-test',
        maxTurns: 1,
      },
    });

    expect(piMocks.session.abort).not.toHaveBeenCalled();
    expect(result.result?.status).toBe('success');
  });

  describe('wrap-up at limits', () => {
    const toolUseMessage = assistantMessage({
      stopReason: 'toolUse',
      content: [{ type: 'toolCall', id: 'tool-1', name: 'read', arguments: { path: 'README.md' } }],
    });
    const findingsMessage = assistantMessage({
      content: [{ type: 'text', text: '{"findings":[{"id":"f1"}]}' }],
    });

    function emitTurn(message: ReturnType<typeof assistantMessage>): void {
      const listener = piMocks.listeners[0];
      if (!listener) {
        throw new Error('Pi session listener was not registered');
      }
      listener({ type: 'message_end', message });
      listener({ type: 'turn_end', message, toolResults: [] });
    }

    function steeredText(): string[] {
      return piMocks.session.agent.steer.mock.calls.map(
        ([message]) => (message as { content: { text: string }[] }).content[0]!.text,
      );
    }

    async function runWithTurns(maxTurns: number, turns: ReturnType<typeof assistantMessage>[]) {
      piMocks.session.prompt.mockImplementation(async () => {
        for (const turn of turns) {
          emitTurn(turn);
        }
        piMocks.listeners[0]?.({ type: 'agent_end', messages: turns });
      });
      let spans: TraceSpan[] | undefined;
      let response: Awaited<ReturnType<typeof piRuntime.runSkill>> | undefined;
      await Sentry.startSpan({ op: 'test', name: 'parent' }, async (span) => {
        const recorder = startTraceRecorder(span);
        response = await withTraceRecorder(recorder, () => piRuntime.runSkill({
          ...baseSkillRequest(),
          options: { model: 'openai/gpt-test', maxTurns },
        }));
        spans = recorder?.snapshot();
      });
      const agentSpan = spans?.find((span) => span.op === 'gen_ai.invoke_agent');
      return { result: response?.result, agentSpan };
    }

    it('says nothing about the budget while the limit is far away', async () => {
      const { result, agentSpan } = await runWithTurns(30, [toolUseMessage, toolUseMessage, findingsMessage]);

      expect(piMocks.session.agent.steer).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'success', numTurns: 3 });
      expect(result?.wrapUp).toBeUndefined();
      expect(agentSpan?.attributes?.['warden.sdk.wrap_up']).toBeUndefined();
    });

    it('counts down only near the limit, appending without changing earlier messages', async () => {
      // Mirror Pi's loop: the prompt, each assistant turn, its tool results,
      // then any steering message, in order. Snapshot what each request sees.
      const context: unknown[] = [];
      const requests: string[][] = [];
      piMocks.session.agent.steer.mockImplementation((message: unknown) => {
        context.push(message);
      });
      const turns = [...Array.from({ length: 9 }, () => toolUseMessage), findingsMessage];
      piMocks.session.prompt.mockImplementation(async (prompt: string) => {
        context.push({ role: 'user', content: prompt });
        for (const turn of turns) {
          requests.push(context.map((message) => JSON.stringify(message)));
          context.push(turn);
          const toolResult = { role: 'toolResult', toolCallId: 'tool-1', content: [{ type: 'text', text: 'ok' }] };
          if (turn.stopReason === 'toolUse') context.push(toolResult);
          emitTurn(turn);
        }
        piMocks.listeners[0]?.({ type: 'agent_end', messages: [] });
      });

      await piRuntime.runSkill({
        ...baseSkillRequest(),
        options: { model: 'openai/gpt-test', maxTurns: 10 },
      });

      expect(requests).toHaveLength(10);
      const lastText = (request: string[]): string | undefined =>
        (JSON.parse(request.at(-1)!) as { content?: { text: string }[] }).content?.[0]?.text;
      for (let i = 1; i < requests.length; i++) {
        // Earlier messages, including the first user message and earlier
        // statuses, are byte-identical: the request only grows at the end.
        expect(requests[i]!.slice(0, requests[i - 1]!.length)).toEqual(requests[i - 1]);
      }
      // No status until two turns are left (a fifth of 10), then one per round.
      for (let i = 1; i <= 7; i++) {
        expect(JSON.parse(requests[i]!.at(-1)!)).toMatchObject({ role: 'toolResult' });
      }
      expect(lastText(requests[8]!)).toMatch(
        /^Budget remaining:\n- this run: 2 turns including this one\n\nYou are close to your 10-turn budget\. Stop exploring/,
      );
      expect(lastText(requests[9]!)).toBe('Budget remaining:\n- this run: 1 turn including this one');
    });

    it('warns the agent a fifth of the budget before the limit', async () => {
      const { result, agentSpan } = await runWithTurns(10, [
        ...Array.from({ length: 8 }, () => toolUseMessage),
        findingsMessage,
      ]);

      expect(steeredText()).toEqual([
        expect.stringMatching(/^Budget remaining:\n- this run: 2 turns including this one\n\nYou are close to your 10-turn budget\. Stop exploring/),
      ]);
      expect(piMocks.session.abort).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'success', wrapUp: { stage: 'warned', limit: 'turns' }, numTurns: 9 });
      expect(agentSpan?.attributes).toMatchObject({
        'warden.sdk.wrap_up': 'warned',
        'warden.sdk.wrap_up.limit': 'turns',
      });
    });

    it('caps the warning at five turns before the limit', async () => {
      await runWithTurns(50, [...Array.from({ length: 46 }, () => toolUseMessage), findingsMessage]);

      const warnings = steeredText().filter((text) => text.includes('You are close to your 50-turn budget.'));
      expect(warnings).toEqual([expect.stringContaining('- this run: 5 turns including this one')]);
    });

    it('keeps the answer from a final turn after the limit without changing the request', async () => {
      piMocks.session.prompt.mockImplementation(async () => {
        emitTurn(toolUseMessage);
        emitTurn(toolUseMessage);
        await piMocks.session.agent.streamFunction(piMocks.model, { messages: [] }, {});
        emitTurn(findingsMessage);
        piMocks.listeners[0]?.({ type: 'agent_end', messages: [] });
      });

      const result = await piRuntime.runSkill({
        ...baseSkillRequest(),
        options: { model: 'openai/gpt-test', maxTurns: 2 },
      });

      expect(steeredText()).toEqual([
        expect.stringContaining('You are close to your 2-turn budget.'),
        expect.stringMatching(/^Budget remaining:\n- this run: no tool turns\n\nYou have reached your 2-turn budget\. Do not call any more tools\./),
      ]);
      // tool_choice and the tool list stay as they were, so the cached prefix still matches.
      expect(piMocks.streamFunction).toHaveBeenCalledWith(piMocks.model, { messages: [] }, { maxTokens: 32_000 });
      expect(piMocks.session.abort).not.toHaveBeenCalled();
      expect(result.result).toMatchObject({
        status: 'success',
        text: '{"findings":[{"id":"f1"}]}',
        wrapUp: { stage: 'final_turn', limit: 'turns' },
        numTurns: 3,
      });
    });

    it("gives a plugin's runAgent the final answer turn at its maxTurns", async () => {
      piMocks.session.prompt.mockImplementation(async () => {
        emitTurn(toolUseMessage);
        emitTurn(toolUseMessage);
        emitTurn(assistantMessage({ content: [{ type: 'text', text: 'the auth check is missing' }] }));
        piMocks.listeners[0]?.({ type: 'agent_end', messages: [] });
      });
      const answers: string[] = [];
      const plugin = defineWardenPlugin({
        name: 'explorer',
        async review(_pr, warden) {
          answers.push(await warden.runAgent('Look around', { maxTurns: 2 }));
          return { findings: [] };
        },
      });
      const context: EventContext = {
        eventType: 'pull_request',
        action: 'opened',
        repository: { owner: 'o', name: 'r', fullName: 'o/r', defaultBranch: 'main' },
        repoPath: '/repo',
        pullRequest: {
          number: 1,
          title: 'Test PR',
          body: '',
          author: 'test',
          baseBranch: 'main',
          headBranch: 'feature',
          headSha: 'head',
          baseSha: 'base',
          files: [{ filename: 'src/app.ts', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1,0 +1,1 @@\n+export const a = 1;' }],
        },
      };

      await runReviewer(plugin, context, { runtime: 'pi', model: 'openai/gpt-test', verifyFindings: false });

      expect(answers).toEqual(['the auth check is missing']);
      expect(steeredText().at(-1)).toContain('You have reached your 2-turn budget. Do not call any more tools.');
      expect(piMocks.session.abort).not.toHaveBeenCalled();
    });

    it('gives an auxiliary tool loop the final answer turn at maxIterations', async () => {
      piMocks.session.prompt.mockImplementation(async () => {
        emitTurn(toolUseMessage);
        emitTurn(assistantMessage({ content: [{ type: 'text', text: '{"ok": true}' }] }));
        piMocks.listeners[0]?.({ type: 'agent_end', messages: [] });
      });

      const result = await piRuntime.runAuxiliary({
        task: 'fix_evaluation',
        prompt: 'Return {"ok": true}',
        schema: z.object({ ok: z.boolean() }),
        model: 'openai/gpt-test',
        tools: [{ name: 'fetch_file', description: 'Fetch a file', inputSchema: { type: 'object', properties: {} } }],
        executeTool: vi.fn(async () => 'file contents'),
        maxIterations: 1,
      });

      expect(result).toMatchObject({ success: true, data: { ok: true } });
      expect(steeredText().at(-1)).toContain('You have reached your 1-turn budget. Do not call any more tools.');
      expect(piMocks.session.abort).not.toHaveBeenCalled();
    });

    it('fails with turn_limit when the final turn returns no text', async () => {
      const { result } = await runWithTurns(1, [
        toolUseMessage,
        assistantMessage({ content: [{ type: 'text', text: '  ' }] }),
      ]);

      expect(result).toMatchObject({ status: 'turn_limit', wrapUp: { stage: 'final_turn', limit: 'turns' } });
    });

    it('aborts with turn_limit when the final turn still calls tools', async () => {
      const abortedMessage = assistantMessage({
        stopReason: 'aborted',
        content: [{ type: 'text', text: '' }],
        errorMessage: 'Request was aborted',
      });

      const { result } = await runWithTurns(1, [toolUseMessage, toolUseMessage, abortedMessage]);

      expect(piMocks.session.abort).toHaveBeenCalled();
      expect(result).toMatchObject({
        status: 'turn_limit',
        responseId: 'resp-1',
        responseModel: 'gpt-test-2026',
      });
    });
  });

  it('passes effort as Pi thinking level', async () => {
    await piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        ...baseSkillRequest().options,
        effort: 'max',
      },
    });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      thinkingLevel: 'max',
    }));
  });

  it('warns when requested tools cannot be mapped safely to Pi', async () => {
    const result = await piRuntime.runSkill({
      ...baseSkillRequest(),
      tools: { allowed: ['Read', 'Glob', 'WebFetch', 'Bash'], denied: ['Glob'] },
    });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      tools: ['read'],
    }));
    expect(result.stderr).toContain('Pi runtime ignored unsupported tool: WebFetch');
    expect(result.stderr).toContain('Pi runtime ignored mutating tool without allowMutatingTools: Bash');
  });

  it('allows requested mutating tools for trusted writer runs', async () => {
    await piRuntime.runSkill({
      ...baseSkillRequest(),
      tools: { allowed: ['Read', 'Write', 'Edit', 'Bash'] },
      allowMutatingTools: true,
    });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      tools: ['read', 'write', 'edit', 'bash'],
    }));
  });

  it('passes the legacy Anthropic API key to Anthropic Pi skill models', async () => {
    await piRuntime.runSkill({
      ...baseSkillRequest(),
      apiKey: 'sk-ant-test',
      options: {
        model: 'anthropic/claude-test',
      },
    });

    expect(piMocks.modelRuntime.setRuntimeApiKey).toHaveBeenCalledWith(
      'anthropic',
      'sk-ant-test',
    );
  });

  it('does not pass the legacy Anthropic API key to non-Anthropic Pi models', async () => {
    await piRuntime.runAuxiliary({
      task: 'extraction',
      agentName: 'test-skill',
      apiKey: 'sk-ant-test',
      prompt: 'Return {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      model: 'openai/gpt-test',
    });

    expect(piMocks.modelRuntime.setRuntimeApiKey).not.toHaveBeenCalled();
  });

  it('refreshes only the selected provider before resolving its model', async () => {
    await piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        model: 'openrouter/x-ai/grok-4.6',
      },
    });

    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
      providers: ['openrouter'],
      allowNetwork: true,
      signal: expect.any(AbortSignal),
    });
    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
      providers: ['openrouter'],
      allowNetwork: false,
      signal: expect.any(AbortSignal),
    });
    expect(piMocks.modelRuntime.getModel).toHaveBeenCalledWith(
      'openrouter',
      'x-ai/grok-4.6'
    );
  });

  it('honors caller abort during selected provider catalog refresh', async () => {
    const abortController = new AbortController();
    abortController.abort();

    await expect(piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        model: 'openai/gpt-test',
        abortController,
      },
    })).rejects.toMatchObject({ name: 'AbortError' });

    expect(piMocks.modelRuntime.refresh).not.toHaveBeenCalled();
  });

  it('honors caller abort without AbortSignal.any on older Node 20', async () => {
    const originalAny = AbortSignal.any;
    // Simulate Node 20.0-20.2 where AbortSignal.any is missing.
    // @ts-expect-error intentional runtime deletion for compatibility coverage
    delete AbortSignal.any;

    try {
      const abortController = new AbortController();
      let releaseNetwork!: () => void;
      const networkGate = new Promise<void>((resolve) => {
        releaseNetwork = resolve;
      });
      piMocks.modelRuntime.refresh.mockImplementation(async (options?: {
        allowNetwork?: boolean;
        signal?: AbortSignal;
      }) => {
        if (options?.allowNetwork === false) {
          return { aborted: false, errors: new Map() };
        }
        await networkGate;
        if (options?.signal?.aborted) {
          throw options.signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
        }
        return { aborted: false, errors: new Map() };
      });

      const waiting = piRuntime.runSkill({
        ...baseSkillRequest(),
        options: {
          model: 'openai/gpt-test',
          abortController,
        },
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      abortController.abort();
      releaseNetwork();

      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    } finally {
      AbortSignal.any = originalAny;
    }
  });

  it('skips shared network catalog refresh when offline policy is configured', async () => {
    configureWardenOffline(true);

    await piRuntime.runSkill(baseSkillRequest());

    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledTimes(1);
    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
      providers: ['openai'],
      allowNetwork: false,
      signal: expect.any(AbortSignal),
    });
  });

  it('skips shared network catalog refresh when WARDEN_OFFLINE is set', async () => {
    process.env['WARDEN_OFFLINE'] = '1';

    await piRuntime.runSkill(baseSkillRequest());

    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledTimes(1);
    expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
      providers: ['openai'],
      allowNetwork: false,
      signal: expect.any(AbortSignal),
    });
  });

  it('builds catalog refresh deadlines without AbortSignal.timeout on older Node 20', async () => {
    const originalTimeout = AbortSignal.timeout;
    // Simulate Node 20.0-20.2 where AbortSignal.timeout is missing.
    // @ts-expect-error intentional runtime deletion for compatibility coverage
    delete AbortSignal.timeout;

    try {
      await piRuntime.runSkill(baseSkillRequest());

      expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
        providers: ['openai'],
        allowNetwork: true,
        signal: expect.any(AbortSignal),
      });
      expect(piMocks.modelRuntime.refresh).toHaveBeenCalledWith({
        providers: ['openai'],
        allowNetwork: false,
        signal: expect.any(AbortSignal),
      });
    } finally {
      AbortSignal.timeout = originalTimeout;
    }
  });

  it('shares one in-flight provider catalog refresh across concurrent prompts', async () => {
    let networkActive = 0;
    let maxNetworkActive = 0;
    let networkCalls = 0;
    let restoreCalls = 0;
    piMocks.modelRuntime.refresh.mockImplementation(async (options?: {
      allowNetwork?: boolean;
    }) => {
      if (options?.allowNetwork === false) {
        restoreCalls += 1;
        return { aborted: false, errors: new Map() };
      }
      networkCalls += 1;
      networkActive += 1;
      maxNetworkActive = Math.max(maxNetworkActive, networkActive);
      await new Promise((resolve) => setTimeout(resolve, 40));
      networkActive -= 1;
      return { aborted: false, errors: new Map() };
    });

    await Promise.all([
      piRuntime.runSkill(baseSkillRequest()),
      piRuntime.runSkill(baseSkillRequest()),
    ]);

    expect(maxNetworkActive).toBe(1);
    expect(networkCalls).toBe(1);
    expect(restoreCalls).toBe(2);
  });

  it('does not stampede pi.dev when a shared catalog refresh fails', async () => {
    let networkCalls = 0;
    let restoreCalls = 0;
    piMocks.modelRuntime.refresh.mockImplementation(async (options?: {
      allowNetwork?: boolean;
    }) => {
      if (options?.allowNetwork === false) {
        restoreCalls += 1;
        return { aborted: false, errors: new Map() };
      }
      networkCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('catalog unavailable');
    });

    await Promise.all([
      piRuntime.runSkill(baseSkillRequest()),
      piRuntime.runSkill(baseSkillRequest()),
      piRuntime.runSkill(baseSkillRequest()),
    ]);

    expect(networkCalls).toBe(1);
    expect(restoreCalls).toBe(3);
  });

  it('keeps the shared refresh entry until waiters finish local restore', async () => {
    let networkCalls = 0;
    let restoreCalls = 0;
    let releaseRestore!: () => void;
    const restoreGate = new Promise<void>((resolve) => {
      releaseRestore = resolve;
    });
    let firstRestoreStarted = false;
    piMocks.modelRuntime.refresh.mockImplementation(async (options?: {
      allowNetwork?: boolean;
    }) => {
      if (options?.allowNetwork === false) {
        restoreCalls += 1;
        if (!firstRestoreStarted) {
          firstRestoreStarted = true;
          await restoreGate;
        }
        return { aborted: false, errors: new Map() };
      }
      networkCalls += 1;
      return { aborted: false, errors: new Map() };
    });

    const first = piRuntime.runSkill(baseSkillRequest());
    // Let the shared network settle and the first waiter enter local restore.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(firstRestoreStarted).toBe(true);
    expect(networkCalls).toBe(1);

    // A late joiner during local restore must not start another network refresh.
    const second = piRuntime.runSkill(baseSkillRequest());
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(networkCalls).toBe(1);

    releaseRestore();
    await Promise.all([first, second]);
    expect(networkCalls).toBe(1);
    expect(restoreCalls).toBe(2);
  });

  it('lets a waiter abort without cancelling a shared peer catalog refresh', async () => {
    let networkSettled = false;
    let releaseNetwork!: () => void;
    const networkGate = new Promise<void>((resolve) => {
      releaseNetwork = resolve;
    });
    piMocks.modelRuntime.refresh.mockImplementation(async (options?: {
      allowNetwork?: boolean;
      signal?: AbortSignal;
    }) => {
      if (options?.allowNetwork === false) {
        return { aborted: false, errors: new Map() };
      }
      await networkGate;
      networkSettled = true;
      return { aborted: false, errors: new Map() };
    });

    const abortController = new AbortController();
    const waiting = piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        model: 'openai/gpt-test',
        abortController,
      },
    });
    const peer = piRuntime.runSkill(baseSkillRequest());

    // Let both join the shared refresh, then abort only the waiter.
    await new Promise((resolve) => setTimeout(resolve, 10));
    abortController.abort();

    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(networkSettled).toBe(false);

    releaseNetwork();
    await peer;
    expect(networkSettled).toBe(true);
  });

  it('resolves provider-specific Pi model IDs that contain slashes', async () => {
    await piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        model: 'fireworks/accounts/fireworks/models/kimi-k2p6',
      },
    });

    expect(piMocks.modelRuntime.getModel).toHaveBeenCalledWith(
      'fireworks',
      'accounts/fireworks/models/kimi-k2p6'
    );
  });

  it('requires configured Pi models to use provider/model selectors', async () => {
    await expect(piRuntime.runSkill({
      ...baseSkillRequest(),
      options: {
        model: 'gpt-test',
      },
    })).rejects.toThrow('Pi runtime model must use provider/model format');

    expect(piMocks.modelRuntime.getModel).not.toHaveBeenCalled();
  });

  describe('runaway model turns', () => {
    it('caps the output tokens of each skill model request', async () => {
      piMocks.session.prompt.mockImplementation(async () => {
        await piMocks.session.agent.streamFunction(piMocks.model, { messages: [] }, { reasoning: 'high' });
        emitSuccessfulRun();
      });

      await piRuntime.runSkill(baseSkillRequest());

      expect(piMocks.streamFunction).toHaveBeenCalledWith(piMocks.model, { messages: [] }, {
        reasoning: 'high', maxTokens: 32_000,
      });
    });

    it('uses the configured output cap instead of the default', async () => {
      piMocks.session.prompt.mockImplementation(async () => {
        await piMocks.session.agent.streamFunction(piMocks.model, { messages: [] }, {});
        emitSuccessfulRun();
      });

      await piRuntime.runSkill({
        ...baseSkillRequest(),
        options: { ...baseSkillRequest().options, maxOutputTokens: 8_000 },
      });

      expect(piMocks.streamFunction).toHaveBeenCalledWith(piMocks.model, { messages: [] }, { maxTokens: 8_000 });
    });

    it('reports a response that used the whole cap as truncated when the provider says stop', async () => {
      // Grok 4.5 reasoned to its limit, wrote one line of plan, and reported
      // `stop`, which Warden recorded as a clean review (getsentry/warden#653).
      piMocks.session.prompt.mockImplementation(async () => emitSuccessfulRun(assistantMessage({
        stopReason: 'stop',
        content: [{ type: 'text', text: "I'll inspect the changed hook and spec files for any real PII exposure." }],
        usage: { ...assistantMessage().usage, output: 32_000 },
      })));

      const { result } = await piRuntime.runSkill(baseSkillRequest());

      expect(result).toMatchObject({
        status: 'output_limit',
        errors: [expect.stringContaining('max_tokens=32000')],
      });
    });

    it('stops a model turn that runs past its deadline and reports a provider error', async () => {
      vi.useFakeTimers();
      try {
        let promptStarted!: () => void;
        const started = new Promise<void>((resolve) => { promptStarted = resolve; });
        let endTurn: (() => void) | undefined;
        piMocks.session.prompt.mockImplementation(() => new Promise<void>((resolve) => {
          piMocks.listeners[0]!({ type: 'turn_start' });
          endTurn = () => {
            piMocks.listeners[0]!({
              type: 'message_end',
              message: assistantMessage({ stopReason: 'aborted', content: [] }),
            });
            resolve();
          };
          promptStarted();
        }));
        piMocks.session.abort.mockImplementationOnce(async () => {
          endTurn?.();
          return undefined;
        });

        const pending = piRuntime.runSkill(baseSkillRequest());
        await started;
        await vi.advanceTimersByTimeAsync(5 * 60_000);
        const { result } = await pending;

        expect(piMocks.session.abort).toHaveBeenCalledTimes(1);
        expect(result).toMatchObject({
          status: 'provider_error',
          errors: [expect.stringContaining('deadline')],
        });
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

describe('piRuntime structured calls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    piMocks.listeners = [];
    piMocks.resourceLoaderOptions = [];
    piMocks.customTools = [];
    piMocks.streamFunction.mockReset();
    piMocks.session.agent.streamFunction = piMocks.streamFunction;
    piMocks.session.prompt.mockImplementation(async () => emitSuccessfulRun(
      assistantMessage({ content: [{ type: 'text', text: '{"ok":true}' }] })
    ));
    piMocks.modelRuntime.getModel.mockReturnValue(piMocks.model);
    piMocks.modelRuntime.getModels.mockReturnValue([piMocks.model]);
  });

  it.each(['batch', 'cross-location', 'existing-comments'] as const)(
    'deduplicates PR findings with reasoning longer than 512 tokens during %s comparison',
    async (kind) => {
      const findings = z.tuple([FindingSchema, FindingSchema, FindingSchema]).parse(dedupFixture.findings);
      const [original, duplicate, independent] = findings;
      const output = kind === 'existing-comments'
        ? '[{"findingIndex":1,"existingIndex":1}]'
        : '[[1,2]]';
      // Reproduce a provider that spends the old 512-token budget before it can emit JSON.
      piMocks.session.prompt.mockImplementation(async () => {
        await piMocks.session.agent.streamFunction(piMocks.model, { messages: [] }, {});
      });
      piMocks.streamFunction.mockImplementation((_model, _context, options: { maxTokens?: number }) => {
        const truncated = (options.maxTokens ?? 0) < 2_048;
        emitSuccessfulRun(assistantMessage({
          stopReason: truncated ? 'length' : 'stop',
          content: [{ type: 'text', text: truncated ? '' : output }],
        }));
      });
      const options = { runtime: 'pi' as const, model: 'openai/gpt-test', effort: 'high' as const };

      if (kind === 'existing-comments') {
        const result = await deduplicateFindings(
          [duplicate, independent], [findingToExistingComment(original)!], options,
        );
        expect(result.newFindings.map((finding) => finding.id)).toEqual([independent.id]);
        expect(result.duplicateActions).toMatchObject([{ originalFindingId: duplicate.id, matchType: 'semantic' }]);
      } else {
        const result = kind === 'batch'
          ? await consolidateBatchFindings(findings, options)
          : await mergeCrossLocationFindings(findings, options);
        expect(result.findings.map((finding) => finding.id)).toEqual([original.id, independent.id]);
        expect(result.findings[0]?.additionalLocations).toContainEqual(duplicate.location);
      }
    },
  );

  it.each(['auxiliary', 'synthesis'] as const)('reports output truncation and its budget for %s calls', async (kind) => {
    piMocks.session.prompt.mockImplementation(async () => emitSuccessfulRun(assistantMessage({
      stopReason: 'length',
      content: [{ type: 'text', text: '[{"finding' }],
      usage: { ...assistantMessage().usage, output: 512 },
    })));
    let spans: TraceSpan[] | undefined;
    await Sentry.startSpan({ op: 'test', name: 'truncated comparison' }, async (span) => {
      const recorder = startTraceRecorder(span);
      const request = {
        prompt: 'Compare findings', schema: z.array(z.unknown()), model: 'openai/gpt-test', maxTokens: 512,
      };
      const result = await withTraceRecorder(recorder, () => kind === 'auxiliary'
        ? piRuntime.runAuxiliary({ ...request, task: 'deduplication' })
        : piRuntime.runSynthesis({ ...request, task: 'consolidation' }));
      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('output token limit'),
        usage: { outputTokens: 512 },
      });
      if (!result.success) {
        expect(result.error).toContain('finish_reason=length');
        expect(result.error).toContain('max_tokens=512');
        expect(result.error).toContain('output_tokens=512');
        expect(result.error).toContain('gpt-test-2026');
      }
      spans = recorder?.snapshot();
    });
    expect(spans).toEqual(expect.arrayContaining([expect.objectContaining({
      op: 'gen_ai.invoke_agent',
      attributes: expect.objectContaining({
        'error.type': 'output_limit',
        'gen_ai.request.max_tokens': 512,
        'gen_ai.response.finish_reasons': ['length'],
      }),
    })]));
  });

  it.each(['auxiliary', 'synthesis'] as const)('honors the output-token limit on %s provider requests', async (kind) => {
    piMocks.session.prompt.mockImplementation(async () => {
      await piMocks.session.agent.streamFunction(piMocks.model, { messages: [] }, {
        reasoning: 'high', sessionId: 'pi-session-1',
      });
      emitSuccessfulRun(assistantMessage({ content: [{ type: 'text', text: '{"ok":true}' }] }));
    });
    const request = {
      prompt: 'Return {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      model: 'openai/gpt-test',
      maxTokens: 512,
    };

    const result = kind === 'auxiliary'
      ? await piRuntime.runAuxiliary({ ...request, task: 'extraction' })
      : await piRuntime.runSynthesis({ ...request, task: 'consolidation' });

    expect(result.success).toBe(true);
    expect(piMocks.streamFunction).toHaveBeenCalledWith(piMocks.model, { messages: [] }, {
      reasoning: 'high', sessionId: 'pi-session-1', maxTokens: 512,
    });
  });

  it('parses and validates auxiliary JSON output', async () => {
    const result = await piRuntime.runAuxiliary({
      task: 'extraction',
      agentName: 'test-skill',
      apiKey: 'sk-ant-test',
      prompt: 'Return {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      model: 'anthropic/claude-sonnet-test',
      effort: 'high',
    });

    expect(piMocks.modelRuntime.setRuntimeApiKey).toHaveBeenCalledWith(
      'anthropic',
      'sk-ant-test',
    );
    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      cwd: process.cwd(),
      tools: [],
      noTools: 'all',
      thinkingLevel: 'high',
    }));
    expect(piMocks.resourceLoaderOptions[0]).toEqual(expect.objectContaining({
      systemPrompt: expect.stringContaining('Return only valid JSON'),
    }));
    expect(result).toMatchObject({
      success: true,
      data: { ok: true },
      usage: {
        inputTokens: 13,
        outputTokens: 5,
        costUSD: 0.033,
      },
    });
  });

  it('registers auxiliary tools as Pi custom tools', async () => {
    const executeTool = vi.fn(async () => 'file contents');

    await piRuntime.runAuxiliary({
      task: 'fix_evaluation',
      prompt: 'Return {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      model: 'openai/gpt-test',
      tools: [{
        name: 'fetch_file',
        description: 'Fetch a file',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      }],
      executeTool,
      maxIterations: 5,
    });

    expect(createAgentSession).toHaveBeenCalledWith(expect.objectContaining({
      tools: ['fetch_file'],
      customTools: [expect.objectContaining({
        name: 'fetch_file',
        description: 'Fetch a file',
      })],
    }));

    const [tool] = piMocks.customTools as {
      execute: (toolCallId: string, params: Record<string, unknown>) => Promise<{
        content: { type: string; text: string }[];
      }>;
    }[];
    expect(tool).toBeDefined();
    const result = await tool!.execute('tool-1', { path: 'src/index.ts' });

    expect(executeTool).toHaveBeenCalledWith('fetch_file', { path: 'src/index.ts' });
    expect(result.content).toEqual([{ type: 'text', text: 'file contents' }]);
  });

  it('passes structured maxRetries into Pi provider retry settings', async () => {
    await piRuntime.runAuxiliary({
      task: 'extraction',
      prompt: 'Return {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      model: 'openai/gpt-test',
      maxRetries: 4,
    });

    expect(SettingsManager.inMemory).toHaveBeenCalledWith(expect.objectContaining({
      retry: expect.objectContaining({
        enabled: true,
        provider: expect.objectContaining({ maxRetries: 4 }),
      }),
    }));
  });

  it('returns validation failures clearly', async () => {
    piMocks.session.prompt.mockImplementation(async () => emitSuccessfulRun(
      assistantMessage({ content: [{ type: 'text', text: '{"ok":"nope"}' }] })
    ));

    const result = await piRuntime.runSynthesis({
      task: 'consolidation',
      prompt: 'Return {"ok": true}',
      schema: z.object({ ok: z.boolean() }),
      model: 'openai/gpt-test',
    });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error).toContain('Validation failed');
    }
  });
});
