/**
 * Pi runtime adapter.
 *
 * This keeps Pi-specific session setup, model selection, tool mapping, auth
 * handling, telemetry, and usage normalization behind Warden's runtime
 * contract. Warden still owns prompt construction, finding extraction,
 * verification, deduplication, and reporting.
 */
import {
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  defineTool,
  getAgentDir,
  type AgentSession,
  type AgentSessionEvent,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import {
  Type,
  type AssistantMessage,
  type Api,
  type Model,
  type TSchema,
  type TextContent,
  type ToolResultMessage,
  type Usage,
} from '@earendil-works/pi-ai';
import type { Span } from '@sentry/node';
import { z } from 'zod';
import type { Effort, ToolConfig, ToolName } from '../../config/schema.js';
import { Sentry } from '../../sentry.js';
import { recordTracedSpan, runConversationId, startInactiveTracedSpan, startTracedSpan, type TraceRecorder } from '../../sentry-trace.js';
import type { UsageStats } from '../../types/index.js';
import { bridgeWardenProviderApiKeyEnv } from '../../utils/index.js';
import { extractJson } from '../haiku.js';
import { isAuthenticationErrorMessage, sanitizeErrorMessage } from '../errors.js';
import {
  type GenAiMessage,
  genAiSpanName,
  genAiToolCallAttributes,
  genAiProviderName,
  genAiUsageAttributes,
  setGenAiInputMessageHashesAttr,
  setGenAiOutputMessagesAttr,
  setGenAiOutputMessagesAttrFromMessages,
  setGenAiSystemInstructionsAttr,
  setGenAiUsageAttrs,
} from '../otel.js';
import { aggregateUsage, emptyUsage } from '../usage.js';
import { InvalidPiModelSelectorError, isPiModelSelector } from './model-selectors.js';
import { isWardenOffline } from '../offline.js';
import { createCheckoutFileTools } from './pi-file-tools.js';
import type {
  AuxiliaryRunRequest,
  AuxiliaryRunResult,
  AuxiliaryTask,
  AuxiliaryTool,
  Runtime,
  SkillRunRequest,
  SkillRunResponse,
  SkillRunResult,
  SkillRunStatus,
  SynthesisRunRequest,
  SynthesisTask,
  WrapUp,
  WrapUpLimit,
} from './types.js';

const READ_ONLY_TOOLS: ToolName[] = ['Read', 'Grep', 'Glob'];
const MUTATING_TOOLS: ToolName[] = ['Write', 'Edit', 'Bash'];
const UNSUPPORTED_TOOLS: ToolName[] = ['WebFetch', 'WebSearch'];
const DEFAULT_PI_PROVIDER_MAX_RETRIES = 2;
const PI_SKILL_PROVIDER_MAX_RETRIES = 0;
/**
 * Default output cap for each skill model turn. Healthy turns stay far below
 * it. Without a cap, Pi requests the model's whole output limit, so a
 * reasoning runaway can spend hundreds of thousands of tokens on one hunk.
 */
const DEFAULT_PI_SKILL_MAX_OUTPUT_TOKENS = 32_000;
/**
 * Default deadline for one skill model turn. Some providers keep reasoning
 * past the requested cap, so this bounds a runaway without trusting the provider.
 */
const DEFAULT_PI_SKILL_TURN_TIMEOUT_MS = 5 * 60_000;
const PI_MODEL_REFRESH_TIMEOUT_MS = 15_000;
/** Most turns of warning a skill run gets before its budget runs out. */
const MAX_WRAP_UP_WARNING_TURNS = 5;
/**
 * Share one network catalog refresh per provider across concurrent Pi prompts.
 * Waiters can stop waiting via their own abort signal without cancelling shared
 * work until the last waiter leaves.
 */
interface ActiveProviderCatalogRefresh {
  controller: AbortController;
  promise: Promise<void>;
  waiters: number;
}

const activeProviderCatalogRefreshes = new Map<string, ActiveProviderCatalogRefresh>();
const PI_TOOL_NAMES: Record<Exclude<ToolName, 'WebFetch' | 'WebSearch'>, string[]> = {
  Read: ['read'],
  Write: ['write'],
  Edit: ['edit'],
  Bash: ['bash'],
  Glob: ['find', 'ls'],
  Grep: ['grep'],
};

interface PiModelSelector {
  provider: string;
  modelId: string;
}

interface PiPromptResult {
  lastAssistant?: AssistantMessage;
  assistantMessages: AssistantMessage[];
  usage: UsageStats;
  sessionId?: string;
  durationMs: number;
  numTurns: number;
  hitMaxTurns: boolean;
  /** A model turn ran past `turnTimeout` and was aborted. */
  turnTimedOut: boolean;
  wrapUp?: WrapUp;
  warnings: string[];
}

interface PiPromptOptions {
  cwd: string;
  skillRoot?: string;
  systemPrompt: string;
  userPrompt: string;
  agentName?: string;
  model?: string;
  legacyAnthropicApiKey?: string;
  toolNames: string[];
  customTools?: ToolDefinition[];
  /**
   * Turn limit. Every run wraps up near it: the agent is warned as it nears the
   * limit and, at the limit, gets one extra turn without tools to answer.
   */
  maxTurns?: number;
  maxTokens?: number;
  effort?: Effort;
  maxRetries?: number;
  /** Deadline for the whole prompt, across every turn. */
  timeout?: number;
  /** Deadline for each model turn, from turn start to the assistant message end. */
  turnTimeout?: number;
  abortController?: AbortController;
  toolDescriptions?: Record<string, string>;
  /** Parent `invoke_agent` span for model-call and tool-execution child spans. */
  parentSpan?: Span;
  /** Recorder used to persist runtime child spans in structured traces. */
  traceRecorder?: TraceRecorder;
}

function errorMessage(error: unknown): string {
  return sanitizeErrorMessage(error instanceof Error ? error.message : String(error));
}

function parseModelSelector(model: string): PiModelSelector {
  if (!isPiModelSelector(model)) {
    throw new InvalidPiModelSelectorError({ option: 'model', model });
  }
  const slashIndex = model.indexOf('/');

  return {
    provider: model.slice(0, slashIndex),
    modelId: model.slice(slashIndex + 1),
  };
}

function legacyApiKeyProvider(model: string | undefined): string | undefined {
  if (!model) {
    return 'anthropic';
  }

  const selector = parseModelSelector(model);
  return selector.provider === 'anthropic' ? 'anthropic' : undefined;
}

/**
 * Combine abort signals without AbortSignal.any (Node < 20.3).
 * Warden's engines field allows Node >= 20.0.0.
 */
function anyAbortSignal(...signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === 'function') {
    return AbortSignal.any(signals);
  }

  const controller = new AbortController();
  const onAbort = (): void => {
    controller.abort();
    for (const signal of signals) {
      signal.removeEventListener('abort', onAbort);
    }
  };

  for (const signal of signals) {
    if (signal.aborted) {
      onAbort();
      break;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  return controller.signal;
}

/**
 * Build a timeout signal without AbortSignal.timeout (Node < 20.3).
 * Same engines window as anyAbortSignal above.
 */
function timeoutAbortSignal(ms: number): AbortSignal {
  if (typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(ms);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, ms);
  // Match Node's AbortSignal.timeout: do not keep the process alive for the deadline alone.
  timer.unref?.();
  return controller.signal;
}

function refreshSignal(abortSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = timeoutAbortSignal(PI_MODEL_REFRESH_TIMEOUT_MS);
  return abortSignal ? anyAbortSignal(abortSignal, timeoutSignal) : timeoutSignal;
}

function waitForSharedRefresh(
  shared: Promise<void>,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (!abortSignal) {
    return shared;
  }
  if (abortSignal.aborted) {
    return Promise.reject(abortSignal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      cleanup();
      reject(abortSignal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    const cleanup = (): void => {
      abortSignal.removeEventListener('abort', onAbort);
    };

    abortSignal.addEventListener('abort', onAbort, { once: true });
    shared.then(
      () => {
        cleanup();
        resolve();
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/**
 * Refresh one provider catalog through Pi, with a deadline and optional caller abort.
 * Concurrent prompts for the same provider share one in-flight network refresh so a
 * cold models-store does not stampede pi.dev. After the shared phase settles, each
 * runtime does a local restore/refresh so its own ModelRuntime overlay is updated.
 * Offline mode (warden.toml defaults.offline, CLI --offline, or WARDEN_OFFLINE)
 * skips the shared network phase and only restores from local cache/builtins.
 */
async function refreshSelectedProviderCatalog(
  modelRuntime: ModelRuntime,
  providerId: string,
  abortSignal?: AbortSignal,
): Promise<void> {
  if (abortSignal?.aborted) {
    throw abortSignal.reason ?? new DOMException('This operation was aborted', 'AbortError');
  }

  if (isWardenOffline()) {
    await modelRuntime.refresh({
      providers: [providerId],
      allowNetwork: false,
      signal: refreshSignal(abortSignal),
    });
    return;
  }

  let active = activeProviderCatalogRefreshes.get(providerId);
  if (!active) {
    const controller = new AbortController();
    const created: ActiveProviderCatalogRefresh = {
      controller,
      promise: undefined as unknown as Promise<void>,
      waiters: 0,
    };
    // Explicit allowNetwork so Warden offline policy owns network access, not Pi env vars.
    // Keep the map entry until the last waiter finishes local restore so late joiners
    // reuse this shared phase instead of starting a redundant network refresh.
    created.promise = modelRuntime.refresh({
      providers: [providerId],
      allowNetwork: true,
      signal: refreshSignal(controller.signal),
    }).then(() => undefined);
    active = created;
    activeProviderCatalogRefreshes.set(providerId, active);
  }

  active.waiters += 1;
  try {
    try {
      await waitForSharedRefresh(active.promise, abortSignal);
    } catch (error) {
      // Shared network failure must not strand this runtime; local restore/refresh
      // below can still recover from models-store or built-ins. Caller aborts exit now.
      if (abortSignal?.aborted) {
        throw error;
      }
    }

    // Shared work (if it succeeded) warmed models-store. Restore into this runtime
    // without another network attempt so failed shared refreshes cannot stampede.
    await modelRuntime.refresh({
      providers: [providerId],
      allowNetwork: false,
      signal: refreshSignal(abortSignal),
    });
  } finally {
    active.waiters -= 1;
    if (active.waiters === 0 && activeProviderCatalogRefreshes.get(providerId) === active) {
      active.controller.abort();
      activeProviderCatalogRefreshes.delete(providerId);
    }
  }
}

async function createModelRuntime(
  model: string | undefined,
  legacyAnthropicApiKey: string | undefined,
  abortSignal?: AbortSignal,
): Promise<ModelRuntime> {
  const modelRuntime = await ModelRuntime.create();
  const selectedProvider = model ? parseModelSelector(model).provider : undefined;
  const legacyProvider = legacyApiKeyProvider(model);
  if (legacyAnthropicApiKey && legacyProvider) {
    await modelRuntime.setRuntimeApiKey(legacyProvider, legacyAnthropicApiKey);
  }
  if (selectedProvider) {
    await refreshSelectedProviderCatalog(modelRuntime, selectedProvider, abortSignal);
  }
  return modelRuntime;
}

/**
 * Optional base-URL override for a provider, from `WARDEN_<PROVIDER>_BASE_URL`.
 *
 * Mirrors the existing `WARDEN_<PROVIDER>_API_KEY` convention, so pointing a provider at
 * an OpenAI-compatible gateway (LiteLLM, a corporate proxy, a self-hosted endpoint) is the
 * same shape of configuration as giving it a key. Unset means the provider's own default,
 * exactly as today.
 */
function providerBaseUrlOverride(provider: string): string | undefined {
  const value = process.env[`WARDEN_${provider.toUpperCase()}_BASE_URL`];
  return value && value.length > 0 ? value : undefined;
}

function providerHeadersOverride(provider: string): Record<string, string> | undefined {
  const envName = `WARDEN_${provider.toUpperCase()}_HEADERS`;
  const value = process.env[envName];
  if (!value) {
    return undefined;
  }

  try {
    return z.record(z.string(), z.string()).parse(JSON.parse(value));
  } catch {
    throw new Error(`${envName} must be a JSON object with string values`);
  }
}

function resolvePiModel(
  model: string | undefined,
  modelRuntime: ModelRuntime,
): Model<Api> | undefined {
  if (!model) {
    return undefined;
  }

  const { provider, modelId } = parseModelSelector(model);
  const resolved = modelRuntime.getModel(provider, modelId);
  if (!resolved) {
    throw new Error(
      `Pi model not found: ${model}. Use provider/model, for example openai/gpt-5.5.`
    );
  }

  const baseUrl = providerBaseUrlOverride(provider);
  const headers = providerHeadersOverride(provider);
  if (!baseUrl && !headers) {
    return resolved;
  }

  return {
    ...resolved,
    ...(baseUrl ? { baseUrl } : {}),
    ...(headers ? { headers: { ...resolved.headers, ...headers } } : {}),
  };
}

function resolvePiSkillTools(
  tools: ToolConfig | undefined,
  allowMutatingTools = false,
): { toolNames: string[]; warnings: string[] } {
  const denied = new Set(tools?.denied ?? []);
  const requested = tools?.allowed ?? READ_ONLY_TOOLS;
  const availableTools = allowMutatingTools
    ? [...READ_ONLY_TOOLS, ...MUTATING_TOOLS]
    : READ_ONLY_TOOLS;
  const toolNames: string[] = [];
  const warnings: string[] = [];

  for (const tool of requested) {
    if (denied.has(tool)) {
      continue;
    }
    if (UNSUPPORTED_TOOLS.includes(tool)) {
      warnings.push(`Pi runtime ignored unsupported tool: ${tool}`);
      continue;
    }
    if (!allowMutatingTools && MUTATING_TOOLS.includes(tool)) {
      warnings.push(`Pi runtime ignored mutating tool without allowMutatingTools: ${tool}`);
      continue;
    }
    if (!availableTools.includes(tool)) {
      continue;
    }

    for (const name of PI_TOOL_NAMES[tool as Exclude<ToolName, 'WebFetch' | 'WebSearch'>]) {
      if (!toolNames.includes(name)) {
        toolNames.push(name);
      }
    }
  }

  return { toolNames, warnings };
}

function isAssistantMessage(message: unknown): message is AssistantMessage {
  return Boolean(
    message
    && typeof message === 'object'
    && (message as { role?: unknown }).role === 'assistant'
  );
}

function textFromAssistant(message: AssistantMessage): string {
  return message.content
    .filter((content): content is TextContent => content.type === 'text')
    .map((content) => content.text)
    .join('');
}

function piUsageToStats(usage: Usage): UsageStats {
  const cacheRead = usage.cacheRead;
  const cacheWrite = usage.cacheWrite;
  return {
    inputTokens: usage.input + cacheRead + cacheWrite,
    outputTokens: usage.output,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheWrite,
    cacheCreation5mInputTokens: cacheWrite,
    cacheCreation1hInputTokens: 0,
    webSearchRequests: 0,
    costUSD: usage.cost.total,
  };
}

function aggregatePiUsage(messages: AssistantMessage[]): UsageStats {
  return aggregateUsage(messages.map((message) => piUsageToStats(message.usage)));
}

function statusFromPiMessage(message: AssistantMessage, hitMaxTurns: boolean): SkillRunStatus {
  if (hitMaxTurns) {
    return 'turn_limit';
  }

  switch (message.stopReason) {
    case 'stop':
      return 'success';
    case 'length':
      return 'output_limit';
    case 'toolUse':
      return 'provider_error';
    case 'error':
      return message.errorMessage && isAuthenticationErrorMessage(message.errorMessage)
        ? 'auth_error'
        : 'provider_error';
    case 'aborted':
      return 'aborted';
    default:
      return 'provider_error';
  }
}

function normalizePiResult(run: PiPromptResult, maxTokens?: number): SkillRunResult | undefined {
  const message = run.lastAssistant;
  if (!message) {
    return undefined;
  }

  const errors = message.errorMessage ? [message.errorMessage] : [];
  let status = statusFromPiMessage(message, run.hitMaxTurns);
  // Some providers report `stop` for a response that used the whole cap. Its
  // text is whatever came before the cut, not an answer.
  if (status === 'success' && maxTokens !== undefined && message.usage.output >= maxTokens) {
    status = 'output_limit';
  }
  if (run.turnTimedOut) {
    // Retried like other provider failures; the abort would otherwise look like a caller cancel.
    status = 'provider_error';
    errors.unshift('Pi model turn ran past its deadline and was stopped.');
  }
  if (status === 'output_limit') {
    const details = [
      `finish_reason=${message.stopReason}`,
      `model=${message.responseModel ?? message.model}`,
      ...(maxTokens !== undefined ? [`max_tokens=${maxTokens}`] : []),
      `output_tokens=${message.usage.output}`,
    ];
    errors.unshift(`Pi response reached the output token limit (${details.join(', ')}). Increase the budget to allow reasoning and a complete answer.`);
  }
  return {
    status,
    text: textFromAssistant(message),
    errors,
    usage: run.usage,
    responseProvider: message.provider,
    responseId: message.responseId,
    responseModel: message.responseModel ?? message.model,
    sessionId: run.sessionId,
    durationMs: run.durationMs,
    numTurns: run.numTurns,
    ...(run.wrapUp ? { wrapUp: run.wrapUp } : {}),
  };
}

/** The limit closest to running out after a tool turn, and how many tool turns it leaves. */
interface LimitHeadroom {
  limit: WrapUpLimit;
  turnsLeft: number;
  /** Warn the agent once turnsLeft reaches this many. */
  warnAt: number;
  describe: string;
  /**
   * What is left of each limit that is set, rounded down and never below zero,
   * one phrase per limit. Turns only today; cost or token phrases join here.
   */
  remaining: string[];
}

/**
 * Find the limit with the least headroom. Only turns exist today; a cost or
 * token limit would project its turnsLeft from per-turn usage here.
 */
function limitHeadroom(numTurns: number, maxTurns: number): LimitHeadroom {
  return {
    limit: 'turns',
    turnsLeft: maxTurns - numTurns,
    // A fifth of the budget, between 1 and MAX_WRAP_UP_WARNING_TURNS, so
    // short budgets still leave room to explore.
    warnAt: Math.max(1, Math.min(MAX_WRAP_UP_WARNING_TURNS, Math.floor(maxTurns / 5))),
    describe: `${maxTurns}-turn budget`,
    remaining: [turnsRemaining(maxTurns - numTurns)],
  };
}

function turnsRemaining(turnsLeft: number): string {
  if (turnsLeft <= 0) return 'no tool turns';
  return `${turnsLeft} ${turnsLeft === 1 ? 'turn' : 'turns'} including this one`;
}

/**
 * Status appended after a tool turn's results once a limit is near, before
 * the next model request, in the format of Pydantic AI's ReportRemainingBudget.
 * It is not shown earlier: announcing the budget up front made agents explore
 * more. Each status is a new message and earlier ones are never rewritten, so
 * the cached prefix stays intact. A wrap-up notice rides in the same message
 * because Pi delivers one steering message per turn.
 */
function budgetMessage(headroom: LimitHeadroom, notice?: string): string {
  const status = `Budget remaining:\n- this run: ${headroom.remaining.join(', ')}`;
  return notice ? `${status}\n\n${notice}` : status;
}

function wrapUpWarningMessage(headroom: LimitHeadroom): string {
  return `You are close to your ${headroom.describe}. Stop exploring: run only the checks a finding you already have depends on, then return your final answer in the required format.`;
}

function finalTurnMessage(headroom: LimitHeadroom): string {
  return `You have reached your ${headroom.describe}. Do not call any more tools. Return your final answer in the required format now, using only the evidence you already gathered. Leave out anything you could not confirm.`;
}

function buildSettingsManager(timeout: number | undefined, maxRetries: number | undefined): SettingsManager {
  const providerMaxRetries = maxRetries ?? DEFAULT_PI_PROVIDER_MAX_RETRIES;
  return SettingsManager.inMemory({
    compaction: { enabled: false },
    retry: {
      // Provider retries are independent from Pi's agent-level transient retry loop.
      enabled: true,
      provider: {
        ...(timeout !== undefined ? { timeoutMs: timeout } : {}),
        maxRetries: providerMaxRetries,
      },
    },
  });
}

type PiToolSpan = ReturnType<typeof startInactiveTracedSpan>;

function setSpanAttributes(span: PiToolSpan, attributes: Record<string, string | number | boolean | string[] | undefined>): void {
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      span.setAttribute(key, value);
    }
  }
}

async function promptWithTimeout(
  session: AgentSession,
  userPrompt: string,
  timeout: number | undefined,
): Promise<void> {
  const prompt = session.prompt(userPrompt, { expandPromptTemplates: false });
  if (timeout === undefined) {
    await prompt;
    return;
  }

  let timeoutId: NodeJS.Timeout | undefined;
  let timedOut = false;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutId = setTimeout(() => {
      timedOut = true;
      reject(new Error(`Pi runtime timed out after ${timeout}ms`));
    }, timeout);
  });

  try {
    await Promise.race([prompt, timeoutPromise]);
  } catch (error) {
    if (timedOut) {
      await session.abort();
    }
    throw error;
  } finally {
    if (timeoutId) {
      clearTimeout(timeoutId);
    }
  }
}

async function runPiPrompt(options: PiPromptOptions): Promise<PiPromptResult> {
  const warnings: string[] = [];
  bridgeWardenProviderApiKeyEnv();
  const modelRuntime = await createModelRuntime(
    options.model,
    options.legacyAnthropicApiKey,
    options.abortController?.signal,
  );
  const model = resolvePiModel(options.model, modelRuntime);
  const settingsManager = buildSettingsManager(options.timeout, options.maxRetries);
  const agentDir = getAgentDir();
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: options.systemPrompt,
  });
  await resourceLoader.reload();

  let session: AgentSession | undefined;
  const assistantMessages: AssistantMessage[] = [];
  let agentEndMessages: unknown[] | undefined;
  let lastAssistant: AssistantMessage | undefined;
  let numTurns = 0;
  let hitMaxTurns = false;
  let turnTimedOut = false;
  let turnTimer: NodeJS.Timeout | undefined;
  let wrapUp: WrapUp | undefined;
  const maxTurns = options.maxTurns;
  const startedAt = Date.now();
  const activeToolSpans = new Map<string, PiToolSpan>();
  const conversationMessages: GenAiMessage[] = [{ role: 'user', content: options.userPrompt }];
  // Pi uses cwd for path resolution but does not treat it as a filesystem boundary.
  // Same-name custom tools override its built-ins, so file access stays in the checkout.
  const customTools = options.customTools ?? [];
  const customToolNames = new Set(customTools.map((tool) => tool.name));
  const checkoutFileTools = createCheckoutFileTools(
    options.cwd,
    options.toolNames.filter((toolName) => !customToolNames.has(toolName)),
    options.skillRoot,
  );
  const sessionCustomTools = [...customTools, ...checkoutFileTools];

  const buildToolAttributes = (args: {
    toolName: string;
    toolCallId?: string;
    input?: unknown;
    result?: unknown;
    isError?: boolean;
  }): Record<string, string | number | boolean | string[] | undefined> =>
    genAiToolCallAttributes({
      agentName: options.agentName,
      toolName: args.toolName,
      toolDescription: options.toolDescriptions?.[args.toolName],
      toolCallId: args.toolCallId,
      toolType: 'function',
      arguments: args.input,
      result: args.result,
      isError: args.isError,
    });

  function startToolSpan(event: { toolCallId: string; toolName: string; args: unknown }): void {
    try {
      const parentSpan = options.parentSpan ?? Sentry.getActiveSpan();
      const span = startInactiveTracedSpan({
        op: 'gen_ai.execute_tool',
        name: `execute_tool ${event.toolName}`,
        ...(parentSpan && { parentSpan }),
        attributes: buildToolAttributes({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          input: event.args,
        }),
      });
      activeToolSpans.set(event.toolCallId, span);
    } catch {
      // Telemetry should never break the workflow.
    }
  }

  function finishToolSpan(event: {
    toolCallId: string;
    toolName: string;
    result: unknown;
    isError: boolean;
  }): void {
    try {
      const parentSpan = options.parentSpan ?? Sentry.getActiveSpan();
      const span = activeToolSpans.get(event.toolCallId) ?? startInactiveTracedSpan({
        op: 'gen_ai.execute_tool',
        name: `execute_tool ${event.toolName}`,
        ...(parentSpan && { parentSpan }),
      });
      activeToolSpans.delete(event.toolCallId);
      setSpanAttributes(span, buildToolAttributes({
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        result: event.result,
        isError: event.isError,
      }));
      if (event.isError) {
        span.setAttribute('error.type', 'tool_error');
      }
      span.end();
      recordTracedSpan(span, options.traceRecorder);
    } catch {
      // Telemetry should never break the workflow.
    }
  }

  function finishOpenToolSpans(errorType: string): void {
    for (const span of activeToolSpans.values()) {
      try {
        span.setAttribute('error.type', errorType);
        span.end();
        recordTracedSpan(span, options.traceRecorder);
      } catch {
        // Telemetry should never break the workflow.
      }
    }
    activeToolSpans.clear();
  }

  // Unix seconds, the unit Sentry span start and end times take.
  let turnStartedAt: number | undefined;
  let assistantEndedAt: number | undefined;

  function recordTurnSpan(
    message: AssistantMessage,
    toolResults: ToolResultMessage[] | undefined,
  ): void {
    const outputMessage: GenAiMessage = {
      role: message.role,
      content: message.content,
      finishReason: message.stopReason,
    };
    const followUpMessages = toolResults ?? [];
    const requestModel = options.model ?? message.model ?? message.responseModel;

    try {
      const usageAttrs = genAiUsageAttributes(piUsageToStats(message.usage));
      // turn_end fires after the turn's tools run, so time the span from
      // turn_start to the assistant message_end instead of from now.
      const span = startInactiveTracedSpan({
        op: 'gen_ai.chat',
        name: genAiSpanName('chat', requestModel),
        ...(options.parentSpan ? { parentSpan: options.parentSpan } : {}),
        ...(turnStartedAt !== undefined ? { startTime: turnStartedAt } : {}),
        attributes: {
          'gen_ai.operation.name': 'chat',
          'gen_ai.provider.name': message.provider ?? genAiProviderName('pi', options.model),
          ...(options.agentName ? { 'gen_ai.agent.name': options.agentName } : {}),
          ...(requestModel ? { 'gen_ai.request.model': requestModel } : {}),
          'gen_ai.response.model': message.responseModel ?? message.model,
          ...usageAttrs,
        },
      });
      setGenAiInputMessageHashesAttr(span, conversationMessages);
      setGenAiOutputMessagesAttrFromMessages(span, [outputMessage]);
      span.end(assistantEndedAt);
      recordTracedSpan(span, options.traceRecorder);
    } catch {
      // Telemetry should never break the workflow.
    }

    conversationMessages.push(outputMessage, ...followUpMessages);
  }

  try {
    const result = await createAgentSession({
      cwd: options.cwd,
      agentDir,
      modelRuntime,
      model,
      thinkingLevel: options.effort,
      tools: options.toolNames,
      noTools: options.toolNames.length === 0 ? 'all' : undefined,
      customTools: sessionCustomTools.length > 0 ? sessionCustomTools : undefined,
      resourceLoader,
      sessionManager: SessionManager.inMemory(options.cwd),
      settingsManager,
    });
    session = result.session;
    if (options.maxTokens !== undefined) {
      // Preserve Pi's provider/auth wrapper while forwarding the caller's cap.
      // Otherwise structured calls silently use the model's full output limit.
      const stream = session.agent.streamFunction.bind(session.agent);
      session.agent.streamFunction = (model, context, streamOptions) => stream(model, context, {
        ...streamOptions,
        maxTokens: options.maxTokens,
      });
    }
    if (result.modelFallbackMessage) {
      warnings.push(result.modelFallbackMessage);
    }

    const agent = session.agent;
    // Pi delivers steering before the next model call, appended after the
    // cached prefix. Queue it on the agent directly: session.steer() is async,
    // and this listener must finish first.
    const steer = (text: string): void => {
      agent.steer({ role: 'user', content: [{ type: 'text', text }], timestamp: Date.now() });
    };

    const turnTimeout = options.turnTimeout;
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
      if (event.type === 'turn_start') {
        turnStartedAt = Date.now() / 1000;
        assistantEndedAt = undefined;
        if (turnTimeout !== undefined) {
          clearTimeout(turnTimer);
          turnTimer = setTimeout(() => {
            turnTimedOut = true;
            void session?.abort();
          }, turnTimeout);
        }
      } else if (event.type === 'message_end' && isAssistantMessage(event.message)) {
        clearTimeout(turnTimer);
        assistantEndedAt = Date.now() / 1000;
        if (
          hitMaxTurns
          && lastAssistant?.stopReason === 'toolUse'
          && event.message.stopReason === 'aborted'
        ) {
          return;
        }
        assistantMessages.push(event.message);
        lastAssistant = event.message;
      } else if (event.type === 'agent_end') {
        agentEndMessages = [...event.messages];
      } else if (event.type === 'tool_execution_start') {
        startToolSpan(event);
      } else if (event.type === 'tool_execution_end') {
        finishToolSpan(event);
      } else if (event.type === 'turn_end') {
        if (isAssistantMessage(event.message)) {
          recordTurnSpan(event.message, event.toolResults);
        }
        numTurns++;
        if (
          maxTurns === undefined
          || !isAssistantMessage(event.message)
          || event.message.stopReason !== 'toolUse'
        ) {
          return;
        }
        // The final turn already ran and still called tools: hard stop.
        if (wrapUp?.stage === 'final_turn') {
          hitMaxTurns = true;
          lastAssistant = event.message;
          void session?.abort();
          return;
        }
        const headroom = limitHeadroom(numTurns, maxTurns);
        if (headroom.turnsLeft <= 0) {
          // Tools stay defined and tool_choice stays unchanged: changing either
          // invalidates the provider's cached message prefix.
          wrapUp = { stage: 'final_turn', limit: headroom.limit };
          steer(budgetMessage(headroom, finalTurnMessage(headroom)));
        } else if (headroom.turnsLeft <= headroom.warnAt) {
          // Say nothing about the budget until the limit is near, then count
          // down each turn. The first status carries the wrap-up warning.
          const notice = wrapUp ? undefined : wrapUpWarningMessage(headroom);
          wrapUp = { stage: 'warned', limit: headroom.limit };
          steer(budgetMessage(headroom, notice));
        }
      }
    });

    const abortSignal = options.abortController?.signal;
    const onAbort = (): void => {
      void session?.abort();
    };
    abortSignal?.addEventListener('abort', onAbort, { once: true });

    try {
      if (abortSignal?.aborted) {
        await session.abort();
      } else {
        await promptWithTimeout(session, options.userPrompt, options.timeout);
      }
    } finally {
      clearTimeout(turnTimer);
      abortSignal?.removeEventListener('abort', onAbort);
      unsubscribe();
    }
  } finally {
    finishOpenToolSpans('aborted');
    session?.dispose();
  }

  // A final turn that answers with nothing leaves no findings to keep, so it
  // fails like a run that never got the final turn.
  if (
    wrapUp?.stage === 'final_turn'
    && lastAssistant?.stopReason === 'stop'
    && textFromAssistant(lastAssistant).trim() === ''
  ) {
    hitMaxTurns = true;
  }

  if (!lastAssistant && agentEndMessages) {
    for (const message of agentEndMessages) {
      if (isAssistantMessage(message)) {
        assistantMessages.push(message);
        lastAssistant = message;
      }
    }
  }

  return {
    lastAssistant,
    assistantMessages,
    usage: aggregatePiUsage(assistantMessages),
    sessionId: session?.sessionId,
    durationMs: Date.now() - startedAt,
    numTurns,
    hitMaxTurns,
    turnTimedOut,
    ...(wrapUp ? { wrapUp } : {}),
    warnings,
  };
}

