import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseWardenPluginOptions, type WardenPlugin } from '@sentry/warden-plugin-api';
import codeReviewPlugin from '@sentry/warden-plugin-code-review';
import securityReviewPlugin from '@sentry/warden-plugin-security-review';
import type { ResolvedPlugin, ResolvedTrigger } from '../config/loader.js';
import { bundledPluginDir, type SkillDefinition } from '../config/schema.js';
import type { ReviewerTask } from '../cli/output/tasks.js';
import { resolvePackageRootCandidates } from '../skills/loader.js';
import { hashFileTree } from '../skills/resources.js';
import { execFileNonInteractive } from '../utils/exec.js';
import { isWardenOffline } from '../sdk/offline.js';

/** A plugin failed to install, load, or accept its options. The run stops before any review. */
export class PluginLoadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PluginLoadError';
  }
}

/** A plugin ready to run, with the version recorded for third-party plugins. */
export interface LoadedPlugin {
  plugin: WardenPlugin;
  /** Package version. Set only for plugins that are not bundled with Warden. */
  version?: string;
}

export interface LoadPluginOptions {
  /** Repository root. The CLI looks for the package in its `node_modules` first. */
  repoPath: string;
  /** Look in the project's `node_modules` before the install cache. The CLI does; the action does not. */
  useProjectModules?: boolean;
}

/**
 * Plugins bundled with Warden, keyed by package. Must match
 * BUNDLED_PLUGIN_PACKAGES. The action bundle inlines their code, so their own
 * `root` points into dist/, and `bundledRoot` finds their skills/ instead.
 */
export const BUNDLED_PLUGINS: Readonly<Record<string, WardenPlugin>> = {
  '@sentry/warden-plugin-security-review': securityReviewPlugin,
  '@sentry/warden-plugin-code-review': codeReviewPlugin,
};

const loaded = new Map<string, Promise<LoadedPlugin>>();

function bundledRoot(plugin: WardenPlugin, packageName: string): string | undefined {
  const dir = bundledPluginDir(packageName);
  const candidates = [plugin.root, ...resolvePackageRootCandidates().map((root) => join(root, '..', dir))];
  return candidates.find((candidate) => candidate !== undefined && existsSync(join(candidate, 'skills')));
}

/** Directory where third-party plugins are installed, keyed by `name@version`. */
function getPluginsCacheDir(): string {
  const stateDir = process.env['WARDEN_STATE_DIR'];
  return stateDir ? join(stateDir, 'plugins') : join(homedir(), '.local', 'warden', 'plugins');
}

/** The file an ESM `import` of a package resolves to, from its package.json. */
function packageEntry(packageDir: string): string {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as {
    exports?: unknown;
    module?: string;
    main?: string;
  };
  const root = typeof manifest.exports === 'object' && manifest.exports !== null && '.' in manifest.exports
    ? (manifest.exports as Record<string, unknown>)['.']
    : manifest.exports;
  const target = typeof root === 'string'
    ? root
    : typeof root === 'object' && root !== null
      ? ((root as Record<string, unknown>)['import'] ?? (root as Record<string, unknown>)['default'])
      : undefined;
  return join(packageDir, typeof target === 'string' ? target : manifest.module ?? manifest.main ?? 'index.js');
}

function readVersion(packageDir: string): string | undefined {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: string };
  return manifest.version;
}

/** The package directory under the nearest node_modules, the way Node looks it up. Ignores `exports`. */
function projectPackageDir(repoPath: string, name: string): string | undefined {
  const lookup = createRequire(join(repoPath, 'package.json')).resolve.paths(name) ?? [];
  return lookup.map((dir) => join(dir, ...name.split('/'))).find((dir) => existsSync(join(dir, 'package.json')));
}

