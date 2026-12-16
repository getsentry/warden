import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Resource directories exposed by a resolved skill, excluding neighboring files. */
export const SKILL_RESOURCE_DIRECTORIES = ['scripts', 'references', 'assets'] as const;

/** Largest file `hashFileTree` reads. */
export const MAX_HASHED_FILE_BYTES = 1024 * 1024;
/** Most bytes `hashFileTree` reads in total. */
export const MAX_HASHED_TREE_BYTES = 16 * 1024 * 1024;
/** Most files `hashFileTree` reads. */
export const MAX_HASHED_FILES = 2000;

/** A tree too large to hash, or a file in it that cannot be read. */
export class FileTreeHashError extends Error {}

/**
 * Hash the relative paths and contents of every file under `dirs` of `root`,
 * in a stable order. Missing directories count as empty. Symlinks are
 * followed, since the reviewer reads through them; a dangling link hashes its
 * target path, and a directory already visited is not entered again. Only
 * regular files are read, so a link to a device or pipe hashes its target
 * path instead of blocking on it.
 *
 * Throws `FileTreeHashError` past the size limits, so a caller that needs
 * the hash to be complete can give up rather than hash part of the tree.
 */
export function hashFileTree(root: string, dirs: readonly string[]): string {
  const hash = createHash('sha256');
  const seen = new Set<string>();
  let files = 0;
  let bytes = 0;
  const addFile = (path: string, content: Buffer | string): void => {
    hash.update(relative(root, path)).update('\0').update(content).update('\0');
  };
  const readFile = (path: string, size: number): void => {
    files++;
    bytes += size;
    if (size > MAX_HASHED_FILE_BYTES || bytes > MAX_HASHED_TREE_BYTES || files > MAX_HASHED_FILES) {
      throw new FileTreeHashError(`${relative(root, path)} is past the limit for hashing skill files`);
    }
    addFile(path, readFileSync(path));
  };
  const visit = (dir: string): void => {
    let entries;
    try {
      const real = realpathSync(dir);
      if (seen.has(real)) return;
      seen.add(real);
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        let target;
        try {
          target = statSync(path);
        } catch {
          addFile(path, `symlink:${readlinkSync(path)}`);
          continue;
        }
        if (target.isDirectory()) visit(path);
        else if (target.isFile()) readFile(path, target.size);
        else addFile(path, `symlink:${readlinkSync(path)}`);
      } else if (entry.isDirectory()) {
        visit(path);
      } else if (entry.isFile()) {
        readFile(path, statSync(path).size);
      }
    }
  };
  for (const dir of dirs) visit(join(root, dir));
  return hash.digest('hex');
}
