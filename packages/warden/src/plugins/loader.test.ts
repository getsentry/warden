import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BUNDLED_PLUGIN_PACKAGES } from '../config/schema.js';
import { configureWardenOffline, resetWardenOfflineForTests } from '../sdk/offline.js';
import { execFileNonInteractive } from '../utils/exec.js';
import { BUNDLED_PLUGINS, PluginLoadError, loadPlugin, pluginSkillIdentity } from './loader.js';

vi.mock('../utils/exec.js', async (importOriginal) => ({
  ...await importOriginal<Record<string, unknown>>(),
  execFileNonInteractive: vi.fn(),
}));

/** Write a minimal plugin package, the shape `defineWardenPlugin` returns. */
function writePluginPackage(dir: string, name: string, version: string, pluginName: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, type: 'module', exports: { '.': { import: './index.js' } } }));
  writeFileSync(
    join(dir, 'index.js'),
    `export default { name: ${JSON.stringify(pluginName)}, options: { parse(v) { if (v.team !== 'core') throw new Error('team must be core'); return v; } }, review: async () => ({ findings: [] }) };\n`,
  );
}

describe('loadPlugin', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'warden-plugins-'));
    vi.stubEnv('WARDEN_STATE_DIR', join(tempDir, 'state'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(execFileNonInteractive).mockReset();
    resetWardenOfflineForTests();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('bundles exactly the packages the config schema treats as bundled', () => {
    expect(Object.keys(BUNDLED_PLUGINS).sort()).toEqual([...BUNDLED_PLUGIN_PACKAGES].sort());
  });

  it('loads a bundled plugin with a root that holds its skills', async () => {
    const { plugin, version } = await loadPlugin('security-review', { package: '@sentry/warden-plugin-security-review' }, { repoPath: tempDir });

    expect(plugin.name).toBe('security-review');
    expect(version).toBeUndefined();
    expect(existsSync(join(plugin.root ?? '', 'skills', 'security-review', 'SKILL.md'))).toBe(true);
  });

  it('rejects options for a plugin that takes none', async () => {
    await expect(loadPlugin('security-review', { package: '@sentry/warden-plugin-security-review', options: { strict: true } }, { repoPath: tempDir }))
      .rejects.toThrow('takes no options');
  });

  it('loads a third-party plugin from the project node_modules in the CLI', async () => {
    writeFileSync(join(tempDir, 'package.json'), '{}');
    writePluginPackage(join(tempDir, 'node_modules', '@acme', 'warden-owners'), '@acme/warden-owners', '1.4.2', 'owners');

    const ref = { package: '@acme/warden-owners', version: '1.4.2', options: { team: 'core' } };
    const { plugin, version } = await loadPlugin('owners', ref, { repoPath: tempDir, useProjectModules: true });

    expect(plugin.name).toBe('owners');
    expect(plugin.root).toBe(join(tempDir, 'node_modules', '@acme', 'warden-owners'));
    expect(version).toBe('1.4.2');
    await expect(loadPlugin('owners', { ...ref, options: { team: 'web' } }, { repoPath: tempDir, useProjectModules: true }))
      .rejects.toThrow('team must be core');
    expect(execFileNonInteractive).not.toHaveBeenCalled();
  });

  it('refuses a project install whose version does not match', async () => {
    writeFileSync(join(tempDir, 'package.json'), '{}');
    writePluginPackage(join(tempDir, 'node_modules', '@acme', 'warden-pinned'), '@acme/warden-pinned', '1.0.0', 'pinned');

    await expect(loadPlugin('pinned', { package: '@acme/warden-pinned', version: '2.0.0' }, { repoPath: tempDir, useProjectModules: true }))
      .rejects.toThrow('node_modules has 1.0.0');
  });

  it('installs a third-party plugin into the cache without install scripts', async () => {
    vi.mocked(execFileNonInteractive).mockImplementation((_file, args) => {
      const prefix = args[args.indexOf('--prefix') + 1] ?? '';
      writePluginPackage(join(prefix, 'node_modules', '@acme', 'warden-cached'), '@acme/warden-cached', '3.1.0', 'cached');
      return '';
    });

    const { plugin } = await loadPlugin('cached', { package: '@acme/warden-cached', version: '3.1.0', options: { team: 'core' } }, { repoPath: tempDir });

    expect(plugin.name).toBe('cached');
    expect(execFileNonInteractive).toHaveBeenCalledWith(
      'npm',
      expect.arrayContaining(['install', '--ignore-scripts', '@acme/warden-cached@3.1.0']),
      expect.anything(),
    );
  });

  it('fails when the package plugin name does not match the section', async () => {
    writeFileSync(join(tempDir, 'package.json'), '{}');
    writePluginPackage(join(tempDir, 'node_modules', '@acme', 'warden-renamed'), '@acme/warden-renamed', '1.0.0', 'other');

    const error = await loadPlugin('renamed', { package: '@acme/warden-renamed', version: '1.0.0' }, { repoPath: tempDir, useProjectModules: true })
      .catch((err: unknown) => err);

    expect(error).toBeInstanceOf(PluginLoadError);
    expect((error as Error).message).toContain('Rename the section to [plugins.other]');
  });

  it('does not install when Warden is offline', async () => {
    configureWardenOffline(true);

    await expect(loadPlugin('offline', { package: '@acme/warden-offline', version: '1.0.0' }, { repoPath: tempDir }))
      .rejects.toThrow('Warden is offline');
    expect(execFileNonInteractive).not.toHaveBeenCalled();
  });
});

describe('pluginSkillIdentity', () => {
  it('changes when a skill the plugin ships changes, so a bundled plugin needs no version', () => {
    // Regression: the Warden version used to cover bundled plugin skills, and it left the fingerprint.
    const root = mkdtempSync(join(tmpdir(), 'warden-plugin-root-'));
    try {
      mkdirSync(join(root, 'skills', 'review', 'references'), { recursive: true });
      writeFileSync(join(root, 'skills', 'review', 'SKILL.md'), 'Find bugs.');
      writeFileSync(join(root, 'skills', 'review', 'references', 'python.md'), 'Python notes.');
      writeFileSync(join(root, 'index.js'), 'export default {};');
      const before = pluginSkillIdentity('review', root).prompt;

      writeFileSync(join(root, 'index.js'), 'export default { changed: true };');
      expect(pluginSkillIdentity('review', root).prompt).toBe(before);

      writeFileSync(join(root, 'skills', 'review', 'references', 'python.md'), 'Python notes, edited.');
      expect(pluginSkillIdentity('review', root).prompt).not.toBe(before);
      expect(pluginSkillIdentity('review').prompt).toBe('');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