/** Install `name@version` into the cache without running its install scripts, and return its directory. */
function installedPackageDir(name: string, version: string): string {
  const prefix = join(getPluginsCacheDir(), `${name.replace('/', '__')}@${version}`);
  const packageDir = join(prefix, 'node_modules', ...name.split('/'));
  if (existsSync(join(packageDir, 'package.json'))) return packageDir;
  if (isWardenOffline()) {
    throw new PluginLoadError(`Plugin package ${name}@${version} is not installed, and Warden is offline`);
  }
  mkdirSync(prefix, { recursive: true });
  try {
    execFileNonInteractive('npm', [
      'install', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save', '--prefix', prefix, `${name}@${version}`,
    ], { timeout: 120_000 });
  } catch (error) {
    throw new PluginLoadError(`Failed to install plugin package ${name}@${version}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (!existsSync(join(packageDir, 'package.json'))) {
    throw new PluginLoadError(`npm did not install ${name}@${version} into ${prefix}`);
  }
  return packageDir;
}

async function importPlugin(name: string, ref: ResolvedPlugin, options: LoadPluginOptions): Promise<LoadedPlugin> {
  const bundled = BUNDLED_PLUGINS[ref.package];
  if (bundled) {
    const root = bundledRoot(bundled, ref.package);
    return { plugin: root ? { ...bundled, root } : bundled };
  }
  if (!ref.version) {
    throw new PluginLoadError(`Plugin "${name}" needs an exact version because ${ref.package} is not bundled with Warden`);
  }

  const projectDir = options.useProjectModules ? projectPackageDir(options.repoPath, ref.package) : undefined;
  const projectVersion = projectDir ? readVersion(projectDir) : undefined;
  if (projectDir && projectVersion !== ref.version) {
    throw new PluginLoadError(
      `Plugin "${name}" asks for ${ref.package}@${ref.version}, but node_modules has ${projectVersion ?? 'an unknown version'}`
    );
  }
  const packageDir = projectDir ?? installedPackageDir(ref.package, ref.version);

  let module: { default?: unknown };
  try {
    module = await import(pathToFileURL(packageEntry(packageDir)).href) as { default?: unknown };
  } catch (error) {
    throw new PluginLoadError(`Failed to load plugin package ${ref.package}@${ref.version}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  const plugin = module.default as WardenPlugin | undefined;
  if (!plugin || typeof plugin.review !== 'function') {
    throw new PluginLoadError(`${ref.package} does not export a Warden plugin as its default export`);
  }
  return { plugin: plugin.root ? plugin : { ...plugin, root: packageDir }, version: ref.version };
}

/**
 * Load the plugin a `[plugins.<name>]` section names, once per run. Checks
 * that the package's plugin has the section's name and that the section's
 * options pass the plugin's schema, so bad config fails before any review.
 */
export function loadPlugin(name: string, ref: ResolvedPlugin, options: LoadPluginOptions): Promise<LoadedPlugin> {
  const key = JSON.stringify([name, ref.package, ref.version ?? null]);
  let pending = loaded.get(key);
  if (!pending) {
    pending = importPlugin(name, ref, options).then((result) => {
      if (result.plugin.name !== name) {
        throw new PluginLoadError(
          `[plugins.${name}] loads ${ref.package}, whose plugin is named "${result.plugin.name}". Rename the section to [plugins.${result.plugin.name}]`
        );
      }
      return result;
    });
    loaded.set(key, pending);
    pending.catch(() => loaded.delete(key));
  }
  return pending.then((result) => {
    try {
      parseWardenPluginOptions(result.plugin, ref.options);
    } catch (error) {
      throw new PluginLoadError(error instanceof Error ? error.message : String(error), { cause: error });
    }
    return result;
  });
}

/** Load every plugin the triggers name and check its options. Throws PluginLoadError on the first bad one. */
export async function loadConfiguredPlugins(triggers: readonly ResolvedTrigger[], options: LoadPluginOptions): Promise<void> {
  for (const trigger of triggers) {
    if (trigger.plugin) await loadPlugin(trigger.skill, trigger.plugin, options);
  }
}

/**
 * The reviewer task for a trigger from a `[plugins.<name>]` section. Shared
 * settings come from the trigger; Warden applies them and also hands them to
 * the reviewer as `warden.settings`.
 */
export function pluginReviewerTask(
  trigger: ResolvedTrigger & { plugin: ResolvedPlugin },
  options: LoadPluginOptions,
): ReviewerTask {
  return {
    load: () => loadPlugin(trigger.skill, trigger.plugin, options),
    pluginOptions: trigger.plugin.options,
    filters: trigger.filters,
    settings: {
      paths: trigger.filters.paths,
      ignorePaths: trigger.filters.ignorePaths,
      failOn: trigger.failOn,
      reportOn: trigger.reportOn,
      minConfidence: trigger.minConfidence,
      maxFindings: trigger.maxFindings,
      incremental: trigger.incremental,
    },
  };
}

/**
 * Stand-in skill for a plugin trigger, for code that keys on a skill, such as
 * the incremental fingerprint. The package and version are keyed separately.
 * Bundled plugins have no version of their own, so the prompt carries a hash
 * of the plugin's `skills/` tree: editing a shipped skill starts a new
 * baseline, the way editing a SKILL.md skill does.
 */
export function pluginSkillIdentity(name: string, root?: string): SkillDefinition {
  const prompt = root ? `skills:${hashFileTree(root, ['skills'])}` : '';
  return { name, description: `Warden plugin ${name}`, prompt };
}
