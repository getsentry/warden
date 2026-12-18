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

  const referencesDir = await realpath(join(rootDir, 'references')).catch(() => undefined);

  return Promise.all(parsed.data.map(async ({ path, files }) => {
    const resolved = await realpath(join(rootDir, path)).catch(() => undefined);
    const file = referencesDir && resolved?.startsWith(referencesDir + sep) ? resolved : undefined;
    const stats = file ? await stat(file) : undefined;
    if (!file || !stats?.isFile()) {
      throw new Error(`Inline reference ${path} in ${skillPath} is not a file under references/`);
    }
    if (stats.size > MAX_INLINE_REFERENCE_BYTES) {
      throw new Error(
        `Inline reference ${path} in ${skillPath} is ${stats.size} bytes; the limit is ${MAX_INLINE_REFERENCE_BYTES}`
      );
    }
    return { path, files, content: (await readFile(file, 'utf-8')).trim() };
  }));
}

/** The skill's inline references whose `files` globs match `filename`. */
export function matchInlineReferences(skill: SkillDefinition, filename: string): InlineReference[] {
  return (skill.inlineReferences ?? []).filter((reference) =>
    reference.files.some((pattern) => matchGlob(pattern, filename))
  );
}
