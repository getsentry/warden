import type { Finding, UsageStats, SkippedFile, RetryConfig, ErrorCode, HunkFailure, HunkTrace } from '../types/index.js';
import type { HunkWithContext } from '../diff/index.js';
import type { ChunkingConfig, Effort, IgnoreConfig, ScanConfig } from '../config/schema.js';
import type { RuntimeName } from './runtimes/index.js';
import type { ProviderFailureCircuitBreaker } from './circuit-breaker.js';
import type { AsyncWorkQueue } from '../utils/index.js';
import type { PluginHunk, WardenPlugin } from '@sentry/warden-plugin-api';

/** A single auxiliary usage entry, keyed by agent name (e.g. 'extraction', 'dedup'). */
export interface AuxiliaryUsageEntry {
  agent: string;
  usage: UsageStats;
  model?: string;
  runtime?: RuntimeName;
}

export interface FindingProcessingEvent {
  stage: 'dedupe' | 'verification' | 'merge' | 'fix_gate';
  action: 'dropped' | 'rejected' | 'revised' | 'merged' | 'stripped_fix';
  finding: Finding;
  reason?: string;
  replacement?: Finding;
}

/** Default concurrency for hunk analysis (standalone SDK usage only). */
export const DEFAULT_ANALYSIS_CONCURRENCY = 5;

/** Threshold in characters above which to warn about large prompts (~25k tokens) */
export const LARGE_PROMPT_THRESHOLD_CHARS = 100000;

/** Result from analyzing a single hunk */
export interface HunkAnalysisResult {
  findings: Finding[];
  usage: UsageStats;
  /** Whether the hunk analysis failed (SDK error, API error, etc.) */
  failed: boolean;
  /** Whether findings extraction failed (JSON parse error, both tiers failed) */
  extractionFailed: boolean;
  /** Error message if extraction failed */
  extractionError?: string;
  /** Preview of the output that failed to parse */
  extractionPreview?: string;
  /** Error code when `failed: true` (analysis-path failure). */
  failureCode?: ErrorCode;
  /** Human-readable error when `failed: true`. */
  failureMessage?: string;
  /** Retry attempts made before giving up (analysis failures only). */
  attempts?: number;
  /** Usage from auxiliary LLM calls (e.g., extraction repair) */
  auxiliaryUsage?: AuxiliaryUsageEntry[];
  /** Optional runtime trace captured for this hunk. */
  trace?: HunkTrace;
  /** Model that actually answered this hunk, from the live API response. */
  responseModel?: string;
}

/** Result from one completed chunk, suitable for durable run logging. */
export interface ChunkAnalysisResult {
  filename: string;
  model?: string;
  index: number;
  total: number;
  lineRange: string;
  findings: Finding[];
  usage: UsageStats;
  durationMs: number;
  failed: boolean;
  extractionFailed: boolean;
  failureCode?: ErrorCode;
  failureMessage?: string;
  extractionError?: string;
  extractionPreview?: string;
  auxiliaryUsage?: AuxiliaryUsageEntry[];
  /** Optional runtime trace captured for this chunk. */
  trace?: HunkTrace;
}

/**
 * Callbacks for progress reporting during skill execution.
 */
export interface SkillRunnerCallbacks {
  /** Start time of the skill execution (for elapsed time calculations) */
  skillStartTime?: number;
  onFileStart?: (file: string, index: number, total: number) => void;
  onHunkStart?: (file: string, hunkNum: number, totalHunks: number, lineRange: string) => void;
  onHunkComplete?: (file: string, hunkNum: number, findings: Finding[], usage: UsageStats) => void;
  onFileComplete?: (file: string, index: number, total: number) => void;
  /** Called when a prompt exceeds the large prompt threshold */
  onLargePrompt?: (file: string, lineRange: string, chars: number, estimatedTokens: number) => void;
  /** Called with prompt size info in debug mode */
  onPromptSize?: (file: string, lineRange: string, systemChars: number, userChars: number, totalChars: number, estimatedTokens: number) => void;
  /** Called when a retry attempt is made (verbose mode) */
  onRetry?: (file: string, lineRange: string, attempt: number, maxRetries: number, error: string, delayMs: number) => void;
  /** Called when findings extraction fails (both regex and LLM fallback failed) */
  onExtractionFailure?: (file: string, lineRange: string, error: string, preview: string) => void;
  /** Called with extraction result details (debug mode) */
  onExtractionResult?: (file: string, lineRange: string, findingsCount: number, method: 'regex' | 'llm' | 'none') => void;
  /** Called when a finding is dropped, revised, merged, or otherwise changed after analysis. */
  onFindingProcessing?: (event: FindingProcessingEvent) => void;
  /** Called when hunk analysis fails (SDK error, API error, abort) */
  onHunkFailed?: (file: string, lineRange: string, error: string) => void;
}