function toStructuredPrompt<T>(
  kind: 'auxiliary' | 'synthesis',
  task: AuxiliaryTask | SynthesisTask | undefined,
  schema: z.ZodType<T>,
): string {
  const jsonSchema = z.toJSONSchema(schema);
  return [
    `You are Warden's ${kind} structured-output runtime.`,
    task ? `Task: ${task}` : undefined,
    'Return only valid JSON. Do not include markdown fences, commentary, or surrounding prose.',
    'The JSON must match this schema:',
    JSON.stringify(jsonSchema, null, 2),
  ].filter((line): line is string => line !== undefined).join('\n\n');
}

function toPiCustomTools(
  tools: AuxiliaryTool[] | undefined,
  executeTool: ((name: string, input: Record<string, unknown>) => Promise<string>) | undefined,
): ToolDefinition[] | undefined {
  if (!tools || tools.length === 0) {
    return undefined;
  }

  return tools.map((tool) => defineTool({
    name: tool.name,
    label: tool.name,
    description: tool.description ?? '',
    promptSnippet: `${tool.name}: ${tool.description ?? 'custom tool'}`,
    parameters: Type.Unsafe(tool.inputSchema as TSchema),
    async execute(_toolCallId, params) {
      const result = await (executeTool ?? (async () => ''))(tool.name, params as Record<string, unknown>);
      return {
        content: [{ type: 'text', text: result }],
        details: { tool: tool.name },
      };
    },
  }));
}

