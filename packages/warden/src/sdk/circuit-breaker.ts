import type { ErrorCode } from '../types/index.js';
import { sanitizeErrorMessage, humanizeProviderError, type ProviderErrorContext } from './errors.js';

const DEFAULT_MAX_CONSECUTIVE_PROVIDER_FAILURES = 5;

type CircuitBreakerCode = Extract<ErrorCode, 'auth_failed' | 'provider_unavailable' | 'budget_exceeded' | 'invalid_model_selector'>;

export interface CircuitBreakerReason {
  code: CircuitBreakerCode;
  message: string;
  providerContext?: ProviderErrorContext;
}

interface ProviderFailureCircuitBreakerOptions {
  maxConsecutiveProviderFailures?: number;
  abortController?: AbortController;
}

function providerUnavailableMessage(count: number, lastMessage: string): string {
  const detail = humanizeProviderError(sanitizeErrorMessage(lastMessage)).trim();
  const suffix = detail ? ` ${detail}` : '';
  return `Provider unavailable after ${count} consecutive failures. Warden stopped early.${suffix}`;
}

function budgetExceededMessage(message: string): string {
  const detail = humanizeProviderError(sanitizeErrorMessage(message)).trim();
  const suffix = detail ? ` ${detail}` : '';
  return `Provider budget cap reached. Warden stopped early instead of spending past it.${suffix}`;
}

/**
 * Tracks unrecoverable provider failures across a Warden run.
 */
export class ProviderFailureCircuitBreaker {
  private consecutiveProviderFailures = 0;
  /** Consecutive provider failures per primary model that a fallback retried. */
  private readonly primaryFailures = new Map<string, number>();
  private fallbackDisabled = false;
  private openReason?: CircuitBreakerReason;
  /** Avoid retaining sensitive runner options or adding them to the serializable reason. */
  private providerContextScope?: WeakRef<object>;
  private readonly maxConsecutiveProviderFailures: number;
  private readonly abortController?: AbortController;

  constructor(options: ProviderFailureCircuitBreakerOptions = {}) {
    this.maxConsecutiveProviderFailures =
      options.maxConsecutiveProviderFailures ?? DEFAULT_MAX_CONSECUTIVE_PROVIDER_FAILURES;
    this.abortController = options.abortController;
  }

  get reason(): CircuitBreakerReason | undefined {
    return this.openReason;
  }

  /** False once the fallback model failed auth; the run then keeps using primaries. */
  get fallbackAvailable(): boolean {
    return !this.fallbackDisabled;
  }

  /** Stop using the fallback model for the rest of the run. */
  disableFallback(): void {
    this.fallbackDisabled = true;
  }

  /**
   * True once `model` has failed enough times in a row that the run should go
   * straight to the fallback model. It stays true for the rest of the run, so a
   * flapping provider does not bounce work between models.
   */
  primaryUnavailable(model: string): boolean {
    return (this.primaryFailures.get(model) ?? 0) >= this.maxConsecutiveProviderFailures;
  }

  /** Record a primary-model provider failure that a fallback model retries. */
  recordPrimaryFailure(model: string): void {
    this.primaryFailures.set(model, (this.primaryFailures.get(model) ?? 0) + 1);
  }

  /** Reset the primary-model failure streak, unless the run already gave up on it. */
  recordPrimarySuccess(model: string): void {
    if (this.primaryUnavailable(model)) return;
    this.primaryFailures.delete(model);
  }

  recordSuccess(): void {
    if (this.openReason) return;
    this.consecutiveProviderFailures = 0;
  }

  recordFailure(
    code: ErrorCode,
    message: string,
    providerContext?: ProviderErrorContext,
    providerContextScope?: object,
  ): void {
    if (this.openReason) return;

    if (code === 'auth_failed' || code === 'invalid_model_selector') {
      this.open({ code, message });
      return;
    }

    if (code === 'budget_exceeded') {
      this.open({ code, message: budgetExceededMessage(message) });
      return;
    }

    if (code !== 'provider_unavailable') return;

    this.consecutiveProviderFailures++;
    if (this.consecutiveProviderFailures >= this.maxConsecutiveProviderFailures) {
      this.providerContextScope = providerContext && providerContextScope
        ? new WeakRef(providerContextScope)
        : undefined;
      this.open({
        code,
        message: providerUnavailableMessage(this.consecutiveProviderFailures, message),
        providerContext: providerContext
          ? { ...providerContext, attempts: this.consecutiveProviderFailures }
          : undefined,
      });
    }
  }

  /** Return provider diagnostics only to the skill run that recorded them. */
  providerContextFor(scope: object | undefined): ProviderErrorContext | undefined {
    if (!scope || this.providerContextScope?.deref() !== scope) return undefined;
    return this.openReason?.providerContext;
  }

  private open(reason: CircuitBreakerReason): void {
    this.openReason = reason;
    if (!this.abortController?.signal.aborted) {
      this.abortController?.abort();
    }
  }
}
