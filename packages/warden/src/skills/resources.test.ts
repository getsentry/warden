import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileTreeHashError, hashFileTree, MAX_HASHED_FILE_BYTES } from './resources.js';

describe('hashFileTree', () => {
  let root: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'warden-resources-'));
    outside = mkdtempSync(join(tmpdir(), 'warden-resources-target-'));
    mkdirSync(join(root, 'references'));
    writeFileSync(join(root, 'references', 'a.md'), 'alpha');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const hash = () => hashFileTree(root, ['references']);

  it('changes when a file changes and ignores other directories', () => {
    const before = hash();
    writeFileSync(join(root, 'notes.md'), 'unrelated');
    expect(hash()).toBe(before);
    writeFileSync(join(root, 'references', 'a.md'), 'beta');
    expect(hash()).not.toBe(before);
  });

  it('changes when the target of a file symlink changes', () => {
    writeFileSync(join(outside, 'shared.md'), 'v1');
    symlinkSync(join(outside, 'shared.md'), join(root, 'references', 'shared.md'));
    const before = hash();
    writeFileSync(join(outside, 'shared.md'), 'v2');
    expect(hash()).not.toBe(before);
  });

  it('follows directory symlinks and stops on cycles', () => {
    mkdirSync(join(outside, 'docs'));
    writeFileSync(join(outside, 'docs', 'b.md'), 'v1');
    symlinkSync(join(outside, 'docs'), join(root, 'references', 'docs'));
    symlinkSync(join(root, 'references'), join(root, 'references', 'loop'));
    const before = hash();
    writeFileSync(join(outside, 'docs', 'b.md'), 'v2');
    expect(hash()).not.toBe(before);
  });

  it('hashes a dangling symlink by its target path', () => {
    symlinkSync(join(outside, 'missing-1.md'), join(root, 'references', 'gone.md'));
    const before = hash();
    rmSync(join(root, 'references', 'gone.md'));
    symlinkSync(join(outside, 'missing-2.md'), join(root, 'references', 'gone.md'));
    expect(hash()).not.toBe(before);
  });

  it('hashes a link to a device by its target path instead of reading it', () => {
    // Regression guard: reading /dev/zero never ends.
    symlinkSync('/dev/zero', join(root, 'references', 'zero'));
    expect(hash()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('refuses a file past the size limit rather than hashing part of the tree', () => {
    writeFileSync(join(outside, 'huge.bin'), '');
    truncateSync(join(outside, 'huge.bin'), MAX_HASHED_FILE_BYTES + 1);
    symlinkSync(join(outside, 'huge.bin'), join(root, 'references', 'huge.bin'));
    expect(hash).toThrow(FileTreeHashError);
  });
});