function toolDescriptionsByName(tools: AuxiliaryTool[] | undefined): Record<string, string> | undefined {
  const descriptions = Object.fromEntries(
    (tools ?? [])
      .filter((tool): tool is AuxiliaryTool & { description: string } =>
        typeof tool.description === 'string' && tool.description.length > 0
      )
      .map((tool) => [tool.name, tool.description]),
  );

  return Object.keys(descriptions).length > 0 ? descriptions : undefined;
}

/** Record which limit, if any, made a run wrap up. */
function setWrapUpAttrs(span: Span, wrapUp: WrapUp | undefined): void {
  if (wrapUp) {
    span.setAttribute('warden.sdk.wrap_up', wrapUp.stage);
    span.setAttribute('warden.sdk.wrap_up.limit', wrapUp.limit);
  }
}

async function runStructured<T>(
  request: {
    kind: 'auxiliary' | 'synthesis';
    task?: AuxiliaryTask | SynthesisTask;
    agentName?: string;
    apiKey?: string;
    prompt: string;
    schema: z.ZodType<T>;
    model?: string;
    effort?: Effort;
    maxTokens?: number;
    timeout?: number;
    maxRetries?: number;
    tools?: AuxiliaryTool[];
    executeTool?: (name: string, input: Record<string, unknown>) => Promise<string>;
    maxIterations?: number;
  }
): Promise<AuxiliaryRunResult<T>> {
  const customTools = toPiCustomTools(request.tools, request.executeTool);
  const systemPrompt = toStructuredPrompt(request.kind, request.task, request.schema);
  const toolNames = customTools?.map((tool) => tool.name) ?? [];
  const toolDescriptions = toolDescriptionsByName(request.tools);

  return startTracedSpan(
    {
      op: 'gen_ai.invoke_agent',
      name: genAiSpanName('invoke_agent', request.agentName),
      attributes: {
        'gen_ai.operation.name': 'invoke_agent',
        'gen_ai.provider.name': genAiProviderName('pi', request.model),
        ...(request.agentName ? { 'gen_ai.agent.name': request.agentName } : {}),
        ...(request.task ? { 'warden.ai.task': request.task } : {}),
        ...(request.model ? { 'gen_ai.request.model': request.model } : {}),
        ...(request.maxTokens !== undefined ? { 'gen_ai.request.max_tokens': request.maxTokens } : {}),
        'gen_ai.output.type': 'json',
      },
    },
    async (span) => {
      setGenAiSystemInstructionsAttr(span, systemPrompt);
      setGenAiInputMessageHashesAttr(span, [{ role: 'user', content: request.prompt }]);

      try {
        const run = await runPiPrompt({
          cwd: process.cwd(),
          systemPrompt,
          userPrompt: request.prompt,
          agentName: request.agentName,
          model: request.model,
          effort: request.effort,
          legacyAnthropicApiKey: request.apiKey,
          toolNames,
          customTools,
          toolDescriptions,
          maxTurns: request.maxIterations,
          maxTokens: request.maxTokens,
          maxRetries: request.maxRetries,
          timeout: request.timeout,
          parentSpan: span,
        });
        const result = normalizePiResult(run, request.maxTokens);
        if (!result) {
          span.setAttribute('error.type', 'missing_response');
          return { success: false, error: 'Pi runtime returned no response', usage: run.usage };
        }

        if (run.lastAssistant?.provider) {
          span.setAttribute('gen_ai.provider.name', run.lastAssistant.provider);
        }
        setGenAiUsageAttrs(span, result.usage);
        if (result.responseId) {
          span.setAttribute('gen_ai.response.id', result.responseId);
        }
        if (result.responseModel) {
          span.setAttribute('gen_ai.response.model', result.responseModel);
        }
        span.setAttribute('gen_ai.response.finish_reasons', [run.lastAssistant?.stopReason ?? result.status]);
        setGenAiOutputMessagesAttr(span, result.text, run.lastAssistant?.stopReason ?? result.status);
        setWrapUpAttrs(span, result.wrapUp);

        if (result.status !== 'success') {
          span.setAttribute('error.type', result.status);
          return {
            success: false,
            error: result.errors.join('; ') || `Pi runtime execution failed: ${result.status}`,
            usage: result.usage,
          };
        }

        const json = extractJson(result.text);
        if (!json) {
          span.setAttribute('error.type', 'invalid_json');
          return { success: false, error: 'No JSON found in response', usage: result.usage };
        }

        const parsed = JSON.parse(json);
        const validated = request.schema.safeParse(parsed);
        if (!validated.success) {
          span.setAttribute('error.type', 'validation_error');
          return { success: false, error: `Validation failed: ${validated.error.message}`, usage: result.usage };
        }

        return { success: true, data: validated.data, usage: result.usage };
      } catch (error) {
        span.setAttribute('error.type', error instanceof Error ? error.name : '_OTHER');
        return { success: false, error: errorMessage(error), usage: emptyUsage() };
      }
    },
  );
}

