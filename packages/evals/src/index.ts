import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { parse as parseYaml } from 'yaml';
import {
  DEFAULT_EVAL_MODEL,
  DEFAULT_EVAL_RUNTIME,
  EvalFileSchema,
  EvalScenarioFileSchema,
} from './types.js';
import { evalFixtureRepoPath } from './fixtures.js';
import type { EvalFile, EvalMeta, EvalScenario, EvalScenarioFile } from './types.js';
import type { RuntimeName } from '@sentry/warden';

export type { EvalMeta };

export interface EvalScenarioSetOptions {
  /** Category/suite name, and directory under the eval package root containing JSON scenarios. */
  category: string;
  /** Skill to run, relative to the eval package root. */
  skill: string;
  /** Default runtime for all scenarios in this set. */
  runtime?: RuntimeName;
  /** Default model for all scenarios in this set. */
  model?: string;
  /** Optional eval package root override for tests. */
  baseDir?: string;
}

/**
 * Get the default evals directory path.
 */
function getEvalsDir(): string {
  return join(import.meta.dirname, '..');
}

function fallbackSkillName(skillPath: string): string {
  const filename = basename(skillPath);
  return filename === 'SKILL.md'
    ? basename(dirname(skillPath))
    : filename.replace(/\.[^.]+$/, '');
}

/**
 * Resolve the skill name used in eval output from skill frontmatter.
 */
export function resolveEvalSkillName(skillPath: string): string {
  let content: string;
  try {
    content = readFileSync(skillPath, 'utf-8');
  } catch {
    return fallbackSkillName(skillPath);
  }

  if (!content.startsWith('---')) {
    return fallbackSkillName(skillPath);
  }

  const end = content.indexOf('\n---', 3);
  if (end === -1) {
    return fallbackSkillName(skillPath);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(content.slice(3, end));
  } catch {
    return fallbackSkillName(skillPath);
  }
  if (parsed && typeof parsed === 'object' && 'name' in parsed) {
    const name = (parsed as { name?: unknown }).name;
    if (typeof name === 'string' && name.trim()) {
      return name.trim();
    }
  }

  return fallbackSkillName(skillPath);
}

/**
 * Discover all YAML eval files in the evals directory.
 * Returns absolute paths to .yaml files, sorted alphabetically.
 */
export function discoverEvalFiles(baseDir?: string): string[] {
  const evalsDir = baseDir ?? getEvalsDir();

  if (!existsSync(evalsDir)) {
    return [];
  }

  let entries: string[];
  try {
    entries = readdirSync(evalsDir);
  } catch {
    return [];
  }

  return entries
    .filter((e) => e.endsWith('.yaml') || e.endsWith('.yml'))
    .map((e) => join(evalsDir, e))
    .sort();
}

/**
 * Discover standalone JSON scenario files in <eval package>/<category>/.
 */
export function discoverEvalScenarioFiles(category: string, baseDir?: string): string[] {
  const scenarioDir = join(baseDir ?? getEvalsDir(), category);

  if (!existsSync(scenarioDir)) {
    return [];
  }

  let entries: string[];
  try {
    entries = readdirSync(scenarioDir);
  } catch {
    return [];
  }

  return entries
    .filter((entry) => entry.endsWith('.json'))
    .map((entry) => join(scenarioDir, entry))
    .sort();
}

/**
 * Load and validate a YAML eval file.
 */
export function loadEvalFile(filePath: string): EvalFile {
  if (!existsSync(filePath)) {
    throw new Error(`Eval file not found: ${filePath}`);
  }

  let content: string;
  try {
    content = readFileSync(filePath, 'utf-8');
  } catch (error) {
    throw new Error(`Failed to read ${filePath}: ${error}`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(content);
  } catch (error) {
    throw new Error(`Failed to parse YAML in ${filePath}: ${error}`);
  }

  const validated = EvalFileSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
    throw new Error(`Invalid eval file ${filePath}: ${issues}`);
  }

  return validated.data;
}

/**
 * Load and validate a standalone JSON eval scenario.
 */
