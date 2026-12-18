import { readFile, realpath, stat } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { z } from 'zod';
import { InlineReferenceSchema, type InlineReference, type SkillDefinition } from '../config/schema.js';
import { matchGlob } from '../triggers/matcher.js';

/** Largest reference file a skill can inline into its prompt. */
const MAX_INLINE_REFERENCE_BYTES = 32 * 1024;

const InlineReferencesFrontmatterSchema = z.array(InlineReferenceSchema.omit({ content: true }).strict());

/**
 * Load the `inline-references` frontmatter of a SKILL.md: references under
 * the skill's `references/` directory that Warden puts in the prompt when the
 * reviewed file matches one of their `files` globs, so the agent does not
 * spend a turn reading them. Returns undefined when the field is absent.
 *
 * Throws on a malformed field or an unreadable reference, so a skill that
 * declares references never runs without them.
 */
export async function loadInlineReferences(
  raw: unknown,
  rootDir: string,
  skillPath: string
): Promise<InlineReference[] | undefined> {
  if (raw === undefined || raw === null) return undefined;

  const parsed = InlineReferencesFrontmatterSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `Invalid 'inline-references' in ${skillPath}: expected a list of { path, files } entries`
    );
  }

  // Anchor to the real skill directory, not the real references/ directory,
  // so a symlinked references/ cannot reach files outside the skill.
  const referencesDir = join(await realpath(rootDir), 'references');

  return Promise.all(parsed.data.map(async ({ path, files }) => {
    const resolved = await realpath(join(rootDir, path)).catch(() => undefined);
    const file = resolved?.startsWith(referencesDir + sep) ? resolved : undefined;
    if (!file || !(await stat(file)).isFile()) {
      throw new Error(`Inline reference ${path} in ${skillPath} is not a file under references/`);
    }
    // Check the bytes read, not the reported size: some files report zero.
    const content = await readFile(file);
    if (content.byteLength > MAX_INLINE_REFERENCE_BYTES) {
      throw new Error(
        `Inline reference ${path} in ${skillPath} is ${content.byteLength} bytes; the limit is ${MAX_INLINE_REFERENCE_BYTES}`
      );
    }
    return { path, files, content: content.toString('utf-8').trim() };
  }));
}

/** The skill's inline references whose `files` globs match `filename`. */
export function matchInlineReferences(skill: SkillDefinition, filename: string): InlineReference[] {
  return (skill.inlineReferences ?? []).filter((reference) =>
    reference.files.some((pattern) => matchGlob(pattern, filename))
  );
}
