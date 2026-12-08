import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Resource directories exposed by a resolved skill, excluding neighboring files. */
export const SKILL_RESOURCE_DIRECTORIES = ['scripts', 'references', 'assets'] as const;

/**
 * Hash the relative paths and contents of every file under `dirs` of `root`,
 * in a stable order. Missing directories count as empty.
 */
export function hashFileTree(root: string, dirs: readonly string[]): string {
  const hash = createHash('sha256');
  const visit = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile()) {
        hash.update(relative(root, path)).update('\0').update(readFileSync(path)).update('\0');
      }
    }
  };
  for (const dir of dirs) visit(join(root, dir));
  return hash.digest('hex');
}
