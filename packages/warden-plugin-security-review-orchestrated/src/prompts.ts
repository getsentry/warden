import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ReviewFile, ReviewPullRequest } from '@sentry/warden-plugin-api';
import { lineCounts } from './diff.js';
import type { Question } from './parse.js';

/** The skill whose criteria every pass in this plugin reviews against. */
export const SKILL = 'security-review';

/**
 * The skill's reference files and the changed paths each one is for, as the
 * skill's own table lists them.
 */
const REFERENCES: readonly { file: string; matches: (path: string) => boolean }[] = [
  { file: 'javascript-typescript.md', matches: (path) => /\.[cm]?[jt]sx?$/.test(path) },
  { file: 'python.md', matches: (path) => /\.pyi?$/.test(path) },
  { file: 'github-workflows.md', matches: (path) => /(^|\/)\.github\/(workflows|actions)\//.test(path) || /(^|\/)action\.ya?ml$/.test(path) },
];

/** The skill's instructions and the text of its reference files. */
export interface Criteria {
  instructions: string;
  references: ReadonlyMap<string, string>;
}

/**
 * Read the shipped skill's instructions and references. The plugin API runs
 * skills but does not hand their text to a plugin, and an agent cannot read
 * files under the plugin's `skills/` directory, so the plugin reads its own
 * copy and puts the matching references in the prompt.
 */
export function loadCriteria(root: string): Criteria {
  const dir = join(root, 'skills', SKILL);
  const raw = readFileSync(join(dir, 'SKILL.md'), 'utf8');
  const instructions = raw.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
  const references = new Map(REFERENCES.map(({ file }) => [file, readFileSync(join(dir, 'references', file), 'utf8').trim()]));
  return { instructions, references };
}

const FINDING_SHAPE = `{"severity": "high|medium|low", "confidence": "high|medium|low", "title": "...", "description": "...", "location": {"path": "path/in/repo.ts", "startLine": 10, "endLine": 12}, "verification": "- bullet\\n- bullet"}`;

/** The criteria, with the references that match `paths` written out in full. */
function criteriaSection(criteria: Criteria, paths: readonly string[]): string {
  const matching = REFERENCES.filter(({ matches }) => paths.some(matches))
    .map(({ file }) => `<reference file="references/${file}">\n${criteria.references.get(file) ?? ''}\n</reference>`);
  const references = matching.length > 0
    ? `<references>\nThe references that match this change are below. Do not read them from disk.\n\n${matching.join('\n\n')}\n</references>`
    : '<references>\nNo reference file matches this change.\n</references>';
  return `<criteria>
Report only what these criteria cover:

${criteria.instructions}
</criteria>

${references}`;
}

function pullRequestSection(pr: ReviewPullRequest): string {
  const body = pr.body?.trim();
  return `<pull_request>
Title: ${pr.title || '(none)'}
${body ? `Description:\n${body.length > 4000 ? `${body.slice(0, 4000)}\n[cut]` : body}` : 'Description: (none)'}
</pull_request>`;
}

/** What each changed file is and where it is reviewed, so one pass knows the rest of the change exists. */
export function fileListSection(files: readonly { file: ReviewFile; note: string }[]): string {
  const rows = files.map(({ file, note }) => {
    const { added, removed } = lineCounts(file.hunks);
    return `- ${file.path} (${file.status}, +${added}/-${removed}) ${note}`;
  });
  return `<changed_files>\n${rows.join('\n')}\n</changed_files>`;
}

/** System prompt for the lead reviewer, who reads the whole diff and owns the verdict. */
export function leadSystemPrompt(criteria: Criteria, maxQuestions: number, paths: readonly string[]): string {
  return `<role>
You are the lead security reviewer for this change. You read the diff yourself, follow the code paths that matter, and decide what is a real, exploitable vulnerability. You are the one who understands the change: do not leave judgment to anyone else.
</role>

${criteriaSection(criteria, paths)}

<method>
1. Read the whole diff first. Note every place where untrusted input, a security boundary, or a dangerous sink appears.
2. Rank those leads by how likely they are to be real and how bad they would be. Spend your tool calls on the top ones: read the callers, guards, validators, and helpers that decide exploitability.
3. Report a finding only when you have shown the source, the sink or missing guard, the boundary, and the impact.
4. A lead you could not settle, and that could change your verdict, becomes a question for a specialist. Ask about one location and one concern, through one lens such as "authorization" or "path handling". Most reviews need zero or one question. Never ask more than ${maxQuestions}. Do not ask about something you already reported or ruled out.
5. Be honest about coverage. If you did not examine part of the diff closely, list its file under "skipped" so it gets its own review.
</method>

<output>
Answer with one JSON object and nothing else:
{"findings": [${FINDING_SHAPE}], "questions": [{"path": "...", "startLine": 10, "endLine": 20, "lens": "...", "question": "..."}], "skipped": [{"path": "...", "reason": "..."}]}

- "location.path" is a changed file. "startLine" is a numbered line in the diff. If the root cause is in code the diff calls, anchor to the changed line that reaches it and name the real location in the description.
- "description" is one short sentence for a public PR comment. Put the evidence trace in "verification" as 2-5 short bullets of code facts.
- Each list can be empty.
</output>`;
}

/** User prompt for the lead reviewer of one group of the diff. */
export function leadUserPrompt(pr: ReviewPullRequest, fileList: string, diff: string, group: { index: number; count: number }): string {
  const scope = group.count > 1
    ? `This change is too large for one pass, so it is reviewed in ${group.count} parts. You review part ${group.index + 1}: the files marked "in this part". Other parts get their own lead reviewer. You can still read any file in the repository.`
    : 'You review the whole change.';
  return `${pullRequestSection(pr)}

${fileList}

<scope>
${scope}
</scope>

<diff>
Each line shows its new-side line number, then the diff marker.

${diff}
</diff>`;
}

/** System prompt for a specialist that answers one question from the lead reviewer. */
export function specialistSystemPrompt(criteria: Criteria, lens: string, paths: readonly string[]): string {
  return `<role>
You are a security specialist. A lead reviewer read this change and has one open question for you. Look at it through the lens of ${lens}. Answer only that question. Read the code that decides it; do not review the rest of the change.
</role>

${criteriaSection(criteria, paths)}

<output>
Answer with one JSON object and nothing else:
{"findings": [${FINDING_SHAPE}]}

- Report a finding only when you have proven it under the criteria. If the code is safe, return {"findings": []}.
- "location.path" is a changed file and "startLine" is a numbered line in the diff you were shown.
- "description" is one short sentence. Put the evidence in "verification".
</output>`;
}

/** User prompt for one specialist question. */
export function specialistUserPrompt(pr: ReviewPullRequest, question: Question, diff: string): string {
  const lines = question.endLine ? `${question.startLine}-${question.endLine}` : String(question.startLine);
  return `${pullRequestSection(pr)}

<question>
Location: ${question.path}:${lines}
Lens: ${question.lens}
${question.question}
</question>

<diff>
The part of the diff around the question. Each line shows its new-side line number.

${diff}
</diff>`;
}

/** System prompt for the short pass over parts the lead reviewer did not get to. */
export function sweepSystemPrompt(criteria: Criteria, paths: readonly string[]): string {
  return `<role>
You are a security reviewer doing a short pass over part of a change that has not been reviewed yet. Keep it brief: read the diff, check only the leads that look exploitable, and stop.
</role>

${criteriaSection(criteria, paths)}

<output>
Answer with one JSON object and nothing else:
{"findings": [${FINDING_SHAPE}]}

- Report a finding only when you have proven it under the criteria. Otherwise return {"findings": []}.
- "location.path" is a changed file and "startLine" is a numbered line in the diff.
- "description" is one short sentence. Put the evidence in "verification".
</output>`;
}

/** User prompt for one sweep. */
export function sweepUserPrompt(pr: ReviewPullRequest, diff: string): string {
  return `${pullRequestSection(pr)}

<diff>
Each line shows its new-side line number.

${diff}
</diff>`;
}
