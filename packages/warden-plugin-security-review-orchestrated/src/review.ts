import type {
  ReviewFile,
  ReviewFinding,
  ReviewHunk,
  ReviewPullRequest,
  ReviewResult,
  WardenPlugin,
  WardenToolkit,
} from '@sentry/warden-plugin-api';
import { fileUnits, packUnits, skipReason, type DiffUnit } from './diff.js';
import type { OrchestratedOptions } from './options.js';
import { parseAnswer, type AgentAnswer, type Question } from './parse.js';
import {
  SKILL,
  fileListSection,
  leadSystemPrompt,
  leadUserPrompt,
  loadCriteria,
  specialistSystemPrompt,
  specialistUserPrompt,
  sweepSystemPrompt,
  sweepUserPrompt,
  type Criteria,
} from './prompts.js';

type Warden = WardenToolkit<OrchestratedOptions>;

/** Lead passes, specialists, and sweeps that run at once. Warden's own queue still limits model calls. */
const POOL_SIZE = 4;

/**
 * Errors that must stop the whole run, as Warden's own loop stops on them: a
 * bad login, or a cancelled run. A runtime can reject a cancelled call with a
 * raw `AbortError` that carries no Warden error code.
 */
function isFatal(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  return error.name === 'WardenAuthenticationError' || error.name === 'AbortError' || code === 'auth_failed' || code === 'aborted';
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? `${code}: ${error.message}` : error.message;
}

/** Run tasks a few at a time. A task that would start past the budget gets `skip` instead. */
async function pool<T>(tasks: readonly (() => Promise<T>)[], overBudget: () => boolean, skip: (index: number) => T): Promise<T[]> {
  const results: T[] = new Array(tasks.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) {
      const index = next++;
      const task = tasks[index];
      if (!task) continue;
      results[index] = overBudget() ? skip(index) : await task();
    }
  };
  await Promise.all(Array.from({ length: Math.min(POOL_SIZE, tasks.length) }, worker));
  return results;
}

/**
 * Run one agent and read its JSON answer. A reply that is not JSON gets one
 * cheap rewrite into JSON before the pass counts as failed.
 */
async function askAgent(
  warden: Warden,
  files: readonly ReviewFile[],
  label: string,
  prompt: string,
  options: { system: string; maxTurns: number; effort?: 'low' },
): Promise<AgentAnswer | undefined> {
  try {
    const reply = await warden.runAgent(prompt, options);
    const answer = parseAnswer(reply, files);
    if (answer) return answer;
    warden.log(`${label}: reply was not JSON, asking for a rewrite`);
    const rewritten = await warden.ask(
      `Rewrite this security review as one JSON object with "findings", "questions", and "skipped" lists, keeping every finding's fields. Answer with the JSON only.\n\n${reply.slice(0, 60_000)}`,
    );
    const repaired = parseAnswer(rewritten, files);
    if (!repaired) warden.log(`${label}: rewrite was not JSON either`);
    return repaired;
  } catch (error) {
    if (isFatal(error)) throw error;
    warden.log(`${label} failed: ${describeError(error)}`);
    return undefined;
  }
}

/** The units that show the lines a question is about, or the nearest one in its file. */
function unitsFor(question: Question, units: readonly DiffUnit[]): DiffUnit[] {
  const inFile = units.filter((unit) => unit.file.path === question.path);
  const end = question.endLine ?? question.startLine;
  const overlapping = inFile.filter((unit) => unit.ranges.some((range) => range.start <= end && range.end >= question.startLine));
  if (overlapping.length > 0) return overlapping;
  const distance = (unit: DiffUnit): number =>
    Math.min(...unit.ranges.map((range) => Math.min(Math.abs(range.start - question.startLine), Math.abs(range.end - question.startLine))));
  const nearest = [...inFile].sort((a, b) => distance(a) - distance(b))[0];
  return nearest ? [nearest] : [];
}