export function loadEvalScenarioFile(filePath: string): EvalScenarioFile {
  if (!existsSync(filePath)) {
    throw new Error(`Eval scenario file not found: ${filePath}`);
  }

  let content: string;
  try {
    content = readFileSync(filePath, 'utf-8');
  } catch (error) {
    throw new Error(`Failed to read ${filePath}: ${error}`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Failed to parse JSON in ${filePath}: ${error}`);
  }

  const validated = EvalScenarioFileSchema.safeParse(parsed);
  if (!validated.success) {
    const issues = validated.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(', ');
    throw new Error(`Invalid eval scenario file ${filePath}: ${issues}`);
  }

  return validated.data;
}

/**
 * Resolve all eval scenarios from a YAML file into executable EvalMeta objects.
 * Resolves relative paths for skills and fixtures against the eval package root.
 */
export function resolveEvalMetas(evalFile: EvalFile, yamlPath: string): EvalMeta[] {
  const evalsDir = join(yamlPath, '..');
  const category = basename(yamlPath).replace(/\.ya?ml$/, '');
  const skillPath = join(evalsDir, evalFile.skill);

  if (!existsSync(skillPath)) {
    throw new Error(`Eval skill not found in ${yamlPath}: ${evalFile.skill}`);
  }

  const skillName = resolveEvalSkillName(skillPath);

  return evalFile.evals.map((scenario) => {
    assertHasAssertions(scenario, `${category}/${scenario.name}`);
    const filePaths = scenario.files.map((file) => {
      const filePath = join(evalsDir, file);
      if (!existsSync(filePath)) {
        throw new Error(`Eval fixture not found for ${category}/${scenario.name}: ${file}`);
      }
      return filePath;
    });
    const supportingFilePaths = scenario.supporting_files.map((file) => {
      const filePath = join(evalsDir, file);
      if (!existsSync(filePath)) {
        throw new Error(`Eval supporting fixture not found for ${category}/${scenario.name}: ${file}`);
      }
      return filePath;
    });

    return {
      name: scenario.name,
      category,
      skillName,
      given: scenario.given,
      skillPath,
      filePaths,
      supportingFilePaths,
      model: scenario.model ?? evalFile.model,
      runtime: scenario.runtime ?? evalFile.runtime,
      should_find: scenario.should_find,
      should_not_find: scenario.should_not_find,
      should_skip: resolveShouldSkip(scenario, evalsDir, `${category}/${scenario.name}`),
      metadata: scenario.metadata,
    };
  });
}

function assertHasAssertions(scenario: { should_find: unknown[]; should_not_find: unknown[] }, label: string): void {
  if (scenario.should_find.length === 0 && scenario.should_not_find.length === 0) {
    throw new Error(`Eval ${label} needs should_find, or should_not_find for a negative control`);
  }
}

/** `should_skip` as the repo paths Warden reports, after checking each is one of `files`. */
function resolveShouldSkip(scenario: Pick<EvalScenario, 'files' | 'should_skip' | 'checkout'>, evalsDir: string, label: string): string[] {
  return scenario.should_skip.map((file) => {
    if (!scenario.files.includes(file)) {
      throw new Error(`Eval ${label} should_skip lists ${file}, which is not in files`);
    }
    return scenario.checkout ? file : evalFixtureRepoPath(join(evalsDir, file));
  });
}

/**
 * Resolve one standalone JSON scenario into executable EvalMeta.
 */
export function resolveEvalScenarioMeta(
  scenario: EvalScenarioFile,
  scenarioPath: string,
  options: EvalScenarioSetOptions
): EvalMeta {
  const evalsDir = options.baseDir ?? getEvalsDir();
  const name = scenario.name ?? basename(scenarioPath).replace(/\.json$/, '');
  const skillPath = join(evalsDir, options.skill);
  assertHasAssertions(scenario, `${options.category}/${name}`);

  if (!existsSync(skillPath)) {
    throw new Error(`Eval skill not found for ${options.category}/${name}: ${options.skill}`);
  }

  // Checkout files live in the pinned commit, not in this package.
  const filePaths = scenario.checkout ? scenario.files : scenario.files.map((file) => {
    const filePath = join(evalsDir, file);
    if (!existsSync(filePath)) {
      throw new Error(`Eval fixture not found for ${options.category}/${name}: ${file}`);
    }
    return filePath;
  });
  const supportingFilePaths = scenario.supporting_files.map((file) => {
    const filePath = join(evalsDir, file);
    if (!existsSync(filePath)) {
      throw new Error(`Eval supporting fixture not found for ${options.category}/${name}: ${file}`);
    }
    return filePath;
  });

  return {
    name,
    category: options.category,
    skillName: resolveEvalSkillName(skillPath),
    given: scenario.given,
    skillPath,
    filePaths,
    supportingFilePaths,
    checkout: scenario.checkout,
    model: scenario.model ?? options.model ?? DEFAULT_EVAL_MODEL,
    runtime: scenario.runtime ?? options.runtime ?? DEFAULT_EVAL_RUNTIME,
    should_find: scenario.should_find,
    should_not_find: scenario.should_not_find,
    should_skip: resolveShouldSkip(scenario, evalsDir, `${options.category}/${name}`),
    metadata: scenario.metadata,
  };
}

/**
 * Discover and load all evals from YAML files. Returns a flat list of
 * resolved EvalMeta objects ready for execution.
 */
export function discoverEvals(baseDir?: string): EvalMeta[] {
  const yamlFiles = discoverEvalFiles(baseDir);
  const allEvals: EvalMeta[] = [];

  for (const yamlPath of yamlFiles) {
    const evalFile = loadEvalFile(yamlPath);
    const metas = resolveEvalMetas(evalFile, yamlPath);
    allEvals.push(...metas);
  }

  return allEvals;
}

/**
 * Discover and load standalone JSON scenarios for a category.
 */
export function discoverEvalScenarios(options: EvalScenarioSetOptions): EvalMeta[] {
  return discoverEvalScenarioFiles(options.category, options.baseDir)
    .map((scenarioPath) => {
      const scenario = loadEvalScenarioFile(scenarioPath);
      return resolveEvalScenarioMeta(scenario, scenarioPath, options);
    });
}
