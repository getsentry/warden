import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
} from '@earendil-works/pi-ai';

/** Longest gap between parsed stream events before a skill model call counts as stalled. */
export const PI_STREAM_IDLE_TIMEOUT_MS = 120_000;

type PiStreamFunction<M, C, O> = (
  model: M,
  context: C,
  options?: O,
) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;

/**
 * Bound one model call by the time between parsed stream events.
 *
 * Provider keepalives (OpenRouter sends `: OPENROUTER PROCESSING`) reset socket
 * idle timers but never reach the parser, so a stalled upstream can hold a call
 * open for many minutes. On a stall this aborts only this request and ends the
 * stream as a provider error. The message avoids Pi's retryable patterns, so
 * Warden's fallback handles recovery instead of Pi retrying the stalled model.
 */
export function withStreamIdleTimeout<
  M extends Pick<Model<Api>, 'api' | 'provider' | 'id'>,
  C,
  O extends { signal?: AbortSignal },
>(
  stream: PiStreamFunction<M, C, O>,
  idleMs: number,
): (model: M, context: C, options?: O) => Promise<AssistantMessageEventStream> {
  return async (model, context, options) => {
    const request = new AbortController();
    const callerSignal = options?.signal;
    const onCallerAbort = (): void => request.abort(callerSignal?.reason);
    if (callerSignal?.aborted) onCallerAbort();
    callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

    const inner = await stream(model, context, { ...options, signal: request.signal } as O);
    const outer = createAssistantMessageEventStream();
    let partial: AssistantMessage | undefined;
    let finished = false;
    let timer: NodeJS.Timeout | undefined;

    // End the call as a provider error that keeps whatever already streamed.
    const fail = (errorMessage: string): void => {
      if (finished) return;
      finished = true;
      const base = partial ?? emptyAssistantMessage(model);
      outer.push({ type: 'error', reason: 'error', error: { ...base, stopReason: 'error', errorMessage } });
      outer.end();
    };
    const resetTimer = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        fail(`Provider stream stalled: no data for ${Math.round(idleMs / 1000)}s`);
        request.abort();
      }, idleMs);
    };

    void (async () => {
      resetTimer();
      try {
        for await (const event of inner) {
          if (finished) break;
          if ('partial' in event) partial = event.partial;
          if (event.type === 'done' || event.type === 'error') finished = true;
          resetTimer();
          outer.push(event);
        }
        fail('Provider stream ended without a result');
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        outer.end();
      }
    })();

    return outer;
  };
}

/** Match the message Pi builds before a stream starts, so usage and model accounting still work. */
function emptyAssistantMessage(model: Pick<Model<Api>, 'api' | 'provider' | 'id'>): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'error',
    timestamp: Date.now(),
  };
}