export const piRuntime: Runtime = {
  name: 'pi',

  async runSkill(request: SkillRunRequest): Promise<SkillRunResponse> {
    const {
      systemPrompt,
      userPrompt,
      repoPath,
      apiKey,
      options,
      skillName,
      tools,
      allowMutatingTools,
    } = request;
    const {
      maxTurns = 50,
      maxOutputTokens = DEFAULT_PI_SKILL_MAX_OUTPUT_TOKENS,
      turnTimeoutMs = DEFAULT_PI_SKILL_TURN_TIMEOUT_MS,
      model,
      effort,
      abortController,
    } = options;
    const skillTools = resolvePiSkillTools(tools, allowMutatingTools);

    return startTracedSpan(
      {
        op: 'gen_ai.invoke_agent',
        name: genAiSpanName('invoke_agent', skillName),
        ...(request.parentSpan ? { parentSpan: request.parentSpan } : {}),
        attributes: {
          'gen_ai.operation.name': 'invoke_agent',
          'gen_ai.provider.name': genAiProviderName('pi', model),
          'gen_ai.agent.name': skillName,
          ...(model ? { 'gen_ai.request.model': model } : {}),
          'gen_ai.request.max_tokens': maxOutputTokens,
          'warden.request.max_turns': maxTurns,
        },
      },
      async (span) => {
        setGenAiSystemInstructionsAttr(span, systemPrompt);
        setGenAiInputMessageHashesAttr(span, [{ role: 'user', content: userPrompt }]);

        try {
          const run = await runPiPrompt({
            cwd: repoPath,
            skillRoot: request.skillRoot,
            systemPrompt,
            userPrompt,
            agentName: skillName,
            model,
            legacyAnthropicApiKey: apiKey,
            toolNames: skillTools.toolNames,
            maxTurns,
            maxTokens: maxOutputTokens,
            turnTimeout: turnTimeoutMs,
            effort,
            maxRetries: PI_SKILL_PROVIDER_MAX_RETRIES,
            abortController,
            parentSpan: span,
            traceRecorder: request.traceRecorder,
          });
          run.warnings.unshift(...skillTools.warnings);
          const result = normalizePiResult(run, maxOutputTokens);

          if (result) {
            if (run.lastAssistant?.provider) {
              span.setAttribute('gen_ai.provider.name', run.lastAssistant.provider);
            }
            setGenAiUsageAttrs(span, result.usage);
            if (result.responseId) {
              span.setAttribute('gen_ai.response.id', result.responseId);
            }
            if (result.responseModel) {
              span.setAttribute('gen_ai.response.model', result.responseModel);
            }
            span.setAttribute('gen_ai.response.finish_reasons', [run.lastAssistant?.stopReason ?? result.status]);
            if (result.text) {
              setGenAiOutputMessagesAttr(span, result.text, run.lastAssistant?.stopReason ?? result.status);
            }
            if (result.status !== 'success') {
              span.setAttribute('error.type', result.status);
            }
            const conversationId = runConversationId(result.sessionId);
            if (conversationId) {
              span.setAttribute('gen_ai.conversation.id', conversationId);
            }
            if (result.durationMs !== undefined) {
              span.setAttribute('warden.sdk.duration_ms', result.durationMs);
            }
            if (result.numTurns !== undefined) {
              span.setAttribute('warden.sdk.num_turns', result.numTurns);
            }
            setWrapUpAttrs(span, result.wrapUp);
          }

          return {
            result,
            stderr: run.warnings.join('\n') || undefined,
          };
        } catch (error) {
          const message = errorMessage(error);
          if (isAuthenticationErrorMessage(message)) {
            span.setAttribute('error.type', 'auth_error');
            return { authError: message };
          }
          span.setAttribute('error.type', error instanceof Error ? error.name : '_OTHER');
          throw error;
        }
      },
      request.traceRecorder,
    );
  },

  async runAuxiliary<T>(request: AuxiliaryRunRequest<T>): Promise<AuxiliaryRunResult<T>> {
    return runStructured({ kind: 'auxiliary', ...request });
  },

  async runSynthesis<T>(request: SynthesisRunRequest<T>): Promise<AuxiliaryRunResult<T>> {
    return runStructured({ kind: 'synthesis', ...request });
  },
};
