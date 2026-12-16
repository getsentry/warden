/**
 * Runtime contract for model-backed providers.
 *
 * Warden's analysis pipeline builds prompts, handles retry policy, parses
 * findings, and aggregates report data. Runtime interfaces are backend
 * capabilities underneath that pipeline. Runtimes expose skill execution,
 * auxiliary model tasks, and synthesis tasks.
 *
 * Runtime implementations are responsible for backend-specific execution
 * details such as model identifiers, stream events, authentication side
 * channels, stderr/diagnostics, telemetry attributes, tool loops, and usage
 * normalization. Callers should be able to switch runtimes without changing
 * hunk parsing, extraction repair, deduplication, fix gates, or reporting.
 */
import { z } from 'zod';
import type { Span } from '@sentry/node';
import type { Effort, ToolConfig } from '../../config/schema.js';
import type { TraceRecorder } from '../../sentry-trace.js';
import type { UsageStats } from '../../types/index.js';

export const RuntimeNameSchema = z.enum(['claude', 'pi']);
export type RuntimeName = z.infer<typeof RuntimeNameSchema>;

export type SkillRunStatus =
  | 'success'
  | 'provider_error'
  | 'auth_error'
  | 'turn_limit'
  | 'output_limit'
  | 'budget_limit'
  | 'aborted'
  | 'structured_output_error';

/** Run limit that can make an agent wrap up. Cost and token limits can join later. */
export type WrapUpLimit = 'turns';

/**
 * How a run wrapped up near a limit. `warned` means it was told to wrap up and
 * finished on its own. `final_turn` means it reached the limit and answered in
 * one extra turn without tools.
 */
export interface WrapUp {
  stage: 'warned' | 'final_turn';
  limit: WrapUpLimit;
}

export interface SkillRunOptions {
  maxTurns?: number;
  model?: string;
  effort?: Effort;
  /** Output token cap for each model turn. */
  maxOutputTokens?: number;
  /** Deadline in ms for each model turn. */
  turnTimeoutMs?: number;
  abortController?: AbortController;
}

export interface SkillRunRequest {
  /** Optional legacy Anthropic API key, used only when a runtime targets Anthropic-compatible models. */
  apiKey?: string;
  systemPrompt: string;
  userPrompt: string;
  repoPath: string;
  skillName: string;
  /** Resolved skill directory whose scripts, references, and assets may be read. */
  skillRoot?: string;
  options: SkillRunOptions;
  tools?: ToolConfig;
  /**
   * Allow explicitly requested mutating tools for trusted internal writer tasks.
   * Normal skill analysis keeps this false so hunks remain read-only.
   */
  allowMutatingTools?: boolean;
  /** Optional parent span used to attach runtime telemetry to a hunk trace. */
  parentSpan?: Span;
  /** Optional recorder used to persist runtime child spans in structured traces. */
  traceRecorder?: TraceRecorder;
  /** Provider-specific settings consumed only by the selected runtime adapter. */
  providerOptions?: unknown;
}

export interface SkillRunResult {
  status: SkillRunStatus;
  text: string;
  errors: string[];
  usage: UsageStats;
  /** Provider reported by the runtime for this response, when available. */
  responseProvider?: string;
  responseId?: string;
  responseModel?: string;
  sessionId?: string;
  durationMs?: number;
  durationApiMs?: number;
  numTurns?: number;
  /** Set when a run limit shaped how the run ended. */
  wrapUp?: WrapUp;
}

export interface SkillRunResponse {
  result?: SkillRunResult;
  /** Authentication error surfaced by the runtime, if available out-of-band. */
  authError?: string;
  /** Captured runtime stderr or diagnostics for clearer failures. */
  stderr?: string;
}

export interface AuxiliaryTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
}

export type AuxiliaryTask =
  | 'extraction'
  | 'deduplication'
  | 'fix_evaluation'
  | 'eval_judge'
  | 'reviewer_ask'
  | 'reviewer_decide';

export type SynthesisTask =
  | 'consolidation'
  | 'skill_build';

export type AuxiliaryRunResult<T> =
  | { success: true; data: T; usage: UsageStats }
  | { success: false; error: string; usage: UsageStats };

interface AuxiliaryRunRequestBase<T> {
  task: AuxiliaryTask;
  /** Skill or agent name that owns this auxiliary call, when available. */
  agentName?: string;
  apiKey?: string;
  prompt: string;
  schema: z.ZodType<T>;
  model?: string;
  effort?: Effort;
  maxTokens?: number;
  timeout?: number;
  maxRetries?: number;
}

interface AuxiliaryRunRequestWithoutTools<T> extends AuxiliaryRunRequestBase<T> {
  tools?: undefined;
  executeTool?: undefined;
  maxIterations?: undefined;
}

interface AuxiliaryRunRequestWithTools<T> extends AuxiliaryRunRequestBase<T> {
  tools: AuxiliaryTool[];
  executeTool: (name: string, input: Record<string, unknown>) => Promise<string>;
  maxIterations?: number;
}

export type AuxiliaryRunRequest<T> = AuxiliaryRunRequestWithoutTools<T> | AuxiliaryRunRequestWithTools<T>;

export interface SynthesisRunRequest<T> {
  task: SynthesisTask;
  /** Skill or agent name that owns this synthesis call, when available. */
  agentName?: string;
  apiKey?: string;
  prompt: string;
  schema: z.ZodType<T>;
  model?: string;
  effort?: Effort;
  maxTokens?: number;
  timeout?: number;
  maxRetries?: number;
}

export interface Runtime {
  readonly name: RuntimeName;
  runSkill(request: SkillRunRequest): Promise<SkillRunResponse>;
  runAuxiliary<T>(request: AuxiliaryRunRequest<T>): Promise<AuxiliaryRunResult<T>>;
  runSynthesis<T>(request: SynthesisRunRequest<T>): Promise<AuxiliaryRunResult<T>>;
}
