import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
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
export function withStreamIdleTimeout<M, C, O extends { signal?: AbortSignal }>(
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
    let stalled = false;
    let timer: NodeJS.Timeout | undefined;

    const onStall = (): void => {
      stalled = true;
      request.abort();
      const base = partial ?? ({ role: 'assistant', content: [] } as unknown as AssistantMessage);
      outer.push({
        type: 'error',
        reason: 'error',
        error: {
          ...base,
          stopReason: 'error',
          errorMessage: `Provider stream stalled: no data for ${Math.round(idleMs / 1000)}s`,
        },
      });
      // Close even if the transport ignores the abort.
      outer.end();
    };
    const resetTimer = (): void => {
      clearTimeout(timer);
      timer = setTimeout(onStall, idleMs);
    };

    void (async () => {
      resetTimer();
      try {
        for await (const event of inner) {
          if (stalled) break;
          if ('partial' in event) partial = event.partial;
          resetTimer();
          outer.push(event);
        }
      } finally {
        clearTimeout(timer);
        callerSignal?.removeEventListener('abort', onCallerAbort);
        outer.end();
      }
    })();

    return outer;
  };
}