export interface SkillRunnerOptions {
  apiKey?: string;
  maxTurns?: number;
  /** Lines of context to include around each hunk */
  contextLines?: number;
  /** Process hunks in parallel (default: true) */
  parallel?: boolean;
  /** Max concurrent hunk analyses when parallel=true (default: 5) */
  concurrency?: number;
  /** Delay before queued analyses start after the first concurrent wave (default: 0) */
  batchDelayMs?: number;
  /** Model to use for analysis (e.g., 'openai/gpt-5.5'). Uses SDK default if not specified. */
  model?: string;
  /** Effort level to use for analysis. Uses the runtime-specific default if not specified. */
  effort?: Effort;
  /** Runtime backend for all model-backed execution. Defaults to Pi. */
  runtime?: RuntimeName;
  /** Model to use for auxiliary structured model calls. Uses runtime default if not specified. */
  auxiliaryModel?: string;
  /** Effort level for auxiliary structured model calls. Uses the runtime-specific default if omitted. */
  auxiliaryEffort?: Effort;
  /** Model to use for post-analysis synthesis/consolidation. Falls back to auxiliaryModel when not specified. */
  synthesisModel?: string;
  /** Progress callbacks */
  callbacks?: SkillRunnerCallbacks;
  /** Abort controller for cancellation on SIGINT */
  abortController?: AbortController;
  /** Shared circuit breaker for run-scoped auth/provider failures */
  circuitBreaker?: ProviderFailureCircuitBreaker;
  /** Path to Claude Code CLI executable. Required in CI environments when using the Claude runtime. */
  pathToClaudeCodeExecutable?: string;
  /** Retry configuration for transient API failures */
  retry?: RetryConfig;
  /** Enable verbose logging for retry attempts */
  verbose?: boolean;
  /** Max number of "other files" to list in hunk prompts for PR context (default: 50, 0 disables) */
  maxContextFiles?: number;
  /** Global file ignore policy applied before scan limits and chunking. */
  ignore?: IgnoreConfig;
  /** Global scan limits applied after ignore filtering. */
  scan?: ScanConfig;
  /** Chunking configuration for file patterns and coalescing. */
  chunking?: AnalysisChunkingConfig;
  /** Raw hunk indexes per file to leave out because an earlier run already reviewed them. */
  skipHunks?: SkipHunks;
  /** Max retries for auxiliary structured model calls (extraction repair, merging, dedup, fix evaluation). Default: 5 */
  auxiliaryMaxRetries?: number;
  /** Verify candidate findings in a second read-only pass. Defaults to true. */
  verifyFindings?: boolean;
  /** Run post-analysis verification, merge, and suggested-fix quality gates. Defaults to true. */
  postProcessFindings?: boolean;
  /** Name of the trigger that initiated this run, when applicable. */
  triggerName?: string;
  /** Capture per-hunk runtime traces in structured run output. Defaults to false. */
  captureTraces?: boolean;
  /** Quoted, lower-authority repository history admitted by the optional memory service. */
  historicalEvidence?: string;
  /** Plugins registered for this run. A plugin's hooks apply only to the skills it ships. */
  plugins?: readonly WardenPlugin[];
  /** Queue shared with other work in the run, which limits concurrent model calls. Defaults to a queue of `concurrency`. */
  analysisQueue?: AsyncWorkQueue;
  /** Set when a plugin reviewer runs this skill through `warden.runSkill`. Its name tags the trace. */
  reviewer?: string;
}

/** Raw hunk indexes (in patch order) to leave out of analysis, keyed by filename. */
export type SkipHunks = ReadonlyMap<string, ReadonlySet<number>>;

export type AnalysisChunkingConfig = Pick<ChunkingConfig, 'filePatterns' | 'coalesce'>;

/**
 * A file prepared for analysis with its hunks.
 */
