import { basename, dirname } from 'node:path';
import type { SkillDefinition } from '../config/schema.js';
import type { BUILTIN_SKILL_NAMES } from './loader.js';

/**
 * True when a resolved skill is the package's own built-in `name`, not a
 * repo-local override with the same name.
 */
export function isBuiltinSkill(skill: SkillDefinition, name: (typeof BUILTIN_SKILL_NAMES)[number]): boolean {
  return (
    skill.name === name &&
    skill.rootDir !== undefined &&
    basename(skill.rootDir) === name &&
    basename(dirname(skill.rootDir)) === 'builtin-skills'
  );
}
