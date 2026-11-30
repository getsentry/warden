import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
} from '@earendil-works/pi-ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withStreamIdleTimeout } from './pi-stream-idle.js';

const partial = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Checking the pins.' }],
  stopReason: 'stop',
} as unknown as AssistantMessage;

const model = { api: 'openai-completions', provider: 'openrouter', id: 'x-ai/grok-4.5' } as const;

describe('withStreamIdleTimeout', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('lets a long call finish while events keep arriving', async () => {
    const inner = createAssistantMessageEventStream();
    const outer = await withStreamIdleTimeout(() => inner, 120_000)(model, {}, {});
    inner.push({ type: 'start', partial });
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(100_000);
      inner.push({ type: 'text_delta', contentIndex: 0, delta: '.', partial });
    }
    inner.push({ type: 'done', reason: 'stop', message: partial });

    expect((await outer.result()).stopReason).toBe('stop');
  });

  it('ends the call as a provider error when the transport throws mid-stream', async () => {
    const inner = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'start', partial };
        throw new Error('socket hang up');
      },
    } as unknown as AssistantMessageEventStream;
    const outer = await withStreamIdleTimeout(() => inner, 120_000)(model, {}, {});

    const result = await outer.result();

    expect(result).toMatchObject({ stopReason: 'error', errorMessage: 'socket hang up', content: partial.content });
  });

  it('forwards a caller abort to the request', async () => {
    let requestSignal: AbortSignal | undefined;
    const caller = new AbortController();
    await withStreamIdleTimeout((_model: typeof model, _context: unknown, options?: { signal?: AbortSignal }) => {
      requestSignal = options?.signal;
      return createAssistantMessageEventStream();
    }, 120_000)(model, {}, { signal: caller.signal });

    caller.abort();

    expect(requestSignal?.aborted).toBe(true);
  });
});