export interface PreparedFile {
  filename: string;
  hunks: HunkWithContext[];
}

/**
 * Options for preparing files for analysis.
 */
export interface PrepareFilesOptions {
  /** Lines of context to include around each hunk */
  contextLines?: number;
  /** Global file ignore policy applied before scan limits and chunking */
  ignore?: IgnoreConfig;
  /** Global scan limits applied after ignore filtering */
  scan?: ScanConfig;
  /** Chunking configuration for file patterns and coalescing */
  chunking?: AnalysisChunkingConfig;
  /** Files read even when built-in ignores or scan budgets would drop them; user ignores still apply. */
  alwaysScan?: (filename: string) => boolean;
  /** Raw hunk indexes per file to leave out because an earlier run already reviewed them */
  skipHunks?: SkipHunks;
  /** A plugin `select` hook. It sees each raw hunk the run would read and returns false to leave it out. */
  select?: (hunk: PluginHunk) => boolean;
}

/**
 * Result from preparing files for analysis.
 */
export interface PrepareFilesResult {
  /** Files prepared for analysis */
  files: PreparedFile[];
  /** Files skipped by scan policy, ignore policy, or chunking rules */
  skippedFiles: SkippedFile[];
  /** Raw hunks that `options.select` left out. Set only when it was given. */
  selectSkippedHunks?: number;
}

/**
 * Callbacks for per-file analysis progress.
 */
export interface FileAnalysisCallbacks {
  skillStartTime?: number;
  onHunkStart?: (hunkNum: number, totalHunks: number, lineRange: string) => void;
  onHunkComplete?: (hunkNum: number, findings: Finding[], usage: UsageStats) => void;
  onChunkComplete?: (chunk: ChunkAnalysisResult) => void;
  /** Called when a prompt exceeds the large prompt threshold */
  onLargePrompt?: (lineRange: string, chars: number, estimatedTokens: number) => void;
  /** Called with prompt size info in debug mode */
  onPromptSize?: (lineRange: string, systemChars: number, userChars: number, totalChars: number, estimatedTokens: number) => void;
  /** Called when a retry attempt is made (verbose mode) */
  onRetry?: (lineRange: string, attempt: number, maxRetries: number, error: string, delayMs: number) => void;
  /** Called when findings extraction fails (both regex and LLM fallback failed) */
  onExtractionFailure?: (lineRange: string, error: string, preview: string) => void;
  /** Called with extraction result details (debug mode) */
  onExtractionResult?: (lineRange: string, findingsCount: number, method: 'regex' | 'llm' | 'none') => void;
  /** Called when hunk analysis fails (SDK error, API error, abort) */
  onHunkFailed?: (lineRange: string, error: string) => void;
}

/**
 * Result from analyzing a single file.
 */
export interface FileAnalysisResult {
  filename: string;
  findings: Finding[];
  usage: UsageStats;
  /** Number of hunks that failed to analyze */
  failedHunks: number;
  /** Number of hunks where findings extraction failed */
  failedExtractions: number;
  /** Per-hunk failure details (analysis + extraction), in execution order. */
  hunkFailures: HunkFailure[];
  /** Usage from auxiliary LLM calls across all hunks */
  auxiliaryUsage?: AuxiliaryUsageEntry[];
  /** Optional runtime traces captured for analyzed hunks. */
  traces?: HunkTrace[];
  /** Models that actually answered this file's hunks, from the live API responses. */
  responseModels?: string[];
}

/**
 * Callbacks for prompt size reporting during hunk analysis.
 */
export interface HunkAnalysisCallbacks {
  lineRange: string;
  onLargePrompt?: (lineRange: string, chars: number, estimatedTokens: number) => void;
  onPromptSize?: (lineRange: string, systemChars: number, userChars: number, totalChars: number, estimatedTokens: number) => void;
  onRetry?: (lineRange: string, attempt: number, maxRetries: number, error: string, delayMs: number) => void;
  onExtractionFailure?: (lineRange: string, error: string, preview: string) => void;
  /** Called with extraction result details (debug mode) */
  onExtractionResult?: (lineRange: string, findingsCount: number, method: 'regex' | 'llm' | 'none') => void;
  /** Called when hunk analysis fails (SDK error, API error, abort) */
  onHunkFailed?: (lineRange: string, error: string) => void;
}
