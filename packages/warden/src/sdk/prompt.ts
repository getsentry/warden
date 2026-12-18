import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { SkillDefinition } from '../config/schema.js';
import { SKILL_RESOURCE_DIRECTORIES } from '../skills/resources.js';
import { matchInlineReferences } from '../skills/inline-references.js';
import { formatHunkForAnalysis, type HunkWithContext } from '../diff/index.js';
import {
  buildChangedFilesSection,
  buildJsonOutputSection,
  buildPullRequestContextSection,
  joinPromptSections,
  type PromptPRContext,
} from './prompt-sections.js';

export type PRPromptContext = PromptPRContext;

/**
 * Builds the system prompt for hunk-based analysis.
 *
 * The result depends only on the skill and which of its inline references
 * match `filename`, so hunks of the same kind of file send the same system
 * prompt and share its provider prompt cache. Matched references go last, so
 * every file kind still shares the skill prefix. Put per-run or per-hunk
 * content in the user prompt instead.
 *
 * Future enhancement: Could have the agent output a structured `contextAssessment`
 * (applicationType, trustBoundaries, filesChecked) to cache across hunks, allow
 * user overrides, or build analytics. Not implemented since we don't consume it yet.
 */
export function buildHunkSystemPrompt(skill: SkillDefinition, filename?: string): string {
  const sections = [
    `<role>
You are a code analysis agent for Warden. You evaluate code changes against specific skill criteria and report findings ONLY when the code violates or conflicts with those criteria. You do not perform general code review or report issues outside the skill's scope.
</role>`,

    `<evidence>
Before reporting a finding:
1. Read the relevant source code to understand the full context
2. Trace through the code path — follow imports, base classes, and indirect references, not just the immediate file
3. Verify your assumptions — confirm the issue exists, don't infer from incomplete information
4. Ensure the finding references lines within the hunk being analyzed
5. Document the evidence trace in the 'verification' field of each finding
</evidence>`,

    `<skill_instructions>
The following defines the ONLY criteria you should evaluate. Do not report findings outside this scope:

${skill.prompt}
</skill_instructions>`,

    buildJsonOutputSection(`
Example response format:
{"findings": [{"id": "example-1", "severity": "medium", "confidence": "high", "title": "Issue title", "description": "Description", "location": {"path": "file.ts", "startLine": 10}, "verification": "- \`startRun()\` passes the changed value into \`finishRun()\`.\\n- The caller does not guard this case before calling \`startRun()\`."}]}

Full schema:
{
  "findings": [
    {
      "id": "unique-identifier",
      "severity": "high|medium|low",
      "confidence": "high|medium|low",
      "title": "Short, specific title naming the broken behavior or risk (e.g. 'wasFailFastAborted never detects fail-fast abort')",
      "description": "Visible inline PR comment. Use one short, direct sentence whenever possible; two only if needed for the fix or impact.",
      "location": {
        "path": "path/to/file.ts",
        "startLine": 10,
        "endLine": 15
      },
      "verification": "Required. Evidence for the public Evidence block. Write 2-5 short Markdown bullets tracing the concrete code path, guard, condition, or behavior that makes the finding real. Use function/file names when useful. Do not use checklist labels, generic reasoning, or restate the description."
    }
  ]
}

Requirements:
- Return valid JSON starting with {"findings":
- "findings" array can be empty if no issues found
- "location.path" is auto-filled from context - just provide startLine (and optionally endLine). Omit location entirely for general findings not about a specific line.
- "location.startLine" MUST be within the hunk line range (shown in the "## Hunk" header). If the issue originates in surrounding code, anchor to the nearest changed line in the hunk and note the actual location in the description.
- "confidence" reflects how certain you are this is a real issue given the codebase context
- "description" is rendered directly in GitHub inline comments. Keep it brief and actionable, usually one sentence.
- Put the concrete evidence trace in "verification", not "description".
- Write "verification" as evidence, not reasoning: facts from the code path, guards, conditions, and observed behavior that make the finding believable.
- Do not format "verification" as any labeled checklist or template.
- Do not include severity, confidence, finding ID, skill name, or generic review framing in "description".
- Focus your analysis on the code changes in the hunk. Surrounding context and tool results are for understanding only -- all findings must reference lines within the hunk range.
`),
  ];

  const resources = buildSkillResourcesSection(skill);
  if (resources) sections.push(resources);

  const references = filename ? buildInlineReferencesSection(skill, filename) : undefined;
  if (references) sections.push(references);

  return sections.join('\n\n');
}

function buildInlineReferencesSection(skill: SkillDefinition, filename: string): string | undefined {
  const references = matchInlineReferences(skill, filename);
  if (references.length === 0) return undefined;
  const bodies = references.map((reference) =>
    `<reference path="${reference.path}">\n${reference.content}\n</reference>`
  );
  return `<loaded_references>
These skill references match the file under review and are already loaded. Do not read them again.

${bodies.join('\n\n')}
</loaded_references>`;
}

/** Advertise resolved skill resources consistently to analysis and verification. */
export function buildSkillResourcesSection(skill: SkillDefinition): string | undefined {
  const { rootDir } = skill;
  if (!rootDir) return undefined;
  const resourceDirs = SKILL_RESOURCE_DIRECTORIES.filter((dir) => existsSync(join(rootDir, dir)));
  if (resourceDirs.length === 0) return undefined;
  const dirList = resourceDirs.map((d) => `${d}/`).join(', ');
  return `<skill_resources>
This skill is located at: ${rootDir}
You can read files from ${dirList} subdirectories using the Read tool with the full path.
</skill_resources>`;
}

/**
 * Builds the user prompt for a single hunk.
 */
export function buildHunkUserPrompt(
  skill: SkillDefinition,
  hunkCtx: HunkWithContext,
  prContext?: PRPromptContext,
  historicalEvidence?: string
): string {
  return joinPromptSections([
    `<task>
Analyze this code change according to the "${skill.name}" skill criteria.
</task>`,
    historicalEvidence,
    buildPullRequestContextSection(prContext),
    buildChangedFilesSection(prContext, hunkCtx.filename),
    formatHunkForAnalysis(hunkCtx),
    `<scope_reminder>
Only report findings that are explicitly covered by the skill instructions. Do not report general code quality issues, bugs, or improvements unless the skill specifically asks for them. Return an empty findings array if no issues match the skill's criteria.
</scope_reminder>`,
  ]);
}
