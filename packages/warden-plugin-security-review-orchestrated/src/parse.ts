import type { Confidence, FindingLocation, ReviewFile, ReviewFinding, Severity } from '@sentry/warden-plugin-api';
import { newRange } from './diff.js';

/** An open question the lead reviewer hands to a specialist. */
export interface Question {
  path: string;
  startLine: number;
  endLine?: number;
  /** The angle to look from, such as `authorization` or `path handling`. */
  lens: string;
  question: string;
}

/** A part of the diff the lead reviewer says it did not examine closely. */
interface Skipped {
  path: string;
  reason: string;
}

/** What one agent answered, after cleanup. */
export interface AgentAnswer {
  findings: ReviewFinding[];
  questions: Question[];
  skipped: Skipped[];
}

/**
 * The first JSON object in `text` that parses: the whole text, a fenced
 * block, or an object inside prose. Undefined when there is none.
 */
function extractJsonObject(text: string): unknown {
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    // Fall through to scanning for an object.
  }
  for (let start = trimmed.indexOf('{'); start !== -1; start = trimmed.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < trimmed.length; i++) {
      const char = trimmed[i];
      if (escaped) {
        escaped = false;
      } else if (inString) {
        if (char === '\\') escaped = true;
        else if (char === '"') inString = false;
      } else if (char === '"') {
        inString = true;
      } else if (char === '{') {
        depth++;
      } else if (char === '}' && --depth === 0) {
        try {
          return JSON.parse(trimmed.slice(start, i + 1));
        } catch {
          break;
        }
      }
    }
  }
  return undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
  const number = typeof value === 'string' ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number) && number >= 1 ? Math.floor(number) : undefined;
}

function level<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  const lowered = typeof value === 'string' ? value.trim().toLowerCase() : undefined;
  return allowed.find((option) => option === lowered);
}

/**
 * Resolve a path the model wrote to a changed file: exact, without `./`, or
 * the one changed file it is a suffix of. Undefined when none matches.
 */
function resolvePath(raw: string, files: readonly ReviewFile[]): ReviewFile | undefined {
  const path = raw.replace(/^\.\//, '').replace(/^\/+/, '');
  const exact = files.find((file) => file.path === path);
  if (exact) return exact;
  const matches = files.filter((file) => path.endsWith(`/${file.path}`) || file.path.endsWith(`/${path}`));
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * Move a line into the nearest hunk of `file`, as Warden's hunk prompt asks
 * a skill to do. Findings outside the diff cannot be posted inline.
 */
function snapToDiff(file: ReviewFile, line: number): number {
  let best = line;
  let distance = Infinity;
  for (const hunk of file.hunks) {
    const { start, end } = newRange(hunk);
    if (line >= start && line <= end) return line;
    const nearest = line < start ? start : end;
    if (Math.abs(nearest - line) < distance) {
      distance = Math.abs(nearest - line);
      best = nearest;
    }
  }
  return best;
}

function location(raw: unknown, files: readonly ReviewFile[]): FindingLocation | undefined {
  const value = record(raw);
  const rawPath = text(value?.['path']);
  const startLine = positiveInt(value?.['startLine']);
  if (!rawPath || startLine === undefined) return undefined;
  const file = resolvePath(rawPath, files);
  if (!file) return { path: rawPath, startLine };
  const start = snapToDiff(file, startLine);
  const endLine = positiveInt(value?.['endLine']);
  const end = endLine !== undefined && endLine >= start ? snapToDiff(file, endLine) : undefined;
  return { path: file.path, startLine: start, ...(end !== undefined && end > start ? { endLine: end } : {}) };
}

/** Clean one finding the model wrote. Undefined when it lacks a title or description. */
function toFinding(raw: unknown, files: readonly ReviewFile[]): ReviewFinding | undefined {
  const value = record(raw);
  const title = text(value?.['title']);
  const description = text(value?.['description']);
  if (!title || !description) return undefined;
  const severity: Severity = level(value?.['severity'], ['high', 'medium', 'low'] as const) ?? 'medium';
  const confidence: Confidence | undefined = level(value?.['confidence'], ['high', 'medium', 'low'] as const);
  const verification = text(value?.['verification']);
  const where = location(value?.['location'], files);
  return {
    severity,
    ...(confidence && { confidence }),
    title,
    description,
    ...(verification && { verification }),
    ...(where && { location: where }),
  };
}

function toQuestion(raw: unknown, files: readonly ReviewFile[]): Question | undefined {
  const value = record(raw);
  const question = text(value?.['question']);
  const rawPath = text(value?.['path']);
  const startLine = positiveInt(value?.['startLine']);
  const file = rawPath ? resolvePath(rawPath, files) : undefined;
  if (!question || !file || startLine === undefined) return undefined;
  const endLine = positiveInt(value?.['endLine']);
  return {
    path: file.path,
    startLine,
    ...(endLine !== undefined && endLine >= startLine ? { endLine } : {}),
    lens: text(value?.['lens']) ?? 'security',
    question,
  };
}

function toSkipped(raw: unknown, files: readonly ReviewFile[]): Skipped | undefined {
  const value = record(raw);
  const rawPath = text(value?.['path']) ?? text(raw);
  const file = rawPath ? resolvePath(rawPath, files) : undefined;
  return file ? { path: file.path, reason: text(value?.['reason']) ?? 'not examined' } : undefined;
}

function list<T>(raw: unknown, convert: (item: unknown) => T | undefined): T[] {
  return Array.isArray(raw) ? raw.flatMap((item) => convert(item) ?? []) : [];
}

/**
 * Read an agent's JSON answer. Undefined when the text has no JSON object
 * with a `findings` list, so the caller can treat the run as failed.
 */
export function parseAnswer(textAnswer: string, files: readonly ReviewFile[]): AgentAnswer | undefined {
  const value = record(extractJsonObject(textAnswer));
  if (!value || !Array.isArray(value['findings'])) return undefined;
  return {
    findings: list(value['findings'], (item) => toFinding(item, files)),
    questions: list(value['questions'], (item) => toQuestion(item, files)),
    skipped: list(value['skipped'], (item) => toSkipped(item, files)),
  };
}