/** One question per location and lens, in the order the lead reviewers asked them. */
function distinctQuestions(questions: readonly Question[]): Question[] {
  const seen = new Set<string>();
  return questions.filter((question) => {
    const key = `${question.path}:${question.startLine}:${question.lens.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface Plan {
  /** Hunks to review, by file, after skipping reviewed and generated ones. */
  units: DiffUnit[];
  groups: DiffUnit[][];
  /** Files left out of the review, with why. */
  notes: Map<string, string>;
}

/** Decide what to review and how to split it into lead passes. No model calls. */
function plan(pr: ReviewPullRequest, warden: Warden): Plan {
  const notes = new Map<string, string>();
  const units: DiffUnit[] = [];
  for (const file of pr.files) {
    const hunks = file.hunks.filter((hunk) => !hunk.reviewedBefore);
    if (hunks.length === 0) {
      notes.set(file.path, 'reviewed before');
      continue;
    }
    const reason = skipReason(file);
    if (reason) {
      notes.set(file.path, `not reviewed: ${reason}`);
      continue;
    }
    units.push(...fileUnits(file, hunks, warden.options.maxDiffChars, (f, h) => warden.slice(f, h)));
  }
  return { units, groups: packUnits(units, warden.options.maxDiffChars), notes };
}

/** The changed-files list one lead pass sees: its own files, the other parts, and what was left out. */
function fileListFor(pr: ReviewPullRequest, groups: readonly DiffUnit[][], index: number, notes: ReadonlyMap<string, string>): string {
  const partOf = new Map<string, number[]>();
  groups.forEach((group, i) => {
    for (const unit of group) partOf.set(unit.file.path, [...(partOf.get(unit.file.path) ?? []), i]);
  });
  return fileListSection(pr.files.map((file) => {
    const parts = partOf.get(file.path);
    if (!parts) return { file, note: `[${notes.get(file.path) ?? 'not reviewed'}]` };
    if (groups.length === 1) return { file, note: '' };
    const here = parts.includes(index);
    const others = parts.filter((part) => part !== index).map((part) => part + 1);
    const note = here
      ? `[in this part${others.length > 0 ? `; other hunks in part ${others.join(', ')}` : ''}]`
      : `[part ${others.join(', ')}]`;
    return { file, note };
  }));
}

/**
 * The orchestrated security review. One lead agent reads the whole diff,
 * or one per part when it does not fit, and returns findings plus a few open
 * questions. Each question goes to a specialist that reads only the code
 * around it. Parts no lead pass reviewed get a short sweep, or stay out of
 * `covered` so the next push reviews them. Everything goes through
 * `warden.verify`.
 */
export async function orchestratedReview(
  this: WardenPlugin<OrchestratedOptions>,
  pr: ReviewPullRequest,
  warden: Warden,
): Promise<ReviewResult> {
  if (!this.root) throw new Error(`Warden plugin "${this.name}" needs its root to read its skill`);
  const criteria: Criteria = loadCriteria(this.root);
  const options = warden.options;
  const overBudget = (): boolean => warden.spent().costUSD >= options.maxCostUSD;
  const { units, groups, notes } = plan(pr, warden);
  warden.log(`plan: ${units.length} units in ${groups.length} lead passes; ${notes.size} files left out`);

  const uncovered = new Set<ReviewHunk>();
  const findings: ReviewFinding[] = [];
  const sweeps: DiffUnit[] = [];
  const questions: Question[] = [];

  // Lead passes. A part that fails or is past the budget gets a sweep below.
  const leads = await pool(
    groups.map((group, index) => async () => askAgent(
      warden,
      pr.files,
      `lead ${index + 1}/${groups.length}`,
      leadUserPrompt(pr, fileListFor(pr, groups, index, notes), group.map((unit) => unit.text).join('\n\n'), { index, count: groups.length }),
      { system: leadSystemPrompt(criteria, options.maxQuestions, group.map((unit) => unit.file.path)), maxTurns: options.leadMaxTurns },
    )),
    overBudget,
    () => undefined,
  );
  leads.forEach((answer, index) => {
    const group = groups[index] ?? [];
    if (!answer) {
      sweeps.push(...group);
      return;
    }
    findings.push(...answer.findings);
    questions.push(...answer.questions);
    const skipped = new Set(answer.skipped.map((entry) => entry.path));
    sweeps.push(...group.filter((unit) => skipped.has(unit.file.path)));
    warden.log(`lead ${index + 1}: ${answer.findings.length} findings, ${answer.questions.length} questions, ${skipped.size} files skipped`);
  });

  // Sweeps first, since they cover parts nobody has read, then the lead's questions.
  const asked = distinctQuestions(questions).slice(0, options.maxQuestions);
  const followUps = [
    ...sweeps.map((unit) => ({ kind: 'sweep' as const, unit })),
    ...asked.map((question) => ({ kind: 'question' as const, question })),
  ];
  const answers = await pool(
    followUps.map((task) => async () => {
      if (task.kind === 'sweep') {
        return askAgent(warden, pr.files, `sweep ${task.unit.file.path}`, sweepUserPrompt(pr, task.unit.text), {
          system: sweepSystemPrompt(criteria, [task.unit.file.path]),
          maxTurns: options.sweepMaxTurns,
          effort: 'low',
        });
      }
      const diff = unitsFor(task.question, units).map((unit) => unit.text).join('\n\n');
      return askAgent(warden, pr.files, `specialist ${task.question.lens}`, specialistUserPrompt(pr, task.question, diff), {
        system: specialistSystemPrompt(criteria, task.question.lens, [task.question.path]),
        maxTurns: options.specialistMaxTurns,
      });
    }),
    overBudget,
    () => undefined,
  );
  answers.forEach((answer, index) => {
    const task = followUps[index];
    if (answer) {
      findings.push(...answer.findings);
    } else if (task?.kind === 'sweep') {
      // Nobody reviewed these hunks, so the next push reviews them again.
      for (const hunk of task.unit.hunks) uncovered.add(hunk);
    }
  });
  if (followUps.length > 0) {
    warden.log(`follow-ups: ${sweeps.length} sweeps, ${asked.length} questions; spent $${warden.spent().costUSD.toFixed(4)}`);
  }

  // Throw only when no pass finished at all. A failed part of a hunk that
  // another part already reviewed leaves the hunk uncovered, not the run failed.
  const finished = leads.some(Boolean) || answers.some(Boolean);
  if (units.length > 0 && !finished) {
    throw new Error(`Warden plugin "${this.name}" could not review any part of the change`);
  }

  return {
    findings: await warden.verify(findings, SKILL),
    covered: pr.files.map((file) => ({ ...file, hunks: file.hunks.filter((hunk) => !uncovered.has(hunk)) })),
  };
}
